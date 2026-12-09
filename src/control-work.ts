import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import * as dns from 'dns';
import { spawn, ChildProcess } from 'child_process';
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
].join('\n');
const MAIN = 'You are the JustCode main chat. You see a status summary of all the user\'s projects and may read their files. You never edit anything. Answer in plain words, briefly; name the project for each point.';

export interface AppRun { plan: string; cmd: string; state: 'starting' | 'running' | 'stopped' | 'failed'; lines: string[]; urls: { label: string; url: string }[]; started: number; procs: ChildProcess[] }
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
      apps: Object.fromEntries([...this.apps].map(([id, a]) => [id, { plan: a.plan, cmd: a.cmd, state: a.state, lines: a.lines.slice(-12), urls: a.urls, started: a.started }])),
    };
  }
  answer(key: string, a: Answer) { if (!this.live.get(key)?.answer(a)) throw new Error('This question has expired.'); }
  stop(key: string) { this.live.get(key)?.kill(); }

  // One Claude turn; the session is resumed next time while its context stays small.
  private turn(key: string, o: { cwd: string; talk: Talk; prompt: string; model: string; effort: string; label: string; readOnly: boolean; anyCommand?: boolean; guard: SessionOptions['guard']; addDirs?: string[]; append: string }): Promise<TurnEnd> {
    if (this.closed) throw new Error('JustCode is stopping.');
    if (this.live.has(key)) throw new Error('Claude is still answering here. Wait or press Stop.');
    const bin = this.deps.bin?.() ?? claudeBin('');
    if (!bin) throw new Error('Claude Code was not found. Install it and sign in, then try again.');
    const exists = this.deps.sessionExists ?? sessionExists;
    let id = o.talk.sessionId;
    if (id && (!exists(o.cwd, id) || (o.talk.contextTokens ?? 0) > 80_000)) id = undefined;
    const fresh = !id; o.talk.sessionId = id ?? uid();
    const session: AgentSession = (this.deps.makeSession ?? ((x: SessionOptions) => new Session(x)))({
      bin, cwd: o.cwd, sessionId: o.talk.sessionId, resume: !fresh, mode: 'default', model: o.model, effort: o.effort || undefined, isolatedSettings: true,
      tools: o.readOnly ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash'],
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
        session.close();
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
    return { wt, branch, tip };
  }

  async send(p: ControlProject, text: string, big: boolean) {
    const key = `${p.id}:talk`;
    if (this.live.has(key)) throw new Error('Claude is still answering here. Wait or press Stop.');
    this.acquire(p);
    p.talk.messages.push({ id: uid(), role: 'user', text, at: Date.now() }); this.store.save();
    void this.run(p, text, big, key).catch(e => { p.talk.messages.push({ id: uid(), role: 'error', text: String(e.message), at: Date.now() }); this.store.event(p, `Chat: ${e.message}`); });
  }
  private async run(p: ControlProject, text: string, big: boolean, key: string) {
    const { wt, branch, tip } = await this.safeCopy(p);
    // The guard (a PreToolUse hook) still blocks Git, .justcode and paths outside the safe copy in every mode.
    const mode = p.permission ?? 'ask', readOnly = mode === 'read';
    const r = await this.turn(key, { cwd: wt, talk: p.talk, model: p.model, effort: p.effort, label: p.name, readOnly, anyCommand: mode === 'auto',
      guard: controlGuard(p.root, wt, readOnly), append: readOnly ? `${SMALL_BIG}\nThis chat is read-only: answer and plan, never edit.` : SMALL_BIG,
      prompt: big ? `${text}\n\nThe user approved the plan. Do the work now, run the tests, then summarise in plain words.` : text });
    const msg = { id: uid(), role: 'assistant' as const, text: r.text || 'Done.', at: Date.now(), jobId: undefined as string | undefined };
    if ((await g.git(wt, ['status', '--porcelain'])).trim()) {
      // A "Start" message stands for the request that produced the plan.
      const asked = big ? [...p.talk.messages].reverse().find(m => m.role === 'user' && m.text !== text)?.text ?? text : text;
      const job: Job = { id: uid().slice(0, 8), request: asked.slice(0, 300), big, state: 'working', base: tip, target: branch, branch: '', created: Date.now(), updated: Date.now() };
      job.branch = `jc/job-${job.id}`;
      await g.git(wt, ['checkout', '-q', '-b', job.branch]);
      await g.commitAll(wt, `${big ? 'feat' : 'fix'}: ${asked.split('\n')[0].slice(0, 120)}`, true);
      job.head = await g.git(wt, ['rev-parse', 'HEAD']);
      job.files = (await g.changes(wt, tip)).map(c => ({ file: c.file, add: c.add ?? 0, del: c.del ?? 0 }));
      job.summary = r.text.slice(0, 2000);
      const checks = C.checksFor(wt, p.checks);
      if (checks.length) { job.checks = (await C.runChecks(checks, wt, claudeEnv(), 10 * 60_000)).results; }
      job.state = 'ready'; p.jobs.push(job); p.jobs = p.jobs.slice(-50); msg.jobId = job.id;
      await g.git(wt, ['checkout', '-q', '--detach', tip]);
      const passed = !job.checks || job.checks.every(c => c.ok);
      if (!big && passed) await this.apply(p, job).catch(e => { job.note = `Not added yet: ${e.message}`; });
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
  async undo(p: ControlProject, job: Job) {
    if (job.state === 'ready') { job.state = 'undone'; job.updated = Date.now(); this.store.event(p, `Discarded: ${job.request.slice(0, 80)}`); return; }
    if (job.state !== 'applied' || !job.applied) throw new Error('Nothing to undo.');
    if (await g.currentBranch(p.root) !== job.target) throw new Error(`Switch your project back to ${job.target} first.`);
    try { await g.git(p.root, ['revert', '--no-edit', `${job.applied.from}..${job.applied.to}`]); }
    catch { await g.git(p.root, ['revert', '--abort']).catch(() => ''); throw new Error('Later changes depend on this one, or you have unsaved edits in the same files. Nothing was changed.'); }
    job.state = 'undone'; job.reverted = true; job.updated = Date.now(); this.store.event(p, `Undone: ${job.request.slice(0, 80)}`);
  }
  restore(p: ControlProject, job: Job) {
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

  // Run app: one of the project's own ways of starting (see control-run). Every part runs in its own process group;
  // links come from what the app prints, or from its expected ports once they answer.
  startApp(p: ControlProject, planId?: string) {
    const cur = this.apps.get(p.id); if (cur && (cur.state === 'running' || cur.state === 'starting')) return;
    const plans = runPlans(p.root), plan = plans.find(x => x.id === planId) ?? plans.find(x => !x.needs || onPath(x.needs)) ?? plans[0];
    if (!plan) throw new Error('JustCode could not tell how to start this project.');
    if (plan.needs && !onPath(plan.needs)) throw new Error(`${plan.label} needs ${plan.needs}, which is not installed on this computer.`);
    const run: AppRun = { plan: plan.id, cmd: plan.parts.map(x => x.cmd).join('  +  '), state: 'starting', lines: [], urls: [], started: Date.now(), procs: [] };
    this.apps.set(p.id, run);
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
