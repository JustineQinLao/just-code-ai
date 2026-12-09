import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import * as dns from 'dns';
import * as os from 'os';
import { spawn, execFile, ChildProcess } from 'child_process';
import { runPlans } from './control-run';
import { Session, SessionOptions, TurnEnd, Answer } from './session';
import { claudeBin, claudeEnv, sessionExists } from './claude';
import { ControlStore, ControlProject, Talk, Job, uid } from './control-store';
import { controlGuard, AgentSession, RuntimeDeps } from './control-runtime';
import * as g from './git';
import * as C from './checks';

// Simple center: one chat per project plus a main chat. Claude decides whether a request is small (do it now) or
// big (ask, then plan, then work after "Start"). Every edit happens in the project's safe copy (.justcode/work);
// JustCode turns the result into a job branch, runs the project's checks once, and adds small jobs to the
// user's branch at once. Approve and Undo are plain Git, no extra Claude turns.

const SMALL_BIG = [
  'You are the JustCode chat for this project. The user may not be technical: answer in plain words, briefly.',
  'Decide the size of each request yourself.',
  'Small (clear, a few files): do it now, run the relevant tests if the project has them, then reply with one to three sentences on what changed.',
  'Big or unclear: do not edit files yet. If a product decision is missing, reply with at most 3 questions as a fenced ```justcode-ask JSON array of {"q":"...","options":["suggested answer (suggested)","other answer"]}. If nothing is unclear, reply with a short plan as a fenced ```justcode-plan JSON array of step strings and wait for the user to say Start.',
  'Questions about the code need no edits. Never commit, switch branches, push or deploy: JustCode handles Git. Do not claim tests passed without running them.',
  'Never start, stop or restart the app, dev servers, Docker or other processes: the user does that with Run app in JustCode, from the real project folder. If the app needs running, tell them to press Run app.',
  'Quick requests are made right in the user\'s project folder; big jobs run in their own branch folder. Local settings files (.env and similar) are the user\'s real ones: use them, never edit them.',
].join('\n');

// Extra tools a project chat has, like Claude Code in a terminal: skills, a to-do list, web search and fetch.
const CHAT_TOOLS = ['Skill', 'TodoWrite', 'WebSearch', 'WebFetch'];

// Chat sessions may not start or stop apps and processes: that is Run app's job, and from the safe copy it would
// run without the real settings or hit other projects (another project's containers holding a port).
const PROCESS = /\b(?:docker(?:-compose)?|podman)\b(?:\s+compose)?(?:\s+-[^\s]+(?:\s+[^-\s][^\s]*)?)*\s+(?:up|run|start|stop|restart|down|kill|rm|rmi|prune|pause|unpause|exec|create)\b|\b(?:pkill|killall)\b|(?:^|[;&|]\s*|\bxargs\s+)kill\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview)\b|\bng\s+serve\b|\bmanage\.py\s+runserver\b|\buvicorn\b|\bflask\s+run\b|\brails\s+s(?:erver)?\b|\bartisan\s+serve\b|\bbrew\s+services\b|\blaunchctl\b|\bsystemctl\b/;
export function chatGuard(root: string, cwd: string, readOnly: boolean): NonNullable<SessionOptions['guard']> {
  const base = controlGuard(root, cwd, readOnly, CHAT_TOOLS);
  return (tool, input) => {
    if (tool === 'Bash' && PROCESS.test(String(input.command ?? ''))) return 'Starting or stopping apps, servers, containers or processes is done with Run app in JustCode, from the real project folder. Tell the user to press Run app.';
    return base(tool, input);
  };
}

// Local settings Git leaves out (.env files) are linked from the real project into the safe copy, so tests and builds
// use the user's existing settings: one file, always current, no second copy of secrets. Git ignores them, so they
// never become part of a change; edits through the link are refused by the guard (the target is outside the copy).
const SETTINGS = /^\.env(?:\..+)?$/;
const SETTINGS_SKIP = new Set(['node_modules', '.git', '.justcode', 'dist', 'build', 'vendor', 'venv', '.venv', 'target']);
export function linkSettings(root: string, wt: string) {
  const walk = (rel: string, depth: number) => {
    let entries: fs.Dirent[]; try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) { if (depth < 3 && !SETTINGS_SKIP.has(e.name)) walk(r, depth + 1); continue; }
      if (!e.isFile() || !SETTINGS.test(e.name) || /\.(example|sample|template|dist)$/.test(e.name)) continue;
      const dest = path.join(wt, r), src = path.join(root, r);
      let link: string | undefined; try { link = fs.readlinkSync(dest); } catch { /* not a link */ }
      if (link === src) continue;
      // A tracked file is already in the safe copy at its committed version; only fill in what Git left out.
      if (!link && fs.existsSync(dest)) continue;
      try { fs.mkdirSync(path.dirname(dest), { recursive: true }); if (link) fs.unlinkSync(dest); fs.symlinkSync(src, dest); } catch { /* skip */ }
    }
  };
  walk('', 0);
}
const MAIN = 'You are the JustCode main chat. You see a status summary of all the user\'s projects and may read their files. You never edit anything. Answer in plain words, briefly; name the project for each point.';

export interface AppRun { plan: string; cmd: string; state: 'starting' | 'running' | 'stopped' | 'failed'; lines: string[]; urls: { label: string; url: string }[]; started: number; procs: ChildProcess[]
  // Ports the project says it serves on that have not given a web answer yet (shown, so a missing link is explained).
  waiting: { port: number; name: string }[]; domains?: string[] }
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

export class ControlWork {
  readonly live = new Map<string, AgentSession>();
  readonly apps = new Map<string, AppRun>();
  private closed = false;
  constructor(readonly store: ControlStore, private acquire: (p: ControlProject) => void, private deps: RuntimeDeps = {}, private stateDir = store.dir) {}
  private emit() { this.store.events.emit('change'); }
  view() {
    return {
      live: [...this.live].map(([id, s]) => ({ id, steps: s.steps.filter(x => x.kind === 'say' || x.kind === 'tool').slice(-6).map(x => x.text), asks: [...s.asks.values()] })),
      apps: Object.fromEntries([...this.apps].map(([id, a]) => [id, { plan: a.plan, cmd: a.cmd, state: a.state, waiting: a.waiting, domains: a.domains, lines: a.lines.slice(-12), urls: a.urls, started: a.started }])),
    };
  }
  answer(key: string, a: Answer) { if (!this.live.get(key)?.answer(a)) throw new Error('This question has expired.'); }
  stop(key: string) { this.live.get(key)?.kill(); }

  // One Claude turn; the session is resumed next time while its context stays small.
  private turn(key: string, o: { cwd: string; talk: Talk; prompt: string; model: string; effort: string; label: string; readOnly: boolean; anyCommand?: boolean; guard: SessionOptions['guard']; addDirs?: string[]; append: string; personal?: boolean; onCommands?: (list: { name: string; description: string; argumentHint?: string }[]) => void }): Promise<TurnEnd> {
    if (this.closed) throw new Error('JustCode is stopping.');
    if (this.live.has(key)) throw new Error('Claude is still answering here. Wait or press Stop.');
    const bin = this.deps.bin?.() ?? claudeBin('');
    if (!bin) throw new Error('Claude Code was not found. Install it and sign in, then try again.');
    const exists = this.deps.sessionExists ?? sessionExists;
    let id = o.talk.sessionId;
    if (id && (!exists(o.cwd, id) || (o.talk.contextTokens ?? 0) > 80_000)) id = undefined;
    const fresh = !id; o.talk.sessionId = id ?? uid();
    const session: AgentSession = (this.deps.makeSession ?? ((x: SessionOptions) => new Session(x)))({
      // personal: the user's own Claude setup (their commands, skills, plugins, CLAUDE.md) like the Claude Code terminal.
      bin, cwd: o.cwd, sessionId: o.talk.sessionId, resume: !fresh, mode: 'default', model: o.model, effort: o.effort || undefined, isolatedSettings: !o.personal, personal: o.personal,
      tools: [...(o.readOnly ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash']), ...(o.personal ? CHAT_TOOLS : [])],
      allowed: o.readOnly ? ['Read', 'Glob', 'Grep'] : o.anyCommand ? ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash'] : ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(npx --no-install:*)', 'Bash(pnpm test:*)', 'Bash(yarn test:*)'],
      rules: () => [], env: claudeEnv(), idleMs: 60_000, label: o.label, readOnly: o.readOnly, guard: o.guard, addDirs: o.addDirs, append: o.append,
    });
    this.live.set(key, session); this.emit();
    // A fresh session gets the last few messages so a rotated chat keeps its thread; a resumed one already has it.
    const recent = fresh ? o.talk.messages.slice(-6, -1).map(m => `${m.role}: ${m.text.slice(0, 1500)}`).join('\n') : '';
    return new Promise<TurnEnd>((resolve, reject) => {
      let done = false, result: TurnEnd | undefined, exitTimer: NodeJS.Timeout | undefined;
      const finish = (err?: Error) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(exitTimer); this.live.delete(key); this.emit(); err ? reject(err) : resolve(result!); };
      const timer = setTimeout(() => { session.kill(); finish(new Error('Claude took longer than 30 minutes, so it was stopped. Nothing was lost.')); }, 30 * 60_000);
      session.on('change', () => this.emit());
      session.on('turn', (r: TurnEnd) => {
        o.talk.sessionId = r.sessionId ?? o.talk.sessionId; o.talk.contextTokens = session.context; result = r;
        exitTimer = setTimeout(() => { session.kill(); finish(r.ok ? undefined : new Error(r.error ?? 'Claude did not finish.')); }, 6000);
        // Refresh the / menu from the same session before it closes (no model request).
        const list = o.onCommands && session.listCommands ? Promise.race([session.listCommands().then(l => o.onCommands!(l)).catch(() => undefined), new Promise(r2 => setTimeout(r2, 1500))]) : Promise.resolve();
        void list.then(() => session.close());
      });
      session.on('exit', (e?: string) => finish(result ? (result.ok ? undefined : new Error(result.error ?? 'Claude did not finish.')) : new Error(e || 'Stopped.')));
      session.start(`${recent ? `Earlier in this chat:\n${recent}\n\n` : ''}${o.prompt}`).catch(e => { session.kill(); finish(e); });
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

  async send(p: ControlProject, text: string, big: boolean) {
    const key = `${p.id}:talk`;
    if (this.live.has(key)) throw new Error('Claude is still answering here. Wait or press Stop.');
    // /clear is JustCode's own: a fresh conversation next time (the old messages stay visible here).
    if (/^\/(clear|new)\s*$/.test(text.trim())) {
      p.talk.sessionId = undefined; p.talk.contextTokens = 0;
      p.talk.messages.push({ id: uid(), role: 'user', text, at: Date.now() }, { id: uid(), role: 'assistant', text: 'Started a fresh conversation. Claude no longer remembers the messages above.', at: Date.now() });
      this.store.save(); return;
    }
    this.acquire(p);
    p.talk.messages.push({ id: uid(), role: 'user', text, at: Date.now() }); this.store.save();
    void this.run(p, text, big, key).catch(e => { p.talk.messages.push({ id: uid(), role: 'error', text: String(e.message), at: Date.now() }); this.store.event(p, `Chat: ${e.message}`); });
  }
  // Small requests and questions: Claude works in the project folder itself, like Claude Code in a terminal. JustCode
  // records the folder before and after (a Git tree written through a private index, so the user's staging area is
  // untouched) to show the change and undo exactly those files. Big jobs, after a plan and Start, get their own
  // worktree and branch and wait for Approve.
  private async run(p: ControlProject, text: string, big: boolean, key: string) {
    const mode = p.permission ?? 'ask', readOnly = mode === 'read';
    const append = readOnly ? `${SMALL_BIG}\nThis chat is read-only: answer and plan, never edit.` : SMALL_BIG;
    const msg = { id: uid(), role: 'assistant' as const, text: '', at: Date.now(), jobId: undefined as string | undefined };
    if (!big) {
      await g.exclude(p.root, false);
      const branch = await g.currentBranch(p.root), before = await snapTree(p.root);
      const r = await this.turn(key, { cwd: p.root, talk: p.talk, model: p.model, effort: p.effort, label: p.name, readOnly, anyCommand: mode === 'auto', guard: chatGuard(p.root, p.root, readOnly), append, prompt: text, personal: true, onCommands: list => { p.commands = { at: Date.now(), list }; } });
      msg.text = r.text || 'Done.';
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
    if (p.commands && Date.now() - p.commands.at < 6 * 3_600_000) return p.commands.list;
    const bin = this.deps.bin?.() ?? claudeBin(''); if (!bin) return [];
    const session: AgentSession = (this.deps.makeSession ?? ((x: SessionOptions) => new Session(x)))({
      bin, cwd: p.root, sessionId: uid(), resume: false, mode: 'default', model: p.model, isolatedSettings: false, personal: true,
      tools: ['Read', 'Skill'], allowed: [], rules: () => [], env: claudeEnv(), idleMs: 30_000, label: `${p.name} commands`, readOnly: true, append: '',
    });
    try {
      await session.start();
      const list = await Promise.race([session.listCommands?.() ?? Promise.resolve([]), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 20_000))]);
      p.commands = { at: Date.now(), list }; this.store.save(); return list;
    } catch { return p.commands?.list ?? []; } finally { session.kill(); }
  }

  // Run app: one of the project's own ways of starting (see control-run). Every part runs in its own process group;
  // links come from what the app prints, or from its expected ports once they answer.
  startApp(p: ControlProject, planId?: string) {
    const cur = this.apps.get(p.id); if (cur && (cur.state === 'running' || cur.state === 'starting')) return;
    const plans = runPlans(p.root), plan = plans.find(x => x.id === planId) ?? plans.find(x => !x.needs || onPath(x.needs)) ?? plans[0];
    if (!plan) throw new Error('JustCode could not tell how to start this project.');
    if (plan.needs && !onPath(plan.needs)) throw new Error(`${plan.label} needs ${plan.needs}, which is not installed on this computer.`);
    const run: AppRun = { plan: plan.id, cmd: plan.parts.map(x => x.cmd).join('  +  '), state: 'starting', lines: [], urls: [], started: Date.now(), procs: [], waiting: plan.parts.flatMap(x => x.ports.map(port => ({ port, name: x.names?.[port] ?? x.label }))) };
    this.apps.set(p.id, run);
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
        run.state = code === 0 && run.urls.length ? 'stopped' : 'failed'; this.killAll(run); this.emit();
      });
    }
    // Apps that print no link (Docker, Django) still get one when their expected port gives a real web answer.
    // A bare open port is not enough: Docker opens ports long before the app inside is ready.
    const ports = plan.parts.flatMap(x => x.ports.map(port => ({ port, label: many || plan.parts[0].ports.length > 1 ? `${x.label === 'docker compose' ? 'Port' : x.label} ${port}` : 'On this computer' })));
    const secure = (port: number) => port === 443 || port === 8443;
    const probe = setInterval(() => {
      if (run.state === 'stopped' || run.state === 'failed') { clearInterval(probe); return; }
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
  private killAll(run: AppRun) {
    for (const proc of run.procs) if (proc.pid && proc.exitCode === null) {
      const pid = proc.pid, kill = (sig: NodeJS.Signals) => { try { process.kill(process.platform === 'win32' ? pid : -pid, sig); } catch { /* gone */ } };
      kill('SIGINT'); setTimeout(() => kill('SIGTERM'), 5000).unref(); setTimeout(() => kill('SIGKILL'), 12000).unref();
    }
  }
  stopApp(id: string) {
    const run = this.apps.get(id); if (!run) return;
    run.state = 'stopped'; this.killAll(run); this.emit();
  }

  // Branches of discarded or added jobs are kept 7 days, then deleted.
  async prune(p: ControlProject, now = Date.now()) {
    for (const j of p.jobs) if ((j.state === 'undone' || j.state === 'applied') && now - j.updated > 7 * 86_400_000 && j.branch && !j.pruned) {
      await g.git(p.root, ['branch', '-D', j.branch]).catch(() => ''); j.pruned = true;
    }
  }
  close() { this.closed = true; for (const s of this.live.values()) s.kill(); for (const id of this.apps.keys()) this.stopApp(id); }
}
