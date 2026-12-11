import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import * as dns from 'dns';
import * as os from 'os';
import { spawn, execFile, ChildProcess } from 'child_process';
import { runPlans, RunPlan } from './control-run';
import { changedFiles, commitContext, parseSuggestion, CommitGroup } from './control-git';
import { Session, SessionOptions, TurnEnd, Answer, PromptImage } from './session';
import { claudeBin, claudeEnv, sessionExists, setupChangedSince } from './claude';
import { ControlStore, ControlProject, Talk, Job, uid, sprintFromText, archiveChat, effortFor } from './control-store';
import { controlGuard, AgentSession, RuntimeDeps } from './control-runtime';
import { linkSettings } from './control-settings';
import { ensureCenterPlugin } from './control-skill';
import * as g from './git';
import * as C from './checks';

// Simple center: one chat per project plus a main chat. Claude decides whether a request is small (do it now) or
// big (ask, then plan, then work after "Start"). Every edit happens in the project's safe copy (.justcode/work);
// JustCode turns the result into a job branch, runs the project's checks once, and adds small jobs to the
// user's branch at once. Approve and Undo are plain Git, no extra Claude turns.

// Quick chat is Claude Code itself (the user's own .claude setup, skills, plugins, memory, MCP). This only adds what
// JustCode offers on top; it does not change how Claude works.
const SMALL_BIG = [
  'You are Claude Code running inside JustCode, a local control center for this project. Work exactly as you normally do in Claude Code.',
  'What JustCode adds: a sprint board. Larger work can run as a sprint: JustCode builds each task in its own branch folder, runs the tests, has it reviewed, and the user merges it. When the user asks for a sprint, or work is big enough that separate reviewed steps would help, add one by replying with one fenced ```justcode-sprint JSON object {"name":"short name","goal":"what it achieves","tasks":[{"title":"...","acceptance":"how to tell it is done"}]} (tasks in order, each small enough to build and review on its own). It appears on the board and runs only when the user presses Run. Do not state the number of tasks in your words: the board card shows it.',
  'When the natural next step is bigger work, such as running a skill like /product-skills:analysis-to-plan and building what it plans, offer it as a sprint whose task titles name that skill and its arguments, so each task runs the skill.',
  'Changes you make here land directly in the project folder on its current branch; JustCode can undo them. Do not commit, push or switch branches: JustCode handles Git. When work is ready to commit, end your reply with one fenced ```justcode-commit JSON array [{"message":"commit message","files":["path/from/project/root", ...]}], one entry per commit in the order to make them, each file in one entry only (folders: list their files). JustCode shows a Commit button filled in with these; the user checks and commits. Pushing is the user\'s Push button.',
  'Do not start, stop or restart the app, dev servers, Docker or other long-running processes: the user does that with Run app in JustCode. If the app needs running, tell them to press Run app. One-off commands in its running containers are fine, for example tests: `docker compose exec <service> <test command>`.',
  'Local settings files (.env and similar) are the user\'s real ones: use them, do not edit them unless asked.',
].join('\n');

// Extra tools a project chat has, like Claude Code in a terminal: skills, a to-do list, web search and fetch.

export function chatGuard(root: string, cwd: string, readOnly: boolean): NonNullable<SessionOptions['guard']> {
  // Quick chat works like the Claude Code terminal: every tool, plugin and MCP server the user has. Tools outside the
  // auto-approved list still ask first; the Git, .justcode and process guards still apply.
  return controlGuard(root, cwd, readOnly, 'any');
}

export { linkSettings } from './control-settings';
const MAIN = 'You are the JustCode main chat. You see a status summary of all the user\'s projects and may read their files. You never edit anything. Answer in plain words, briefly; name the project for each point.';

export interface AppRun { plan: string; cmd: string; state: 'starting' | 'running' | 'stopped' | 'failed'; lines: string[]; urls: { label: string; url: string }[]; started: number; procs: ChildProcess[]
  // Ports the project says it serves on that have not given a web answer yet (shown, so a missing link is explained).
  waiting: { port: number; name: string }[]; domains?: string[]
  // After a failed start: what holds the app's port. `mine` means it runs from this project's folder (an old copy).
  busy?: PortHolder
  // Set when the app was already running before Run app was pressed (started in a terminal, or before JustCode restarted):
  // JustCode shows it and can stop it (Compose services of this project, or processes started from its folder).
  found?: { compose?: string; pids?: number[]; containers?: string[]; stopping?: boolean } }
// What stands in the way of starting, found before Run app is pressed: Docker not running, or a port another program holds.
// `partial`: Compose services of this project that already run while others do not (Run app starts the rest).
export interface AppCheck { at: number; dockerOff?: boolean; partial?: string[]; taken: { plan: string; port: number; by: string }[] }
// `service` names a background service (launchd, systemd) that keeps the program running: stopping it is pointless,
// the system starts it again, and the app is already there to use.
export interface PortHolder { port: number; pid: number; cmd: string; mine: boolean; service?: string }
async function serviceOf(pid: number) {
  if (process.platform === 'darwin') return (await exec('launchctl', ['list'])).split('\n').map(l => l.split('\t')).find(c => c[0] === String(pid))?.[2];
  try { return /\/([^/\s]+\.service)\s*$/m.exec(fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8'))?.[1]; } catch { return undefined; }
}

const exec = (bin: string, args: string[], cwd?: string, timeout = 4000) => new Promise<string>(resolve => execFile(bin, args, { timeout, cwd }, (_e, out) => resolve(String(out ?? ''))));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const real = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
// The process listening on a port, with its command and whether it was started from inside `root`.
export async function portHolder(port: number, root: string): Promise<PortHolder | undefined> {
  if (process.platform === 'win32') return undefined;
  const pid = Number((await exec('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])).split('\n').find(Boolean));
  if (!pid) return undefined;
  const cmd = (await exec('ps', ['-o', 'command=', '-p', String(pid)])).trim().slice(0, 300);
  const cwd = /^n(.+)$/m.exec(await exec('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']))?.[1];
  const r = real(root), inside = (p?: string) => !!p && (real(p) === r || real(p).startsWith(r + path.sep));
  const service = await serviceOf(pid);
  return { port, pid, cmd, mine: inside(cwd) || cmd.split(/\s+/).some(a => a.startsWith('/') && inside(a)), ...(service ? { service } : {}) };
}
// Who holds a port, in words: a Docker container (and the project folder it comes from), a background service, or a program.
// `own`: one of this project's own Compose containers (part of the app, not in its way).
async function holderName(h: PortHolder, dockerUp: boolean, root: string): Promise<{ by: string; own?: boolean }> {
  if (dockerUp && /docker|vpnkit|com\.docker/i.test(h.cmd)) {
    const [name, dir] = (await exec('docker', ['ps', '--filter', `publish=${h.port}`, '--format', '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}'], undefined, 10_000)).split('\n')[0].split('\t');
    if (name) return { by: `Docker container ${name}${dir ? ` (from ${path.basename(dir)})` : ''}`, own: !!dir && real(dir) === real(root) };
  }
  const what = `${h.cmd.split(/\s+/)[0].split('/').pop()} (process ${h.pid})`;
  return { by: h.service ? `background service ${h.service}: ${what}` : h.mine ? `a copy of this app: ${what}` : what };
}
// Ports a failed start complains about ("EADDRINUSE ... :4420", "port: 4420", "Bind for 0.0.0.0:80 failed: port is already allocated").
export function busyPorts(lines: string[]) {
  const text = lines.join('\n'); if (!/EADDRINUSE|address already in use|already allocated|port is already in use|in use by another/i.test(text)) return [];
  const out = new Set<number>();
  for (const m of text.matchAll(/(?:EADDRINUSE|already in use|Bind for)[^\n]*?:(\d{2,5})\b|\bport:?\s+(\d{2,5})\b|\bport (\d{2,5}) is (?:already )?in use/gi)) out.add(Number(m[1] ?? m[2] ?? m[3]));
  return [...out].filter(n => n > 0 && n < 65536);
}
// Names that resolve to this computer (for example through /etc/hosts).
export async function localDomains(names: string[]) {
  const out: string[] = [];
  for (const n of names) {
    const all = await dns.promises.lookup(n, { all: true }).catch(() => []);
    if (all.length && all.every(a => a.address === '127.0.0.1' || a.address === '::1' || a.address.startsWith('127.'))) out.push(n);
  }
  return out;
}
export const onPath = (bin: string) => (process.env.PATH ?? '').split(path.delimiter).concat(['/usr/local/bin', '/opt/homebrew/bin']).some(d => d && fs.existsSync(path.join(d, bin)));
const URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\d{1,3}(?:\.\d{1,3}){3}):\d{2,5}[^\s"'<>)]*/g;
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

// The project folder as a Git tree (tracked and new files, minus ignored ones), written through a private index so
// the user's own staging area is never touched.
function gitEnv(index: string) { return { ...process.env, GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: '0' }; }
const run = (cwd: string, args: string[], index: string) => new Promise<string>((resolve, reject) =>
  execFile('git', args, { cwd, env: gitEnv(index), maxBuffer: 64 * 1024 * 1024 }, (e, out, err) => e ? reject(new Error(String(err || e.message).trim())) : resolve(out.trim())));
async function withIndex<T>(fn: (index: string) => Promise<T>) {
  const index = path.join(os.tmpdir(), `jc-index-${uid()}`);
  try { return await fn(index); } finally { fs.rmSync(index, { force: true }); }
}
export const snapTree = (root: string) => withIndex(async ix => {
  await run(root, ['read-tree', 'HEAD'], ix).catch(() => run(root, ['read-tree', '--empty'], ix));
  await run(root, ['add', '-A'], ix);  // .justcode is in .git/info/exclude (g.exclude), so it never counts
  return run(root, ['write-tree'], ix);
});
async function treeFiles(root: string, a: string, b: string) {
  const out = await g.git(root, ['diff', '--numstat', '--no-renames', a, b]);
  return out.split('\n').filter(Boolean).map(l => { const [add, del, ...f] = l.split('\t'); return { file: f.join('\t'), add: Number(add) || 0, del: Number(del) || 0 }; });
}
// Files whose content in tree `a` differs from tree `b`.
async function blobDiff(root: string, a: string, b: string, files: string[]) {
  if (!files.length) return [];
  return (await g.git(root, ['diff', '--name-only', '--no-renames', a, b, '--', ...files])).split('\n').filter(Boolean);
}
// Make these files in the folder match tree `to`: write the ones it has, delete the ones it does not.
async function writeTree(root: string, to: string, files: string[]) {
  await withIndex(async ix => {
    await run(root, ['read-tree', to], ix);
    const present = new Set((await run(root, ['ls-files', '--', ...files], ix)).split('\n').filter(Boolean));
    if (present.size) await run(root, ['checkout-index', '-f', '--', ...present], ix);
    for (const f of files) if (!present.has(f)) fs.rmSync(path.join(root, f), { force: true });
  });
}

export const lastBlock = (text: string, kind: 'ask' | 'plan') => {
  const m = new RegExp('```justcode-' + kind + '\\s*([\\s\\S]*?)```').exec(text);
  try { const v = JSON.parse(m?.[1] ?? 'null'); return Array.isArray(v) ? v : undefined; } catch { return undefined; }
};

// The agents and background tasks of a session (subagents, background shell commands), newest last, for the chat's
// agents list (like the agents button in Claude Code).
const agentsOf = (s: AgentSession) => [...(s.agents?.values() ?? [])].filter(a => a.id !== 'main').slice(-12)
  .map(a => ({ id: a.id, name: a.name, description: a.description.slice(0, 200), status: a.status, tools: a.tools, tokens: a.tokens, ms: a.ms, started: a.started, last: a.last, summary: a.summary }));

export class ControlWork {
  readonly live = new Map<string, AgentSession>();
  // Chats whose reply is shown but whose session stays open for background work (tests, agents) Claude started.
  readonly bg = new Map<string, AgentSession>();
  // Chats whose reply is still being finished (tests, change list) after Claude's turn ended.
  private finishing = new Set<string>();
  chatBusy(p: ControlProject) { const k = `${p.id}:talk`; return this.live.has(k) || this.finishing.has(k) || this.bg.has(k); }
  readonly apps = new Map<string, AppRun>();
  readonly checks = new Map<string, AppCheck>();
  private closed = false;
  constructor(readonly store: ControlStore, private deps: RuntimeDeps = {}, private stateDir = store.dir) {}
  private emit() { this.store.events.emit('change'); }
  view() {
    return {
      live: [...this.live].map(([id, s]) => ({ id, steps: s.steps.filter(x => x.kind === 'say' || x.kind === 'tool').slice(-6).map(x => x.text), asks: [...s.asks.values()], agents: agentsOf(s) })),
      apps: Object.fromEntries([...this.apps].map(([id, a]) => [id, { plan: a.plan, cmd: a.cmd, state: a.state, waiting: a.waiting, busy: a.busy, domains: a.domains, lines: a.lines.slice(-12), urls: a.urls, started: a.started, found: !!a.found }])),
      appChecks: Object.fromEntries(this.checks),
      background: [...this.bg].map(([id, s]) => ({ id, tasks: (s.background?.() ?? []).map(t => ({ name: t.name, description: t.description, started: t.started })), agents: agentsOf(s) })),
    };
  }
  answer(key: string, a: Answer) { if (!this.live.get(key)?.answer(a)) throw new Error('This question has expired.'); }
  stop(key: string) { this.live.get(key)?.kill(); this.bg.get(key)?.kill(); }

  // One Claude turn; the session is resumed next time while its context stays small.
  private turn(key: string, o: { cwd: string; talk: Talk; prompt: string; model: string; effort: string; label: string; readOnly: boolean; anyCommand?: boolean; guard: SessionOptions['guard']; addDirs?: string[]; append: string; images?: PromptImage[]; personal?: boolean; plugins?: string[]; onLate?: (r: TurnEnd) => void; onCommands?: (list: { name: string; description: string; argumentHint?: string }[]) => void }): Promise<TurnEnd> {
    if (this.closed) throw new Error('JustCode is stopping.');
    if (this.live.has(key)) throw new Error('Claude is still answering here. Wait or press Stop.');
    const bin = this.deps.bin?.() ?? claudeBin('');
    if (!bin) throw new Error('Claude Code was not found. Install it and sign in, then try again.');
    const exists = this.deps.sessionExists ?? sessionExists;
    let id = o.talk.sessionId;
    // Like Claude Code: one session that Claude compacts by itself near the model's limit (or on /compact).
    if (id && !exists(o.cwd, id)) id = undefined;
    const fresh = !id; o.talk.sessionId = id ?? uid();
    const session: AgentSession = (this.deps.makeSession ?? ((x: SessionOptions) => new Session(x)))({
      // personal: the user's own Claude setup (their commands, skills, plugins, CLAUDE.md) like the Claude Code terminal.
      bin, cwd: o.cwd, sessionId: o.talk.sessionId, resume: !fresh, mode: 'default', model: o.model, effort: effortFor(this.store.data.modelList, o.model, o.effort), isolatedSettings: !o.personal, personal: o.personal,
      tools: o.readOnly ? ['Read', 'Glob', 'Grep', ...(o.personal ? ['Skill', 'TodoWrite', 'WebSearch', 'WebFetch'] : [])] : o.personal ? undefined : ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash'], subagents: o.personal && !o.readOnly,
      allowed: o.readOnly ? ['Read', 'Glob', 'Grep'] : o.anyCommand ? ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash'] : ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(npx --no-install:*)', 'Bash(pnpm test:*)', 'Bash(yarn test:*)'],
      // CLAUDE_CODE_ARTIFACT turns on Claude Code's artifact tools (claude-artifacts), signed in as the user, like the Claude Code panel.
      rules: () => [], env: o.personal ? { ...claudeEnv(), CLAUDE_CODE_ARTIFACT: '1' } : claudeEnv(), idleMs: 60_000, label: o.label, readOnly: o.readOnly, guard: o.guard, addDirs: o.addDirs, append: o.append, plugins: o.plugins, chrome: o.personal, fullPrompt: o.personal, approveAll: o.anyCommand && !o.readOnly,
    });
    this.live.set(key, session); this.emit();
    // A fresh session gets the last few messages so a rotated chat keeps its thread; a resumed one already has it.
    const recent = fresh ? o.talk.messages.slice(-6, -1).map(m => `${m.role}: ${m.text.slice(0, 1500)}`).join('\n') : '';
    return new Promise<TurnEnd>((resolve, reject) => {
      let done = false, result: TurnEnd | undefined, exitTimer: NodeJS.Timeout | undefined;
      const finish = (err?: Error) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(exitTimer); this.live.delete(key); this.emit(); err ? reject(err) : resolve(result!); };
      // 30 minutes of work; time spent waiting for the user's answer does not count.
      let worked = 0; const timer = setInterval(() => { if (!session.asks.size) worked += 15_000; if (worked >= 30 * 60_000) { session.kill(); finish(new Error('Claude took longer than 30 minutes, so it was stopped. Nothing was lost.')); } }, 15_000);
      session.on('change', () => this.emit());
      // Background work still running when the turn ends: show the reply now, keep the session open until it finishes
      // (its result arrives as a later turn), then close. Max one hour in the background.
      let early = false, bgTimer: NodeJS.Timeout | undefined;
      const running = () => session.background?.().length ?? 0;
      session.on('turn', (r: TurnEnd) => {
        o.talk.sessionId = r.sessionId ?? o.talk.sessionId; o.talk.contextTokens = session.context;
        if (early) { o.onLate?.(r); this.emit(); } else result = r;
        if (running()) {
          if (!early) {
            early = true; this.live.delete(key); this.bg.set(key, session);
            bgTimer = setTimeout(() => session.kill(), 60 * 60_000); bgTimer.unref?.();
            finish();
          }
          return;
        }
        exitTimer = setTimeout(() => { session.kill(); finish(r.ok ? undefined : new Error(r.error ?? 'Claude did not finish.')); }, 6000);
        // Refresh the / menu from the same session before it closes (no model request).
        const list = o.onCommands && session.listCommands ? Promise.race([session.listCommands().then(l => o.onCommands!(l)).catch(() => undefined), new Promise(r2 => setTimeout(r2, 1500))]) : Promise.resolve();
        void list.then(() => session.close());
      });
      session.on('exit', (e?: string) => { clearTimeout(bgTimer); if (this.bg.delete(key)) this.emit(); finish(result ? (result.ok ? undefined : new Error(result.error ?? 'Claude did not finish.')) : new Error(e || 'Stopped.')); });
      session.start(`${recent ? `Earlier in this chat:\n${recent}\n\n` : ''}${o.prompt}`, o.images).catch(e => { session.kill(); finish(e); });
    });
  }

  // The project's safe copy: a detached worktree at the tip of the user's current branch.
  private async safeCopy(p: ControlProject) {
    const wt = path.join(p.root, '.justcode', 'work');
    const branch = await g.currentBranch(p.root);
    if (branch === 'HEAD') throw new Error('Your project is not on a branch (detached HEAD). Check out a branch first.');
    const tip = await g.git(p.root, ['rev-parse', 'HEAD']);
    await g.exclude(p.root, false);
    if (!await g.isWorktree(wt)) {
      await g.git(p.root, ['worktree', 'prune']).catch(() => '');
      await g.git(p.root, ['worktree', 'add', '--detach', wt, tip]);
      await C.setupFolder(p.root, wt, 'auto', claudeEnv(), () => undefined).catch(() => false);
    } else await g.git(wt, ['checkout', '-q', '--detach', '-f', tip]);
    // Start every turn from the exact tip: setup side effects (a fresh lock file) or leftovers never ride along.
    await g.git(wt, ['reset', '-q', '--hard', tip]); await g.git(wt, ['clean', '-qfd']);
    linkSettings(p.root, wt);
    return { wt, branch, tip };
  }

  // A reply that arrives after background work (for example a test run) finishes.
  private late(p: ControlProject, r: TurnEnd) {
    if (!r.text?.trim()) return;
    p.talk.messages.push({ id: uid(), role: r.ok ? 'assistant' : 'error', text: r.text, at: Date.now() });
    p.talk.messages = p.talk.messages.slice(-400); this.store.save();
  }
  async send(p: ControlProject, text: string, big: boolean, images: PromptImage[] = []) {
    const key = `${p.id}:talk`;
    if (this.chatBusy(p)) throw new Error(this.bg.has(key) ? 'Claude is still running something in the background (for example tests). Wait for it, or press Stop.' : 'Claude is still answering here. Wait or press Stop.');
    // /clear is JustCode's own: a new, blank chat, like /clear in Claude Code. The old one goes to the history.
    if (/^\/(clear|new)\s*$/.test(text.trim())) {
      archiveChat(p.talk, uid()); p.talk.sessionId = undefined; p.talk.contextTokens = 0;
      this.store.save(); return;
    }
    p.talk.messages.push({ id: uid(), role: 'user', text, at: Date.now(), ...(images.length ? { images: images.length } : {}) }); this.store.save();
    this.finishing.add(key);
    void this.run(p, text, big, key, images).finally(() => this.finishing.delete(key)).catch(e => { p.talk.messages.push({ id: uid(), role: 'error', text: String(e.message), at: Date.now() }); this.store.event(p, `Chat: ${e.message}`); });
  }
  // Small requests and questions: Claude works in the project folder itself, like Claude Code in a terminal. JustCode
  // records the folder before and after (a Git tree written through a private index, so the user's staging area is
  // untouched) to show the change and undo exactly those files. Big jobs, after a plan and Start, get their own
  // worktree and branch and wait for Approve.
  private async run(p: ControlProject, text: string, big: boolean, key: string, images: PromptImage[] = []) {
    const mode = p.permission ?? 'ask', readOnly = mode === 'read';
    const append = readOnly ? `${SMALL_BIG}\nThe user set this chat to read only: answer and plan, do not edit files or run commands.` : SMALL_BIG;
    const msg = { id: uid(), role: 'assistant' as const, text: '', at: Date.now(), jobId: undefined as string | undefined, sprintId: undefined as string | undefined };
    if (!big) {
      await g.exclude(p.root, false);
      const branch = await g.currentBranch(p.root), before = await snapTree(p.root);
      const r = await this.turn(key, { cwd: p.root, talk: p.talk, model: p.model, effort: p.effort, label: p.name, readOnly, anyCommand: mode === 'auto', guard: chatGuard(p.root, p.root, readOnly), append, prompt: text, images, personal: true, plugins: [ensureCenterPlugin(p.root)], onLate: r => this.late(p, r), onCommands: list => { p.commands = { at: Date.now(), list }; } });
      msg.text = r.text || (/^\/compact\b/.test(text.trim()) ? 'Compacted. Claude keeps a short summary of this chat and has room again.' : 'Done.');
      const sp = sprintFromText(msg.text);
      if (sp) {
        const made = this.store.createSprint(p, sp.name, sp.goal, branch, sp.goal);
        made.tasks = sp.tasks; made.revision++; msg.sprintId = made.id;
      }
      const after = await snapTree(p.root);
      // JustCode's own files (some projects track .justcode/) are never part of Claude's change.
      const files = after === before ? [] : (await treeFiles(p.root, before, after)).filter(f => !f.file.startsWith('.justcode/'));
      if (files.length) {
        const job: Job = { id: uid().slice(0, 8), request: text.slice(0, 300), big: false, direct: true, state: 'applied', base: before, head: after, target: branch, branch: '', created: Date.now(), updated: Date.now(), summary: r.text.slice(0, 2000) };
        job.files = files;
        const checks = C.checksFor(p.root, p.checks);
        if (checks.length) job.checks = (await C.runChecks(checks, p.root, claudeEnv(), 10 * 60_000)).results;
        p.jobs.push(job); p.jobs = p.jobs.slice(-50); msg.jobId = job.id;
      }
    } else {
      const { wt, branch, tip } = await this.safeCopy(p);
      // A fresh session for the job's worktree; it gets the recent messages, including the approved plan.
      const talk = { messages: p.talk.messages } as Talk;
      const r = await this.turn(key, { cwd: wt, talk, model: p.model, effort: p.effort, label: p.name, readOnly, anyCommand: mode === 'auto', guard: chatGuard(p.root, wt, readOnly), append, personal: true,
        prompt: `${text}\n\nThe user approved the plan. Do the work now, run the tests, then summarise in plain words.` });
      msg.text = r.text || 'Done.';
      if ((await g.git(wt, ['status', '--porcelain'])).trim()) {
        // A "Start" message stands for the request that produced the plan.
        const asked = [...p.talk.messages].reverse().find(m => m.role === 'user' && m.text !== text)?.text ?? text;
        const job: Job = { id: uid().slice(0, 8), request: asked.slice(0, 300), big: true, state: 'working', base: tip, target: branch, branch: '', created: Date.now(), updated: Date.now() };
        job.branch = `jc/job-${job.id}`;
        await g.git(wt, ['checkout', '-q', '-b', job.branch]);
        await g.commitAll(wt, `feat: ${asked.split('\n')[0].slice(0, 120)}`, true);
        job.head = await g.git(wt, ['rev-parse', 'HEAD']);
        job.files = (await g.changes(wt, tip)).map(c => ({ file: c.file, add: c.add ?? 0, del: c.del ?? 0 }));
        job.summary = r.text.slice(0, 2000);
        const checks = C.checksFor(wt, p.checks);
        if (checks.length) job.checks = (await C.runChecks(checks, wt, claudeEnv(), 10 * 60_000)).results;
        job.state = 'ready'; p.jobs.push(job); p.jobs = p.jobs.slice(-50); msg.jobId = job.id;
        await g.git(wt, ['checkout', '-q', '--detach', tip]);
      }
    }
    p.talk.messages.push(msg); p.talk.messages = p.talk.messages.slice(-400);
    this.store.event(p, msg.jobId ? `Claude changed ${p.jobs[p.jobs.length - 1].files?.length ?? 0} file(s)` : 'Claude replied');
  }

  // Add a job's commits to the user's branch: fast-forward when possible, otherwise a merge commit.
  async apply(p: ControlProject, job: Job) {
    if (job.state !== 'ready' || !job.head) throw new Error('Only a finished change can be approved.');
    if (await g.currentBranch(p.root) !== job.target) throw new Error(`Switch your project back to ${job.target} first.`);
    const before = await g.git(p.root, ['rev-parse', 'HEAD']);
    try { await g.git(p.root, ['merge', '--ff-only', '-q', job.head]); }
    catch {
      try { await g.git(p.root, ['merge', '--no-ff', '--no-edit', '-q', job.head]); }
      catch (e: any) { await g.git(p.root, ['merge', '--abort']).catch(() => ''); throw new Error(/local changes|untracked/i.test(e.message) ? 'Your own unsaved edits touch the same files. Commit or stash them, then approve.' : 'It clashes with newer changes. Ask Claude to redo it on the latest code.'); }
    }
    job.applied = { from: before, to: await g.git(p.root, ['rev-parse', 'HEAD']) }; job.state = 'applied'; job.note = undefined; job.updated = Date.now();
    this.store.event(p, `Added: ${job.request.slice(0, 80)}`);
  }
  // Put the job's files back to one side of the change, only if nobody changed them since.
  private async swap(p: ControlProject, job: Job, from: string, to: string) {
    const now = await snapTree(p.root), files = (job.files ?? []).map(f => f.file);
    const changed = await blobDiff(p.root, now, from, files);
    if (changed.length) throw new Error(`These files changed since, so nothing was touched: ${changed.slice(0, 5).join(', ')}. Ask Claude to undo it instead.`);
    await writeTree(p.root, to, files);
  }
  async undo(p: ControlProject, job: Job) {
    if (job.direct) {
      if (job.state !== 'applied') throw new Error('Nothing to undo.');
      await this.swap(p, job, job.head!, job.base); job.state = 'undone'; job.updated = Date.now(); this.store.event(p, `Undone: ${job.request.slice(0, 80)}`); return;
    }
    if (job.state === 'ready') { job.state = 'undone'; job.updated = Date.now(); this.store.event(p, `Discarded: ${job.request.slice(0, 80)}`); return; }
    if (job.state !== 'applied' || !job.applied) throw new Error('Nothing to undo.');
    if (await g.currentBranch(p.root) !== job.target) throw new Error(`Switch your project back to ${job.target} first.`);
    try { await g.git(p.root, ['revert', '--no-edit', `${job.applied.from}..${job.applied.to}`]); }
    catch { await g.git(p.root, ['revert', '--abort']).catch(() => ''); throw new Error('Later changes depend on this one, or you have unsaved edits in the same files. Nothing was changed.'); }
    job.state = 'undone'; job.reverted = true; job.updated = Date.now(); this.store.event(p, `Undone: ${job.request.slice(0, 80)}`);
  }
  async restore(p: ControlProject, job: Job) {
    if (job.direct) {
      if (job.state !== 'undone') throw new Error('Only an undone change can be brought back.');
      await this.swap(p, job, job.base, job.head!); job.state = 'applied'; job.updated = Date.now(); this.store.event(p, `Brought back: ${job.request.slice(0, 80)}`); return;
    }
    if (job.state !== 'undone' || job.reverted) throw new Error('This change was already added and undone; ask Claude to redo it.');
    job.state = 'ready'; job.updated = Date.now(); this.store.event(p, `Brought back: ${job.request.slice(0, 80)}`);
  }
  async diff(p: ControlProject, job: Job) { return job.head ? (await g.git(p.root, ['diff', '--no-color', '--no-ext-diff', job.base, job.head])).slice(0, 200_000) : ''; }

  status() {
    return this.store.data.projects.map(p => {
      const ready = p.jobs.filter(j => j.state === 'ready').length, last = p.talk.messages[p.talk.messages.length - 1];
      return `- ${p.name} (${p.root}): ${this.live.has(`${p.id}:talk`) ? 'Claude is working' : ready ? `${ready} change(s) waiting for approval` : 'idle'}${last ? `; last message (shortened): ${last.text.slice(0, 240).replace(/\s+/g, ' ')}` : ''}${this.apps.get(p.id)?.state === 'running' ? '; app running' : ''}`;
    }).join('\n');
  }
  async mainSend(text: string) {
    const key = 'main';
    if (this.live.has(key)) throw new Error('Claude is still answering. Wait or press Stop.');
    const talk = this.store.data.main, roots = this.store.data.projects.filter(p => fs.existsSync(p.root)).map(p => fs.realpathSync(p.root));
    talk.messages.push({ id: uid(), role: 'user', text, at: Date.now() }); this.store.save();
    const cwd = path.join(this.stateDir, 'main'); fs.mkdirSync(cwd, { recursive: true });
    const inside = (f: string) => roots.some(r => { const rel = path.relative(r, path.resolve(cwd, f)); return !rel.startsWith('..') && !path.isAbsolute(rel); });
    const guard = (tool: string, input: Record<string, unknown>) => {
      if (!['Read', 'Glob', 'Grep'].includes(tool)) return 'The main chat only reads.';
      const f = input.file_path ?? input.path; if (typeof f === 'string' && !inside(f)) return 'Only your registered projects can be read.';
    };
    void this.turn(key, { cwd, talk, model: 'sonnet', effort: 'low', label: 'Main chat', readOnly: true, guard, addDirs: roots, append: MAIN,
      prompt: `Projects now:\n${this.status() || '- none registered'}\n\nUser: ${text}` })
      .then(r => { talk.messages.push({ id: uid(), role: 'assistant', text: r.text || '…', at: Date.now() }); talk.messages = talk.messages.slice(-200); this.store.save(); })
      .catch(e => { talk.messages.push({ id: uid(), role: 'error', text: String(e.message), at: Date.now() }); this.store.save(); });
  }

  // The / menu before the first message: open Claude Code in the project without a prompt, ask for its commands,
  // close it. Costs no tokens. Cached on the project; refreshed after each chat turn as well.
  async commands(p: ControlProject) {
    // A list from before the /jc:sprint skill existed is refreshed once.
    // Also refreshed when a plugin, skill or command was installed or changed since it was cached.
    if (p.commands && this.store.data.modelListAt && Date.now() - p.commands.at < 6 * 3_600_000 && p.commands.list.some(c => c.name === 'jc:sprint') && !setupChangedSince(p.commands.at, p.root)) return p.commands.list;
    const bin = this.deps.bin?.() ?? claudeBin(''); if (!bin) return [];
    const session: AgentSession = (this.deps.makeSession ?? ((x: SessionOptions) => new Session(x)))({
      bin, cwd: p.root, sessionId: uid(), resume: false, mode: 'default', model: p.model, isolatedSettings: false, personal: true,
      tools: ['Read', 'Skill'], allowed: [], rules: () => [], env: claudeEnv(), idleMs: 30_000, label: `${p.name} commands`, readOnly: true, append: '', plugins: [ensureCenterPlugin(p.root)],
    });
    try {
      await session.start();
      const list = await Promise.race([session.listCommands?.() ?? Promise.resolve([]), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 20_000))]);
      const models = await Promise.race([session.listModels?.() ?? Promise.resolve([]), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 15_000))]).catch(e => { console.error('Model list:', e?.message ?? e); return []; });
      this.store.data.modelListAt = Date.now(); this.store.data.modelList = models?.length ? models : this.store.data.modelList ?? [];
      p.commands = { at: Date.now(), list }; this.store.save(); return list;
    } catch { return p.commands?.list ?? []; } finally { session.kill(); }
  }

  // Commit messages for the Commit dialog when the chat proposed none: one short, tool-less Haiku answer from the diff,
  // the project's recent commit subjects and the chat's last reply (which often says how the work splits).
  async suggestCommits(p: ControlProject): Promise<CommitGroup[]> {
    const files = await changedFiles(p.root); if (!files.length) return [];
    const bin = this.deps.bin?.() ?? claudeBin(''); if (!bin) return [];
    const c = await commitContext(p.root, files), last = [...p.talk.messages].reverse().find(m => m.role === 'assistant')?.text.slice(0, 3000) ?? '';
    const prompt = [
      'Write git commit messages for these uncommitted changes. Group the files into 1 to 4 logical commits (one commit is fine when it is one piece of work).',
      'Reply with only a JSON array: [{"message":"subject line, then a blank line and a short body if useful","files":["path", ...]}]. Every file goes in exactly one commit. Use the paths exactly as listed.',
      'Follow the style of the recent subjects (prefixes, tense, length). Say what changed and why, plainly. No co-author or tool lines.',
      `Changed files:\n${files.map(f => `${f.code} ${f.path}`).join('\n')}`,
      `Recent subjects:\n${c.subjects || '(none)'}`,
      last ? `The assistant's last chat reply (it may name how to split the commits):\n${last}` : '',
      `Stat:\n${c.stat}`, `Diff:\n${c.diff}`,
    ].filter(Boolean).join('\n\n');
    const session: AgentSession = (this.deps.makeSession ?? ((x: SessionOptions) => new Session(x)))({
      bin, cwd: p.root, sessionId: uid(), resume: false, mode: 'default', model: 'haiku', effort: 'low', isolatedSettings: true, tools: [], allowed: [], rules: () => [],
      env: claudeEnv(), idleMs: 30_000, label: `${p.name} commit message`, readOnly: true, append: '',
    });
    try {
      const text = await new Promise<string>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout')), 60_000);
        session.on('turn', (r: TurnEnd) => { clearTimeout(t); resolve(r.text ?? ''); });
        session.on('exit', (e?: string) => { clearTimeout(t); reject(new Error(e || 'stopped')); });
        session.start(prompt).catch(reject);
      });
      return parseSuggestion(text, files);
    } catch { return []; } finally { session.kill(); }
  }

  // Run app: one of the project's own ways of starting (see control-run). Every part runs in its own process group;
  // links come from what the app prints, or from its expected ports once they answer.
  startApp(p: ControlProject, planId?: string) {
    const cur = this.apps.get(p.id); if (cur && (cur.state === 'running' || cur.state === 'starting')) return;
    const plans = runPlans(p.root), plan = plans.find(x => x.id === planId) ?? plans.find(x => !x.needs || onPath(x.needs)) ?? plans[0];
    if (!plan) throw new Error('JustCode could not tell how to start this project.');
    if (plan.needs && !onPath(plan.needs)) throw new Error(`${plan.label} needs ${plan.needs}, which is not installed on this computer.`);
    const run: AppRun = { plan: plan.id, cmd: plan.parts.map(x => x.cmd).join('  +  '), state: 'starting', lines: [], urls: [], started: Date.now(), procs: [], waiting: plan.parts.flatMap(x => x.ports.map(port => ({ port, name: x.names?.[port] ?? x.label }))) };
    this.apps.set(p.id, run); this.checks.delete(p.id);
    void localDomains(plan.domains ?? []).then(d => { run.domains = d; this.emit(); });
    const many = plan.parts.length > 1;
    const addUrl = (url: string, label: string) => { if (!run.urls.some(u => u.url === url)) run.urls.push({ label, url }); if (run.state === 'starting') run.state = 'running'; };
    for (const part of plan.parts) {
      const proc = spawn(part.cmd, { cwd: part.cwd, env: { ...claudeEnv(), FORCE_COLOR: '0' }, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], shell: true });
      run.procs.push(proc);
      const take = (b: Buffer) => {
        for (const raw of b.toString().split(/\r?\n/)) {
          const line = raw.replace(ANSI, '').trimEnd(); if (!line.trim()) continue;
          run.lines.push((many ? `[${part.label}] ` : '') + line.slice(0, 400)); if (run.lines.length > 300) run.lines.shift();
          // Inside Docker Compose, printed links use the container's own ports, not the ones on this computer.
          if (plan.id !== 'compose') for (const url of line.match(URL_RE) ?? []) addUrl(url.replace(/[.,;]+$/, '').replace('0.0.0.0', 'localhost'), /network/i.test(line) ? 'On your network' : many ? part.label : 'On this computer');
        }
        this.emit();
      };
      proc.stdout!.on('data', take); proc.stderr!.on('data', take);
      proc.on('error', e => { run.state = 'failed'; run.lines.push(e.message); this.emit(); });
      proc.on('exit', code => {
        if (run.state === 'stopped') return;
        // One part stopping takes the others down: a half-running app only confuses.
        run.lines.push(`${many ? `[${part.label}] ` : ''}stopped (exit code ${code ?? 'signal'})`);
        const was = run.state; run.state = code === 0 && run.urls.length ? 'stopped' : 'failed'; this.killAll(run); this.emit();
        if (run.state === 'failed' && was !== 'failed') void this.findBusy(p, run, plan.parts.flatMap(x => x.ports));
      });
    }
    this.watch(p, run, plan);
  }
  // Apps that print no link (Docker, Django) still get one when their expected port gives a real web answer.
  // A bare open port is not enough: Docker opens ports long before the app inside is ready.
  private watch(p: ControlProject, run: AppRun, plan: RunPlan) {
    const many = plan.parts.length > 1;
    const addUrl = (url: string, label: string) => { if (!run.urls.some(u => u.url === url)) run.urls.push({ label, url }); if (run.state === 'starting') run.state = 'running'; };
    let tick = 0;
    const ports = plan.parts.flatMap(x => x.ports.map(port => ({ port, label: many || plan.parts[0].ports.length > 1 ? `${x.label === 'docker compose' ? 'Port' : x.label} ${port}` : 'On this computer' })));
    const secure = (port: number) => port === 443 || port === 8443;
    const probe = setInterval(() => {
      if (run.state === 'stopped' || run.state === 'failed') { clearInterval(probe); return; }
      // An app found already running can also be stopped outside JustCode: notice that.
      if (run.found && ++tick % 5 === 0) void this.stillUp(p, run).then(up => { if (!up && run.state === 'running' && !run.found?.stopping) { run.state = 'stopped'; run.lines.push('The app stopped outside JustCode.'); this.emit(); } });
      for (const x of ports) {
        const lib = secure(x.port) ? https : http;
        const req = lib.get({ host: '127.0.0.1', port: x.port, path: '/', timeout: 1500, rejectUnauthorized: false }, res => {
          res.resume();
          run.waiting = run.waiting.filter(w => w.port !== x.port);
          const base = `${secure(x.port) ? 'https' : 'http'}://localhost${x.port === 443 || x.port === 80 ? '' : `:${x.port}`}/`;
          // The project's own domains that point at this computer come first: they match its certificates and cookies.
          void localDomains(plan.domains ?? []).then(names => {
            for (const n of names) if (x.port === 443 || (x.port === 80 && !ports.some(y => y.port === 443))) addUrl(`${secure(x.port) ? 'https' : 'http'}://${n}/`, n);
            addUrl(base, x.label); this.emit();
          });
        });
        req.on('error', () => req.destroy()); req.on('timeout', () => req.destroy());
      }
    }, 2000);
    this.emit();
  }
  private async stillUp(p: ControlProject, run: AppRun) {
    const f = run.found!; if (f.pids) return f.pids.some(alive);
    if (f.containers) return !!(await exec('docker', ['ps', '-q', '--no-trunc', ...f.containers.flatMap(c => ['--filter', `id=${c}`])], p.root, 10_000)).trim();
    return !!(await exec('docker', ['compose', '-f', f.compose!, 'ps', '--status', 'running', '-q'], p.root, 10_000)).trim();
  }
  // Is the app already running, though JustCode did not start it in this session? Then show that one instead of
  // starting a second copy: this project's Compose services that run, or a process from its folder on one of its ports.
  async findRunning(p: ControlProject): Promise<boolean> {
    const busy = () => { const cur = this.apps.get(p.id); return !!cur && (cur.state === 'running' || cur.state === 'starting' || !!cur.found?.stopping); };
    if (busy() || !fs.existsSync(p.root)) return busy();
    const plans = runPlans(p.root), needDocker = plans.some(x => x.needs === 'docker') && onPath('docker');
    const dockerUp = needDocker && !!(await exec('docker', ['version', '--format', '{{.Server.Version}}'], p.root, 10_000)).trim();
    let partial: string[] | undefined;
    for (const plan of plans) {
      let found: AppRun['found'];
      if (plan.id === 'compose') {
        const file = /-f (\S+)/.exec(plan.parts[0].cmd)?.[1], lines = (t: string) => t.split('\n').map(x => x.trim()).filter(Boolean);
        const up = file && dockerUp ? lines(await exec('docker', ['compose', '-f', file, 'ps', '--status', 'running', '--services'], p.root, 10_000)) : [];
        // Every service up is the app running; only some (say a mail catcher) is not: Run app then starts the rest.
        const all = up.length ? lines(await exec('docker', ['compose', '-f', file!, 'config', '--services'], p.root, 10_000)) : [];
        if (up.length && all.every(x => up.includes(x))) found = { compose: file! }; else if (up.length) partial = up;
      } else if (plan.id === 'docker') {
        const tag = /docker build -t (\S+)/.exec(plan.parts[0].cmd)?.[1];
        const ids = tag && dockerUp ? (await exec('docker', ['ps', '-q', '--no-trunc', '--filter', `ancestor=${tag}`], p.root, 10_000)).split('\n').filter(Boolean) : [];
        if (ids.length) found = { containers: ids };
      } else if (plan.id === 'local') {
        const pids = new Set<number>();
        for (const port of plan.parts.flatMap(x => x.ports)) { const h = await portHolder(port, p.root); if (h?.mine && !h.service) pids.add(h.pid); }
        if (pids.size) found = { pids: [...pids] };
      }
      if (!found) continue;
      if (busy()) return true;
      const run: AppRun = { plan: plan.id, cmd: plan.parts.map(x => x.cmd).join('  +  '), state: 'running', lines: ['Already running: started outside JustCode, or before JustCode restarted.'], urls: [], started: Date.now(), procs: [], waiting: plan.parts.flatMap(x => x.ports.map(port => ({ port, name: x.names?.[port] ?? x.label }))), found };
      this.apps.set(p.id, run); this.checks.delete(p.id);
      void localDomains(plan.domains ?? []).then(d => { run.domains = d; this.emit(); });
      this.watch(p, run, plan); return true;
    }
    // Not running: note what would stop it from starting, so the page can say so before Run app is pressed.
    const check: AppCheck = { at: Date.now(), taken: [], ...(needDocker && !dockerUp ? { dockerOff: true } : {}), ...(partial ? { partial } : {}) };
    for (const plan of plans) for (const port of new Set(plan.parts.flatMap(x => x.ports))) {
      const h = await portHolder(port, p.root); if (!h) continue;
      const who = await holderName(h, dockerUp, p.root); if (!who.own) check.taken.push({ plan: plan.id, port, by: who.by });
    }
    if (!busy()) { this.checks.set(p.id, check); this.emit(); }
    return busy();
  }
  private killAll(run: AppRun) {
    for (const proc of run.procs) if (proc.pid && proc.exitCode === null) {
      const pid = proc.pid, kill = (sig: NodeJS.Signals) => { try { process.kill(process.platform === 'win32' ? pid : -pid, sig); } catch { /* gone */ } };
      kill('SIGINT'); setTimeout(() => kill('SIGTERM'), 5000).unref(); setTimeout(() => kill('SIGKILL'), 12000).unref();
    }
  }
  async stopApp(id: string) {
    this.checks.delete(id);
    const run = this.apps.get(id); if (!run) return;
    const f = run.found;
    run.state = 'stopped'; this.killAll(run); this.emit();
    if (!f || f.stopping) return;
    // An app found running: stop this project's Compose services, or the processes from its folder.
    f.stopping = true;
    try {
      if (f.compose) await exec('docker', ['compose', '-f', f.compose, 'stop'], this.store.data.projects.find(x => x.id === id)?.root, 90_000);
      if (f.containers?.length) await exec('docker', ['stop', ...f.containers], undefined, 90_000);
      for (const pid of f.pids ?? []) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
      for (let i = 0; i < 25 && (f.pids ?? []).some(alive); i++) await new Promise(r => setTimeout(r, 200));
      for (const pid of f.pids ?? []) if (alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    } finally { f.stopping = false; run.lines.push('Stopped.'); this.emit(); }
  }
  // A start that failed on a busy port: name what holds it, so the page can offer to stop an old copy.
  private async findBusy(p: ControlProject, run: AppRun, expected: number[]) {
    const said = busyPorts(run.lines); if (!said.length && !run.lines.some(l => /in use|already allocated/i.test(l))) return;
    for (const port of said.length ? said : expected) {
      const h = await portHolder(port, p.root);
      if (h && this.apps.get(p.id) === run) { run.busy = h; this.emit(); return; }
    }
  }
  // Stops the old copy that holds the port (only one started from this project's folder), then starts the app again.
  async freeApp(p: ControlProject) {
    const run = this.apps.get(p.id), b = run?.busy; if (!run || !b) throw new Error('Nothing is holding the app’s port.');
    const now = await portHolder(b.port, p.root);
    if (!now) { run.busy = undefined; this.startApp(p, run.plan); return; }
    if (now.service) { run.busy = now; this.emit(); throw new Error(`Port ${b.port} is held by the background service ${now.service}, which the system starts again when stopped. Open the app that is already running instead.`); }
    if (!now.mine || now.pid !== b.pid) { run.busy = now; this.emit(); throw new Error(`Port ${b.port} is held by a program that is not from this project (${now.cmd.slice(0, 80)}). JustCode will not stop it.`); }
    const kill = (sig: NodeJS.Signals) => { try { process.kill(now.pid, sig); } catch { /* gone */ } };
    kill('SIGTERM');
    for (let i = 0; i < 40 && await portHolder(b.port, p.root); i++) { if (i === 20) kill('SIGKILL'); await new Promise(r => setTimeout(r, 200)); }
    if (await portHolder(b.port, p.root)) throw new Error(`The old copy (process ${now.pid}) did not stop.`);
    run.busy = undefined; this.startApp(p, run.plan);
  }

  // Branches of discarded or added jobs are kept 7 days, then deleted.
  async prune(p: ControlProject, now = Date.now()) {
    for (const j of p.jobs) if ((j.state === 'undone' || j.state === 'applied') && now - j.updated > 7 * 86_400_000 && j.branch && !j.pruned) {
      await g.git(p.root, ['branch', '-D', j.branch]).catch(() => ''); j.pruned = true;
    }
  }
  // Apps JustCode started stop with it; an app that was found running is left as it was.
  close() { this.closed = true; for (const s of this.live.values()) s.kill(); for (const [id, a] of this.apps) if (!a.found) void this.stopApp(id); }
}
