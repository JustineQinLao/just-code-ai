import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { Session, SessionOptions, TurnEnd, Answer, PromptImage, ChatModel } from './session';
import { claudeBin, claudeEnv, sessionExists } from './claude';
import { ControlStore, ControlProject, ControlSprint, ControlTask, TaskTry, contextFor, stableContext, progressContext, validateTasks, uid, effortFor } from './control-store';
import * as g from './git';
import * as C from './checks';
import { loadPolicy, violations } from './policy';
import { findSecrets, SecretsFound } from './secrets';
import { PROCESS, PROCESS_REFUSAL, linkSettings } from './control-settings';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
export interface AgentSession {
  steps: Session['steps']; asks: Session['asks']; context: number; open: boolean;
  on(ev: any, fn: (...args: any[]) => void): unknown;
  start(prompt?: string, images?: PromptImage[]): Promise<void>; kill(): void; close(): void; answer(a: Answer): boolean; setApproveAll?(on: boolean): void;
  listModels?(): Promise<ChatModel[]>;
  listCommands?(): Promise<{ name: string; description: string; argumentHint?: string }[]>;
  background?(): { name: string; description: string; started: number }[];
  agents?: Map<string, import('./session').AgentNode>;
}
export interface RuntimeDeps { makeSession?: (o: SessionOptions) => AgentSession; bin?: () => string | undefined; sessionExists?: typeof sessionExists }
const samePath = (a: string, b: string) => path.resolve(a) === path.resolve(b);
const inDir = (base: string, file: string) => { const r = path.relative(base, file); return !r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r); };
function resolvedFile(file: string) {
  let parent = file; const parts: string[] = [];
  while (!fs.existsSync(parent)) { const up = path.dirname(parent); if (up === parent) return file; parts.unshift(path.basename(parent)); parent = up; }
  return path.join(fs.realpathSync(parent), ...parts);
}

// This is a tool-scope guard, not an OS sandbox. Repositories and their approved
// test scripts are trusted. All unknown shell commands still need SDK permission.
// Files a task changed so far in the sprint folder (tracked and new), against where the task started.
async function changedFiles(wt: string, base?: string) {
  if (!base) return [];
  const tracked = (await g.git(wt, ['diff', '--numstat', base]).catch(() => '')).split('\n').filter(Boolean).map(l => { const [a, d, ...f] = l.split('\t'); return { file: f.join('\t'), add: Number(a) || 0, del: Number(d) || 0 }; });
  const added = (await g.git(wt, ['ls-files', '--others', '--exclude-standard']).catch(() => '')).split('\n').filter(Boolean).map(file => { let add = 0; try { const b = fs.readFileSync(path.join(wt, file)); add = b.length > 2_000_000 ? 0 : b.toString('utf8').split('\n').filter((l, i, a) => l || i < a.length - 1).length; } catch { /* unreadable */ } return { file, add, del: 0 }; });
  return [...tracked, ...added].slice(0, 60);
}
export function controlGuard(root: string, cwd: string, readOnly: boolean, extraTools: string[] | 'any' = []) {
  return (tool: string, input: Record<string, unknown>): string | undefined => {
    const pol = loadPolicy(root);
    if (pol.errors.length) return `Invalid project policy: ${pol.errors.join('; ')}`;
    const violation = violations(pol.policy, tool, input, cwd);
    if (violation) return violation;
    if (extraTools !== 'any' && ![...['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'AskUserQuestion'], ...extraTools].includes(tool)) return 'This tool is not enabled for the sprint.';
    if (readOnly && ['Write', 'Edit', 'Bash'].includes(tool)) return 'Sprint planning/review is read-only; use Read, Glob and Grep.';
    const file = input.file_path ?? input.notebook_path ?? input.path;
    if (typeof file === 'string') {
      const full = resolvedFile(path.resolve(cwd, file));
      if (!inDir(fs.realpathSync(cwd), full)) return 'This request is outside the sprint working directory.';
      const rel = path.relative(cwd, full).split(path.sep);
      if (rel.includes('.git') || rel.includes('.justcode')) return 'Git internals and JustCode state are managed by the host.';
    }
    if (tool === 'Bash') {
      const command = String(input.command ?? '');
      if (PROCESS.test(command)) return PROCESS_REFUSAL;
      if (/\bgit\b[^;&|]*\s--(?:output|no-index)\b/.test(command)) return 'Git may not write its output to a file or compare files outside the project.';
      if (/\bgit\s+(?:-[^\s]+\s+)*(?:commit|merge|rebase|reset|checkout|switch|push|update-ref|worktree|clean|branch)\b|\.git\b|\.justcode\b/.test(command))
        return 'JustCode owns Git checkpoints and final merge. Do not change branches, Git internals or service state.';
    }
  };
}

// Runs dependency setup in a sprint folder, then undoes what it did to files Git sees (a fresh lock file, a rewritten
// manifest), so only Claude's work is ever saved. Ignored output such as node_modules stays; earlier work is untouched.
export async function settleSetup(wt: string, setup: () => Promise<boolean>) {
  const names = async (args: string[]) => new Set((await g.git(wt, args)).split('\0').filter(Boolean));
  const changed = async () => ({ mod: await names(['diff', '--name-only', '-z', 'HEAD']), add: await names(['ls-files', '-z', '--others', '--exclude-standard']) });
  const before = await changed(), ok = await setup(), after = await changed();
  for (const f of after.add) if (!before.add.has(f)) fs.rmSync(path.join(wt, f), { force: true });
  const back = [...after.mod].filter(f => !before.mod.has(f));
  if (back.length) await g.git(wt, ['checkout', 'HEAD', '--', ...back]);
  return ok;
}

// Shell commands that only look at files or Git: a sprint runs them without asking. Writes and the rest still ask.
// Reading files goes through the Read and Grep tools, whose paths are checked; these never take a file to write.
const READ_ONLY_SHELL = ['git status', 'git diff', 'git log', 'git show', 'ls', 'pwd'].map(c => `Bash(${c}:*)`);

export class ControlRuntime {
  readonly live = new Map<string, AgentSession>();
  private controllers = new Map<string, AbortController>();
  // One running sprint per project (keyed by project id). Sprints in different projects run side by side, each in its
  // own worktree; sprints in one project take turns. The slot is per project, not per sprint: a paused sprint keeps it
  // until its execute() has unwound, so resuming it then cannot start a second run in the same worktree.
  private working = new Map<string, string>();
  private closed = false;
  constructor(readonly store: ControlStore, private deps: RuntimeDeps = {}) {}
  private hasSession(cwd: string, id: string) { return (this.deps.sessionExists ?? sessionExists)(cwd, id); }
  private emit() { this.store.events.emit('change'); }
  view() { return [...this.live].map(([id, session]) => ({ id, steps: session.steps.slice(-40), asks: [...session.asks.values()], context: session.context, background: (session.background?.() ?? []).map(t => ({ name: t.name, description: t.description, started: t.started })) })); }
  answer(id: string, answer: Answer) {
    if (!this.live.get(id)?.answer(answer)) throw new Error('This question has expired or belongs to a different session.');
  }
  // The control center never takes the project's runner.lock: that lock belongs to the editor board (which keeps it
  // while a project is open there) and guards the board's own tasks, which the center never touches. Sprints work in
  // their own folder; the final merge is a fast-forward that Git itself refuses if anything is in the way.
  // Policy checks only: no $ caps (subscription use; JustCode never shows or enforces spend for sprints).
  private allowed(p: ControlProject) {
    const policy = loadPolicy(p.root);
    if (policy.errors.length) throw new Error(policy.errors.join('; '));
    if (policy.policy.forbidModes.includes('default')) throw new Error('Project policy forbids the service permission mode.');
  }

  // One model for every step (switching models loses Claude's prompt cache); thinking effort is set per step.
  async turn(p: ControlProject, s: ControlSprint, key: string, cwd: string, prompt: string, readOnly: boolean, sessionId?: string, effort = 'low'): Promise<TurnEnd> {
    if (this.closed) throw new Error('Service is stopping.');
    if (this.live.has(key)) throw new Error('This conversation is already responding.');
    await g.exclude(p.root, false);
    const bin = this.deps.bin?.() ?? claudeBin('');
    if (!bin) throw new Error('Claude Code was not found. Install/sign in to Claude Code, then try again.');
    const id = sessionId ?? uid();
    const anyCommand = !readOnly && p.permission === 'auto';
    // Each step has its own model (settings): planning chat, build and review are separate sessions.
    const step = key.endsWith(':chat') ? 'plan' : key.endsWith(':review') ? 'review' : 'build', model = this.store.data.models?.[step] ?? p.model;
    const allowedModels = loadPolicy(p.root).policy.allowedModels;
    if (allowedModels.length && !allowedModels.includes(model)) throw new Error(`The project policy does not allow the ${step} model (${model}). Change it in Settings.`);
    const session: AgentSession = (this.deps.makeSession ?? (o => new Session(o)))({
      bin, cwd, sessionId: id, resume: !!sessionId && this.hasSession(cwd, id), mode: 'default',
      // The user's own Claude setup (skills, plugins, MCP servers, Claude in Chrome, claude.ai artifacts), like the quick chat.
      // Built-in tools stay limited (read-only steps cannot edit); other tools ask first unless allowed.
      model, effort: effortFor(this.store.data.modelList, model, effort), isolatedSettings: false, personal: true, chrome: !readOnly, subagents: !readOnly, fullPrompt: true, tools: readOnly ? ['Read', 'Glob', 'Grep', 'AskUserQuestion', 'Skill', 'WebSearch', 'WebFetch'] : undefined,
      // "Allow everything" on the project (the same choice as its chat) also means no prompts while a sprint builds.
      // The guard below still refuses Git, .justcode, files outside the sprint folder and stopping containers.
      allowed: readOnly ? ['Read', 'Glob', 'Grep'] : anyCommand ? ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash'] : ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(npx --no-install:*)', ...READ_ONLY_SHELL], approveAll: anyCommand,
      rules: () => [], env: { ...claudeEnv(), CLAUDE_CODE_ARTIFACT: '1' }, idleMs: 60_000, label: `${p.name} / ${s.name}`, readOnly,
      guard: controlGuard(p.root, cwd, readOnly, 'any'),
      append: 'Work only within this project and approved sprint scope. Read applicable CLAUDE.md instructions. JustCode manages Git commits, branches and the final merge. Never commit, merge, switch branches, deploy, or modify .git/.justcode. Do not claim tests passed without evidence. Ask when a required product decision is missing. When the task names a skill or slash command (such as /jc-px:next or /jc-tx:next), run it with the Skill tool and follow it.',
    });
    this.live.set(key, session); this.emit();
    return new Promise<TurnEnd>((resolve, reject) => {
      let finished = false, result: TurnEnd | undefined, turnError: Error | undefined;
      let exitTimer: NodeJS.Timeout | undefined;
      const finish = (error?: Error, result?: TurnEnd) => {
        if (finished) return; finished = true; clearTimeout(timer); clearTimeout(exitTimer);
        this.live.delete(key); this.emit();
        error ? reject(error) : resolve(result!);
      };
      // 30 minutes of work; time spent waiting for the user's answer does not count.
      let worked = 0; const timer = setInterval(() => { if (!session.asks.size) worked += 15_000; if (worked >= 30 * 60_000) { session.kill(); finish(new Error('Claude turn exceeded 30 minutes. Work is preserved.')); } }, 15_000);
      session.on('change', () => this.emit());
      // A sprint step is not finished while work Claude started in the background (a test run, an agent) is still going:
      // keep the session open and wait for the turn that reports it. Its text joins the earlier reply.
      let partial = '';
      session.on('turn', (r: TurnEnd) => {
        if (session.background?.().length) { if (r.text?.trim()) partial += r.text.trim() + '\n\n'; this.emit(); return; }
        if (partial) r = { ...r, text: partial + (r.text ?? '') };
        const sid = r.sessionId ?? id; const total = r.costUsd ?? 0; const prior = s.costSeen[sid] ?? 0;
        s.costUsd += Math.max(0, total - prior); s.costSeen[sid] = Math.max(total, prior);
        if (key.endsWith(':chat')) s.chat.contextTokens = session.context;
        this.store.save();
        result = { ...r, sessionId: sid }; turnError = r.ok ? undefined : new Error(r.error ?? 'Claude did not complete this turn.');
        // Wait for the old SDK stream to exit before another writer resumes this ID.
        exitTimer = setTimeout(() => { turnError = new Error('Previous session did not close cleanly. Resume after inspecting its state.'); session.kill(); finish(turnError); }, 6000);
        session.close();
      });
      session.on('exit', (e?: string) => finish(result ? turnError : new Error(e || 'Claude session ended before completing the turn.'), result));
      session.start(prompt).catch(e => { session.kill(); finish(e); });
    });
  }

  async chat(p: ControlProject, s: ControlSprint, text: string) {
    const key = `${s.id}:chat`;
    if (this.live.has(key)) throw new Error('Wait for the current reply or stop it before sending another message.');
    const context = contextFor(p, s), digest = hash(stableContext(p, s)), progress = progressContext(s), progressDigest = hash(progress);
    const cwd = s.worktree && fs.existsSync(s.worktree) ? s.worktree : p.root;
    let id = s.chat.sessionId;
    if (id && (!this.hasSession(cwd, id) || (s.chat.contextTokens ?? 0) > 80000 || s.chat.contextHash !== digest)) {
      s.chat.pastSessions.push(id); id = undefined;
    }
    // The complete chat transcript remains on disk. A fresh session uses selected
    // authoritative memory and a small recent exchange, never all previous history.
    const recent = s.chat.messages.slice(-4).map(m => `${m.role}: ${m.text.slice(0, 2000)}`).join('\n');
    s.chat.sessionId = id ?? uid();
    s.chat.messages.push({ id: uid(), role: 'user', text, at: Date.now() }); this.store.save();
    const instruction = 'You are the sprint planning conversation. Read-only. When asked to plan, finish with a ```justcode-plan JSON block containing an array of {"title":"...","acceptance":"..."}. Return an ordered, sequential plan, with concrete acceptance criteria. Proposed notes may use a ```justcode-notes JSON array of {"title":"...","body":"...","kind":"decision|constraint|fact|question|discovery|next"}. Suggestions are not confirmed decisions.';
    try {
      const r = await this.turn(p, s, key, cwd, `${!id ? `${instruction}\n${context}\nRecent exchange:\n${recent}\n` : s.chat.progressHash !== progressDigest ? `${progress}\n` : ''}\nUser: ${text}`, true, s.chat.sessionId);
      s.chat.sessionId = r.sessionId; s.chat.contextHash = digest; s.chat.progressHash = progressDigest;
      s.chat.messages.push({ id: uid(), role: 'assistant', text: r.text, at: Date.now() });
      this.store.event(p, 'Sprint conversation updated', s);
    } catch (e: any) { s.chat.messages.push({ id: uid(), role: 'error', text: e.message, at: Date.now() }); this.store.save(); throw e; }
  }
  queue(p: ControlProject, s: ControlSprint) {
    validateTasks(s.tasks); contextFor(p, s);
    if (s.approvedRevision !== s.revision) throw new Error('Approve the current plan before running.');
    if (s.state === 'merged' || s.state === 'running' || s.state === 'ready') throw new Error('This sprint cannot be queued in its current state.');
    this.allowed(p);
    s.state = 'queued'; s.error = undefined;
    this.store.event(p, 'Sprint queued', s); this.pump();
  }
  pause(p: ControlProject, s: ControlSprint) {
    if (s.state === 'merged') throw new Error('A merged sprint cannot be paused.');
    s.state = 'paused'; this.controllers.get(s.id)?.abort();
    for (const [key, session] of this.live) if (key.startsWith(s.id + ':')) session.kill();
    this.store.event(p, 'Paused by you; work and checkpoints preserved', s);
  }
  private pump() {
    if (this.closed) return;
    for (const p of this.store.data.projects) {
      if (this.working.has(p.id)) continue;
      const s = p.sprints.find(x => x.state === 'queued'); if (!s) continue;
      this.working.set(p.id, s.id);
      void this.execute(p, s).catch(e => {
        // Paused, or paused and queued again before this run had unwound: not a failure (the finally starts it again).
        if (!this.controllers.get(s.id)?.signal.aborted && s.state !== 'paused' && s.state !== 'queued') { s.state = 'blocked'; s.error = String(e.message); this.store.event(p, s.error, s); }
      }).finally(() => { this.working.delete(p.id); this.controllers.delete(s.id); this.pump(); });
    }
  }
  // The user's choice for a task that three tries did not get through. Every choice except stop resumes the sprint.
  async unstick(p: ControlProject, s: ControlSprint, t: ControlTask, action: string, o: { hint?: string; title?: string; acceptance?: string }) {
    const n = s.tasks.indexOf(t) + 1;
    if (action === 'retry') {
      if (o.title) t.title = o.title; if (o.acceptance) t.acceptance = o.acceptance;
      t.hint = o.hint?.trim() || t.hint; t.issues = undefined;
      this.store.event(p, `You asked for 3 more tries on task ${n}${t.hint ? ` with a hint` : ''}${o.title || o.acceptance ? ' (task edited)' : ''}`, s);
    } else if (action === 'accept') {
      if (!s.worktree) throw new Error('The sprint folder is missing.');
      s.state = 'running'; try { t.endHead = await this.checkpoint(p, s, `${t.title} (accepted by you)`); } finally { s.state = 'blocked'; }
      Object.assign(t, { state: 'verified', outcome: 'accepted', step: undefined, issues: undefined });
      this.store.event(p, `You accepted task ${n} as it is`, s);
    } else if (action === 'skip') {
      if (!s.worktree || !t.startHead) throw new Error('The sprint folder is missing.');
      // Tasks run in order, so everything since this task started is its own work: undo it.
      await g.git(s.worktree, ['reset', '--hard', t.startHead]); await g.git(s.worktree, ['clean', '-fd']);
      Object.assign(t, { state: 'verified', outcome: 'skipped', step: undefined, issues: undefined, endHead: t.startHead });
      this.store.event(p, `You skipped task ${n}; its changes were undone`, s);
    } else throw new Error('Unknown choice.');
    t.stuck = false; s.revision++; s.approvedRevision = s.revision; s.error = undefined;
    this.queue(p, s);
  }
  // Claude or the runner is still doing something in this sprint (also right after Pause, while it stops).
  busy(s: ControlSprint) { return [...this.working.values()].includes(s.id) || [...this.live.keys()].some(k => k.startsWith(s.id + ':')); }
  private ensureRunning(s: ControlSprint) { if (s.state !== 'running' || this.closed) throw new Error('Sprint paused.'); }
  private async checkpoint(p: ControlProject, s: ControlSprint, title: string) {
    this.ensureRunning(s);
    await g.commitAll(s.worktree!, `feat: ${title.slice(0, 180)}`, true);
    return g.git(s.worktree!, ['rev-parse', 'HEAD']);
  }
  private async verify(p: ControlProject, s: ControlSprint, signal: AbortSignal) {
    const checks = C.checksFor(s.worktree!, p.checks);
    // No test commands: nothing to run; the review still reads every change.
    s.noChecks = !checks.length; if (!checks.length) { s.checks = []; this.store.save(); return true; }
    s.phase = 'Running verification'; this.store.save();
    const r = await C.runChecks(checks, s.worktree!, claudeEnv(), 10 * 60_000, signal);
    this.ensureRunning(s); s.checks = r.results; this.store.save();
    return r.results.length === checks.length && r.results.every(x => x.ok);
  }
  private async review(p: ControlProject, s: ControlSprint, from: string, to: string) {
    s.phase = 'Reviewing changes'; this.store.save();
    const numstat = await g.git(s.worktree!, ['diff', '--numstat', `${from}..${to}`]);
    const lines = numstat.split('\n').reduce((n, l) => n + (Number(l.split('\t')[0]) || 0) + (Number(l.split('\t')[1]) || 0), 0);
    // A small change whose checks pass gets a light review.
    const effort = lines <= 40 && s.checks.every(x => x.ok) ? 'low' : 'medium';
    const diff = await g.git(s.worktree!, ['diff', '--no-ext-diff', '--no-color', '--stat', `${from}..${to}`]);
    // Reviewer reads changed files; complete diff is stored inside the worktree,
    // outside .justcode, only as prompt content when small enough.
    const full = await g.git(s.worktree!, ['diff', '--no-ext-diff', '--no-color', `${from}..${to}`]);
    if (full.length > 180000) throw new Error('Sprint diff exceeds the review context limit. Split the sprint before continuing.');
    const result = await this.turn(p, s, `${s.id}:review`, s.worktree!, `${contextFor(p, s)}\nReview this exact change for correctness and acceptance criteria. Do not modify files. Inspect source as needed.\n${s.noChecks ? 'This project has no test command JustCode can run in the sprint folder, and services (databases, Docker, dev servers) cannot be started here. Do not ask for test runs or other evidence that cannot be produced here: judge the change by reading the code, including any tests it adds.' : `JustCode already ran the project's checks and they passed: ${s.checks.map(x => x.cmd).join(', ')}.`}\nFail only for real problems that break the task or its acceptance criteria. Put small suggestions in "notes", not "issues".\nEnd with a fenced justcode-review JSON object: {"pass":true,"issues":[],"notes":[]} or {"pass":false,"issues":["specific blocking problem"],"notes":[]}.\n${diff}\n${full}`, true, undefined, effort);
    this.ensureRunning(s); s.review = result.text;
    const match = /```justcode-review\s*([\s\S]*?)```/.exec(result.text);
    let report: any; try { report = JSON.parse(match?.[1] ?? ''); } catch { throw new Error('Reviewer returned no valid structured verdict. Resume to retry.'); }
    if (typeof report.pass !== 'boolean' || !Array.isArray(report.issues) || report.issues.some((x: unknown) => typeof x !== 'string')) throw new Error('Invalid review verdict.');
    this.store.save(); return { pass: report.pass === true && report.issues.length === 0, issues: report.issues as string[] };
  }
  async execute(p: ControlProject, s: ControlSprint) {
    s.state = 'running'; s.verifiedHead = undefined; s.verifiedTarget = undefined;
    await g.exclude(p.root, false);
    const controller = new AbortController(); this.controllers.set(s.id, controller);
    s.phase = 'Preparing isolated sprint'; this.store.save();
    const target = await g.git(p.root, ['rev-parse', '--verify', `refs/heads/${s.target}`]);
    if (!s.worktree) {
      s.baseHead = target; s.branch = `jc/control-${s.id}`;
      s.worktree = path.join(p.root, '.justcode', 'sprints', s.id); this.store.save();
      await g.git(p.root, ['worktree', 'add', '-b', s.branch, s.worktree, target]);
    }
    if (!await g.isWorktree(s.worktree)) throw new Error('Sprint worktree is missing. Restore it before resuming.');
    if (await g.currentBranch(s.worktree) !== s.branch) throw new Error('Sprint worktree branch changed outside JustCode. Inspect it before resuming.');
    this.ensureRunning(s);
    // Setup is an approved part of running this trusted project's checks.
    // Settings first: setup steps such as prisma generate read .env.
    linkSettings(p.root, s.worktree);
    if (!await settleSetup(s.worktree, () => C.setupFolder(p.root, s.worktree!, 'auto', claudeEnv(), msg => { s.phase = msg.slice(0, 250); this.emit(); }))) throw new Error('Sprint dependency setup failed. Inspect setup output before resuming.');
    for (const [n, task] of s.tasks.entries()) {
      this.ensureRunning(s); if (task.state === 'verified') continue;
      const label = `Task ${n + 1}`;
      task.state = 'working'; task.stuck = false; task.startHead ??= await g.git(s.worktree, ['rev-parse', 'HEAD']);
      s.buildSession ??= uid(); task.sessionId = s.buildSession; s.phase = `Implementing: ${task.title}`; this.store.save();
      // The user's guidance after a stuck task leads the next tries.
      let feedback = task.hint ? `Guidance from the user: ${task.hint}` : '';
      const step = (x: ControlTask['step']) => { task.step = x; task.stepAt = Date.now(); };
      for (let round = 0; round < 3; round++) {
        task.round = round + 1; step('build'); s.phase = `Building: ${task.title}`;
        const tr: TaskTry = { n: (task.tries?.length ?? 0) + 1, at: Date.now() }; task.tries = [...(task.tries ?? []), tr].slice(-12);
        this.store.event(p, `${label}: try ${tr.n} started`, s);
        // The last round thinks harder: the first two did not get there.
        const r = await this.turn(p, s, `${s.id}:build`, s.worktree,
          `${contextFor(p, s)}\nCurrent task: ${task.title}\nDone when: ${task.acceptance}\nImplement only this task. Preserve prior verified tasks. End with a concise factual handoff. Do not commit.${C.checksFor(s.worktree!, p.checks).length ? '' : '\nThis sprint folder cannot run the project\'s tests or services (no test command, no Docker or dev servers). Do not spend time trying; write the code and any tests carefully instead.'}\n${feedback}`, false, task.sessionId, round === 2 ? 'medium' : 'low');
        s.buildSession = task.sessionId = r.sessionId; task.handoff = r.text.slice(-6000); this.ensureRunning(s);
        tr.notes = r.text.trim().length > 1500 ? r.text.trim().slice(0, 1500) + '…' : r.text.trim(); tr.files = await changedFiles(s.worktree, task.startHead);
        step('checks'); s.phase = 'Running tests'; this.store.save();
        const ok = await this.verify(p, s, controller.signal);
        tr.checks = s.noChecks ? 'none' : ok ? 'pass' : 'fail';
        if (!ok) {
          task.issues = s.checks.filter(x => !x.ok).map(x => `${x.cmd} failed`); tr.failed = task.issues; tr.ms = Date.now() - tr.at;
          this.store.event(p, `${label}: try ${tr.n} failed tests (${task.issues.join(', ').slice(0, 200)})`, s);
          feedback = `${task.hint ? `Guidance from the user: ${task.hint}\n` : ''}Fix these verification failures:\n${s.checks.filter(x => !x.ok).map(x => `${x.cmd}\n${x.tail}`).join('\n')}`; continue;
        }
        task.endHead = await this.checkpoint(p, s, task.title);
        step('review'); this.store.save();
        const review = await this.review(p, s, task.startHead, task.endHead);
        tr.review = review.pass ? 'pass' : 'fail'; tr.issues = review.issues; tr.ms = Date.now() - tr.at;
        if (review.pass) { task.state = 'verified'; task.step = undefined; task.issues = undefined; task.hint = undefined; this.store.event(p, `${label} done: ${task.title} (try ${tr.n})`, s); break; }
        task.issues = review.issues;
        this.store.event(p, `${label}: try ${tr.n} review found ${review.issues.length} issue${review.issues.length === 1 ? '' : 's'}`, s);
        feedback = `${task.hint ? `Guidance from the user: ${task.hint}\n` : ''}Fix these review findings:\n${review.issues.join('\n')}`;
      }
      if (task.state !== 'verified') {
        // Stuck: the sprint waits for the user (retry with a hint, edit, accept, skip or stop) instead of failing outright.
        task.stuck = true; task.step = undefined; this.store.save();
        throw new Error(`${label} needs you: three tries did not pass (${task.title}).`);
      }
    }
    this.ensureRunning(s);
    const currentTarget = await g.git(p.root, ['rev-parse', `refs/heads/${s.target}`]);
    if (!await g.isMerged(p.root, currentTarget, s.branch!)) {
      // Integrate only inside the isolated candidate. This does not merge into the user's target.
      s.phase = 'Integrating target changes inside the sprint'; this.store.save();
      try { await g.git(s.worktree, ['merge', '--no-edit', currentTarget]); }
      catch { throw new Error('Target integration has conflicts in the isolated sprint worktree. Resolve there, then resume. The target is unchanged.'); }
    }
    let head = '', feedback = '', passed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (feedback) {
        await this.turn(p, s, `${s.id}:build`, s.worktree, `${contextFor(p, s)}\nRepair the final sprint candidate without expanding scope. Do not commit.\n${feedback}`, false, s.buildSession, attempt === 2 ? 'medium' : 'low');
        await this.checkpoint(p, s, 'address final sprint verification');
      }
      if (!await this.verify(p, s, controller.signal)) { feedback = s.checks.filter(x => !x.ok).map(x => `${x.cmd}\n${x.tail}`).join('\n'); continue; }
      head = await g.git(s.worktree, ['rev-parse', 'HEAD']);
      const finalReview = await this.review(p, s, currentTarget, head);
      if (finalReview.pass) { passed = true; break; }
      feedback = finalReview.issues.join('\n');
    }
    if (!passed) throw new Error(`Final verification still needs work after three attempts: ${feedback.slice(0, 2000)}`);
    if ((await g.git(s.worktree, ['status', '--porcelain'])).trim()) throw new Error('Sprint worktree changed during final verification. Inspect and resume.');
    this.ensureRunning(s); s.verifiedHead = head; s.verifiedTarget = currentTarget; s.state = 'ready'; s.phase = 'Ready for your final merge approval';
    this.store.event(p, 'Sprint verified; final merge awaits your approval', s);
  }
  async diff(p: ControlProject, s: ControlSprint) {
    if (!s.worktree || !s.baseHead) return '';
    return (await g.git(s.worktree, ['diff', '--no-ext-diff', '--no-color', s.verifiedTarget ?? s.baseHead])).slice(0, 300000);
  }
  async merge(p: ControlProject, s: ControlSprint, head: string, target: string) {
    if (s.state !== 'ready' || !head || head !== s.verifiedHead || target !== s.verifiedTarget || s.approvedRevision !== s.revision)
      throw new Error('Approve a currently verified sprint candidate.');
    if (await g.git(s.worktree!, ['rev-parse', 'HEAD']) !== head || await g.git(p.root, ['rev-parse', `refs/heads/${s.target}`]) !== target) {
      s.state = 'blocked'; s.error = 'Source or target moved. Resume to revalidate before approving again.'; this.store.save(); throw new Error(s.error);
    }
    if ((await g.git(s.worktree!, ['status', '--porcelain'])).trim()) throw new Error('Sprint has uncommitted changes.');
    if (await g.currentBranch(p.root) !== s.target) throw new Error(`Switch your project checkout to ${s.target} before merging.`);
    const hits = findSecrets(await g.git(s.worktree!, ['diff', '--no-ext-diff', '--unified=0', `${target}..${head}`]));
    if (hits.length) throw new SecretsFound(hits);
    this.store.event(p, `You approved final merge ${head.slice(0, 10)} into ${s.target} at ${target.slice(0, 10)}`, s);
    // Your own uncommitted edits may stay as long as they are in other files; Git refuses (and changes nothing) otherwise.
    const touched = new Set((await g.git(p.root, ['diff', '--name-only', `${target}..${head}`])).split('\n').filter(Boolean));
    const mine = [...(await g.git(p.root, ['diff', '--name-only', 'HEAD'])).split('\n'), ...(await g.git(p.root, ['ls-files', '--others', '--exclude-standard'])).split('\n')].filter(Boolean);
    const clash = mine.filter(f => touched.has(f));
    if (clash.length) throw new Error(`Your uncommitted changes touch files this sprint changes: ${clash.slice(0, 8).join(', ')}. Commit or move them, then merge.`);
    await g.git(p.root, ['merge', '--ff-only', head]);
    s.state = 'merged'; s.mergeHead = head; s.phase = 'Merged'; this.store.event(p, 'Sprint merged after your approval', s);
  }
  async close() {
    this.closed = true;
    for (const p of this.store.data.projects) for (const s of p.sprints) if (s.state === 'running' || s.state === 'queued') this.pause(p, s);
    for (const session of this.live.values()) session.kill();
    // Do not release the project lease while child operations may still be stopping.
    // The next process can reclaim it only after this PID is gone.
  }
}
