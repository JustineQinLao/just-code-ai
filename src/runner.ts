import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID, createHash } from 'crypto';
import { EventEmitter } from 'events';
import { Store, Task, spent } from './store';
import * as g from './git';
import { sweepStacks } from './docker';
import * as CodeMap from './codemap';
import * as Terse from './terse';
import * as App from './app';
import { setupSkillBody, designFromCodeBody, fixDesignSteps } from './skill';
import { Session, SessionOptions, Answer, Ask, AgentNode, TurnEnd, RunState, Step } from './session';
import * as R from './registry';
import * as Audit from './audit';
import { SecretsFound, describeSecrets } from './secrets';
import { loadPolicy, violations, toolArg } from './policy';
import { trackIssues, openIssues, acceptedIssues, roundLimit } from './issues';
import { transcript, CHAT_APPEND, TASK_APPEND, PROJECT_APPEND, taskMessage, chatMessage } from './claude';
import { ProjectLine, Owner, LineSession } from './projectline';
import { ensureState } from './state';
import { designCommands, parseFound } from './claude';
import { carryOver, discoverAgents, reviewPrompt, runReview, sessionExists, sessionSize, taskPrompt, adb, userAllowRules, addUsage, Usage, PLANNER_APPEND, plannerFirst, parseProposals, RefineResult, artifactBrief, installedPlugin, webOptions } from './claude';
import * as A from './artifacts';
import { ensurePlugin, pluginDir } from './plugin';
import * as C from './checks';
import * as Out from './outside';
import { Limits, isLimitError } from './limits';

// One Runner per project: starts each task's Claude session in the task's own copy of the project (a git worktree on
// its own branch), moves cards as the work progresses (To do → Doing → Review → Done), runs the AI reviewer, merges,
// and keeps Run all's queue. Everything it starts it also stops: sessions close when idle, reviews time out, and every
// task copy is removed when its task is merged, discarded or deleted (orphans are pruned at startup).

// The folder where checks run on the base branch, to tell failures a task caused from ones it found.
export const BASELINE = '_base';
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export const TEST_CMD = /\b(test|pytest|jest|vitest|spec|build|tsc|check|gradlew|playwright|screenshot|lint)\b/i;
export const UI_FILE = /^\+\+\+ b\/.*\.(html?|css|scss|tsx|jsx|vue|svelte|xml|kt|java|swift|dart|component\.ts)$/m;

export interface RunnerSettings {
  maxParallel: number;
  taskModel: string;
  allowedTools: string[];
  worktreeCopy: string[];
  idleMinutes: number;
  bypassAll?: boolean;   // justCode.bypassAll: every task runs with bypassPermissions
  defaultWhere?: string; // justCode.defaultWhere: auto, direct or branch (the plan panel's starting choice)
  superpowers: boolean;     // load the installed superpowers plugin into task, planner and review sessions
  codeMap?: boolean;
  terseReplies?: boolean;   // the caveman plugin's reply rules in tasks and chats, when it is installed        // tasks and chats get the project's code map (Graphify), when it is installed
  chrome?: boolean;         // tasks and chats get Claude in Chrome (the extension's tools)
  personalSetup: boolean;   // load the user's own Claude setup (plugins, skills, MCP, memory) in tasks: ~7k more tokens per request
  taskEffort: string; plannerModel: string; plannerEffort: string; subagents: boolean;
  freshAfterTokens: number;
  featureEnd?: 'off' | 'tests' | 'review';   // what runs when Run all finishes a feature: nothing (Direct), tests, or tests + one review
  rolloverTokens?: number;  // the project session starts fresh from .justcode/state.md past this much context
  cacheMinutes?: number;    // how long Claude's prompt cache lives: 60 on a subscription, 5 with an API key
  checks: string;           // 'auto', '' (off) or commands, one per line
  setup: string;            // task folder setup: 'auto', '' (off) or a command
  maxCheckRounds: number;   // failing-check rounds sent back to Claude before it waits for you
  checkTimeoutMinutes: number; // a review-fix round starts a fresh session from the task's artifacts once the old one holds this much context
  review: { auto: boolean; model: string; effort: string; lightModel: string; triage: boolean; maxAttempts: number; autoMerge: boolean; mergeIfCannotRun: boolean; commands: string[]; timeoutMinutes: number };
}

export interface RunnerDeps {
  version?: string;   // the extension's version: the JustCode plugin is rewritten when its plugin.json differs
  bin(): string | undefined;
  env(): Record<string, string>;
  settings(): RunnerSettings;
  limits: Limits;
  // toast: show a VS Code notification (errors always do). Everything else only goes to the JustCode output log,
  // so notifications are kept for things you can act on.
  notify(level: 'info' | 'warn' | 'error', text: string, taskId?: string, toast?: boolean): void;
  // A modal question; resolves to the chosen button, or undefined when dismissed.
  choose(text: string, ...buttons: string[]): Promise<string | undefined>;
  cli: string; // out/cli.js, for the reviewer's screenshot command
  // A long background job's live line (a VS Code progress notification): returns the reporter, closed by reporting ''. Optional (tests).
  progress?: (title: string) => ((line: string) => void) | undefined;
  // Publishes an artifact task's page (needs an interactive claude: the Agent SDK cannot publish artifacts).
  publish?(id: string): void;
  // Saves a local copy of every claude.ai artifact source that has none yet (links in `text` are added as sources
  // first), so plans and tasks build on the real page. Resolves when the copies are saved or could not be.
  saveSources?(text: string): Promise<void>;
}

// What a card shows about its live work, beyond what board.json keeps.
export interface Live { phase?: string; run?: RunState; asks: Ask[]; agents: AgentNode[]; context: number; output: number; modeNote?: string; mode?: string; modelUsed?: string; reviewing?: number; busy: boolean; queued: boolean }

/** The mode a task actually runs with: bypass-all forces bypassPermissions. */
export const effectiveMode = <M,>(mode: M, bypassAll?: boolean): M | 'bypassPermissions' => bypassAll ? 'bypassPermissions' : mode;

export const LEASE_MS = 2 * 60_000;

// The steps a session logged since its step count was `from` (its log keeps only the newest ones).
export const since = (s: Session, from: number) => s.steps.slice(Math.max(0, s.steps.length - (s.stepTotal - from)));

export class Runner {
  sessions = new Map<string, Session>();
  starting = new Set<string>();
  reviews = new Map<string, { ac: AbortController; started: number }>();
  busy = new Set<string>();
  checking = new Set<string>();   // tasks whose checks are running now: no review, merge or cleanup meanwhile
  errorSwept = new Set<string>(); // errored reviews the sweep already retried this window
  emptyAt = new Set<string>();
  phase = new Map<string, string>(); // what JustCode itself is doing for a task: setting up, running checks
  setPhase(id: string, text?: string) { if (text) this.phase.set(id, text); else this.phase.delete(id); this.changed(); } // tasks whose branch had nothing to review at their last turn end
  ev = new EventEmitter();
  lock: Promise<unknown> = Promise.resolve();
  sweepTimer?: NodeJS.Timeout;
  sweeping = false;
  unsub: { dispose(): void };
  disposed = false;
  leading = false;
  leaseTimer?: NodeJS.Timeout;
  // The project session: chats, plans and folder tasks, one message at a time (see projectline.ts).
  line: ProjectLine;
  lineFrom = new Map<string, number>();   // task/chat id → where its steps start in the shared session's log
  endPending = new Set<string>();   // features (sprint id, '' = no sprint) a Run all finished tasks of: their end step is due
  endRunning = new Set<string>();
  endSince = new Map<string, number>();   // when the feature's Run all started finishing tasks
  endWaits: ((t: TurnEnd) => void)[] = [];   // feature-end messages waiting for their turn
  lastEndTurn?: TurnEnd;

  // The JustCode plugin (skills, agents) every session loads, rewritten first if it is missing or from another version,
  // plus superpowers when it is installed and on (lean sessions do not load the user's plugins; personal ones do).
  plugins(extra: Array<string | undefined> = []) {
    try { ensurePlugin(this.root, this.d.version ?? '0.0.0'); } catch { /* a read-only folder: sessions still run */ }
    const set = this.d.settings();
    const sp = set.superpowers && !set.personalSetup ? installedPlugin('superpowers') : undefined;
    return [...new Set([pluginDir(this.root), ...[...extra, sp].filter((p): p is string => !!p)])];
  }

  constructor(readonly store: Store, readonly d: RunnerDeps) {
    this.plugins();
    this.line = this.makeLine();
    // Finished or archived work has no running session, however it got there (Done, archive, sync, merge).
    this.unsub = store.onChange(() => {
      for (const [id] of this.sessions) {
        const t = this.store.task(id);
        if (!t || t.status === 'done' || t.archived) this.stop(id);
      }
      this.sweepSoon();
      // A feature whose last open task was archived or deleted ends now.
      for (const k of this.endPending) void this.maybeEndFeature(k || undefined);
      // A slot may have opened (merged, done, archived, deleted, discarded), however it happened: Run all continues.
      // Before, the queue only moved when the merged task's Claude process exited, so a task whose process had
      // already closed (idle during a long review) left the queue stuck.
      this.pumpSoon();
    });
    setTimeout(() => this.renewLease(), 1500).unref?.();
    // Docker stacks left by task folders that are gone (merged or discarded before this cleanup existed, or while closed).
    setTimeout(() => void sweepStacks(this.root, this.store.data.tasks.filter(t => t.worktree && t.status !== 'done').map(t => t.worktree!))
      .then(n => n.length && this.d.notify('info', `Stopped ${n.length} Docker stack(s) left by finished tasks.`, undefined, true)), 5000).unref?.();
    // The code map (Graphify, when installed): built or refreshed in the background, so the first task already has it.
    if (this.d.settings().codeMap !== false) setTimeout(() => void CodeMap.refresh(this.root), 8000).unref?.();
    this.leaseTimer = setInterval(() => { this.renewLease(); if (this.store.data.sprints.some(s => s.blocked) || this.store.data.tasks.some(t => /^Budget reached/.test(t.error ?? ''))) this.sweepSoon(); }, LEASE_MS / 4);
    this.leaseTimer.unref?.();
  }

  /* ---------- one window per project ---------- */

  // Two windows on one project each ran checks, reviews and merges on the same task, and neither saw the other's
  // running checks: one merged and removed the folder the other was still testing. So only the window holding this
  // lease runs tasks and the automation. It passes on when that window closes, or stops renewing after a crash.
  get leaseFile() { return path.join(this.root, '.justcode', 'runner.lock'); }

  holdsLease() {
    if (this.disposed) return false;
    const file = this.leaseFile;
    const mine = String(process.pid);
    try {
      const owner = fs.readFileSync(file, 'utf8').trim();
      if (owner === mine) { const now = new Date(); fs.utimesSync(file, now, now); return true; }
      let alive = Date.now() - fs.statSync(file).mtimeMs < LEASE_MS;
      if (alive) try { process.kill(Number(owner), 0); } catch (e: any) { alive = e.code === 'EPERM'; }
      if (alive) return false;
      fs.rmSync(file, { force: true });
    } catch { /* no lease yet */ }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, mine, { flag: 'wx' });
      return true;
    } catch { return false; } // another window took it first
  }

  renewLease() {
    const was = this.leading;
    this.leading = this.holdsLease();
    if (this.leading && !was) void this.startup();
  }

  requireLease() {
    if (!this.holdsLease()) throw new Error('Another window is running JustCode for this project. Use that window, or close it and try again.');
    if (!this.leading) this.renewLease();
  }

  get root() { return this.store.root; }
  onChange(fn: () => void) { this.ev.on('change', fn); }
  changed() { this.ev.emit('change'); }

  // One repo-changing git operation at a time per project (parallel runs would race on worktrees and refs).
  serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => undefined);
    return next;
  }

  live(id: string): Live {
    const s = this.sessions.get(id), r = this.reviews.get(id);
    return {
      phase: this.phase.get(id),
      run: this.starting.has(id) ? 'starting' : s?.open ? s.state : undefined,
      asks: s ? [...s.asks.values()] : [], agents: s ? [...s.agents.values()] : [],
      context: s?.context ?? 0, output: s?.output ?? 0, modeNote: s?.modeNote, modelUsed: s?.model,
      // The session's mode only while one runs: board state spreads this over the task, and `mode: undefined` would hide the task's own mode.
      ...(s?.mode ? { mode: s.mode } : {}),
      reviewing: r?.started, busy: this.busy.has(id), queued: this.store.queue.includes(id),
    };
  }
  steps(id: string) {
    const s = this.sessions.get(id), from = this.lineFrom.get(id);
    return from !== undefined && s ? since(s, from) : s?.steps;
  }
  // A folder task's or chat's own steps in the project session, kept when each of its turns ends.
  taskSteps(id: string): Step[] {
    try { return JSON.parse(fs.readFileSync(path.join(A.taskDir(this.root, id), 'steps.json'), 'utf8')); } catch { return []; }
  }
  keepSteps(id: string, steps: Step[]) {
    if (!steps.length) return;
    try {
      fs.mkdirSync(A.taskDir(this.root, id), { recursive: true });
      fs.writeFileSync(path.join(A.taskDir(this.root, id), 'steps.json'), JSON.stringify([...this.taskSteps(id), ...steps].slice(-800)));
    } catch { /* the log is a convenience */ }
  }
  isOpen(id: string) { return !!this.sessions.get(id)?.open; }
  counts() {
    let running = 0, waiting = 0;
    for (const s of this.sessions.values()) if (s.open) s.state === 'waiting' ? waiting++ : s.state === 'running' && running++;
    return { running, waiting };
  }

  /* ---------- startup ---------- */

  async startup() {
    // A review that was running when the window closed never finished.
    for (const t of this.store.data.tasks) if (t.review?.state === 'running' && !this.reviews.has(t.id)) this.store.updateTask(t.id, { review: undefined });
    for (const t of [...this.store.data.tasks]) await this.settleMerged(t);
    // Task copies whose task no longer exists.
    // A folder is named after its task, and one being created right now has no `worktree` saved yet: every existing
    // task's folder is kept, not only those already recorded.
    const keep = new Set([...this.store.data.tasks.flatMap(t => [t.id, ...(t.worktree ? [path.basename(t.worktree)] : [])]), BASELINE]);
    if (await g.isRepo(this.root)) {
      const { removed, kept } = await this.serial(() => g.pruneOrphans(this.root, keep)).catch(() => ({ removed: [], kept: [] as string[] }));
      if (removed.length) this.d.notify('info', `Cleaned up ${removed.length} leftover task folder(s) in .justcode/worktrees.`);
      if (kept.length) this.d.notify('warn', `.justcode/worktrees has ${kept.length} folder(s) with uncommitted work that belong to no task: ${kept.join(', ')}. Check them, then delete them.`, undefined, true);
    }
    // Tasks that were mid-turn when the window closed continue where they stopped.
    for (const t of this.store.data.tasks) {
      if (!t.live || t.archived || t.status === 'done' || t.remote) continue;
      this.d.notify('info', `Continuing "${t.title}" where it stopped.`, t.id);
      void this.say(t.id, 'The editor restarted while you were working. Continue the task exactly where you stopped.').catch(e => this.fail(t.id, e));
    }
    this.pump();
    this.sweepSoon(500);
  }

  /* ---------- runs ---------- */

  // Merged earlier, then sent back to work by a late check result (a second window, an older version). Its work is
  // already on base, so Resume must not build a new folder for it: the card goes to Done. true = it was that case.
  async settleMerged(t: Task) {
    if (t.status === 'done' || !t.doneAt || t.worktree || !t.branch || !t.base || this.sessions.get(t.id)?.open) return false;
    const branch = `refs/heads/${t.branch}`;
    const gone = !await g.git(this.root, ['rev-parse', '--verify', '--quiet', branch]).then(() => true, () => false);
    if (!gone && !await g.git(this.root, ['merge-base', '--is-ancestor', branch, t.base]).then(() => true, () => false)) return false;
    if (!gone) await this.serial(() => g.deleteBranch(this.root, t.branch!)).catch(() => undefined);
    this.store.updateTask(t.id, { status: 'done', error: undefined, live: undefined, checks: undefined });
    return true;
  }

  async run(id: string, prompt?: string) {
    const t = this.store.task(id);
    if (t && prompt && this.onLine(t) && this.line.has(this.lineOwner(t)) && !this.sessions.get(id)?.open) {
      this.line.send(this.lineOwner(t), t.chat ? chatMessage(prompt) : `[TASK ${id}]\n${prompt}`);
      return;
    }
    if (!t || this.sessions.get(id)?.open || this.starting.has(id) || t.remote || this.line.has(this.lineOwner(t))) return;
    this.requireLease();
    if (t.noWait) this.store.updateTask(id, { noWait: undefined });
    if (t.userStopped && !prompt?.startsWith('You stopped before finishing')) this.store.updateTask(id, { userStopped: undefined });
    // Direct by default: a task from before (no where, never started) runs in the project folder, sprint or not.
    if (!t.where && !t.worktree && !t.branch && !t.init) Object.assign(t, this.store.updateTask(id, { where: 'direct' }));
    const block = this.policyBlock(t);
    if (block) {
      this.store.updateTask(id, { error: block });
      this.audit('policy.deny', id, block, 'policy');
      throw new Error(block);
    }
    if (await this.settleMerged(t)) return;
    if (this.d.limits.held()) throw new Error('Your Claude usage limit is reached. The task starts by itself after the reset.');
    const bin = this.d.bin();
    if (!bin) throw new Error('Claude Code is not installed or not found. Open JustCode: Check Setup.');
    // One direct task at a time, decided before any await: the first claim wins, a second one is refused.
    if (t.where === 'direct' && !t.init && !t.chat) {   // a chat is like Claude in a terminal: it never blocks or waits on tasks
      if (this.store.data.tasks.some(o => o.id !== id && o.where === 'direct' && !o.init && !o.chat && !o.archived && o.status !== 'done' && (this.starting.has(o.id) || this.sessions.get(o.id)?.open)))
        throw new Error('Another task is already working in the project folder. Wait for it to finish, or run this one on its own branch.');
      if (this.busy.size) throw new Error('A merge is running. Start this task in the project folder when it finishes.');
    }
    // A branch task started while a direct task holds uncommitted files: say so once on its card.
    const od = t.where !== 'direct' && !t.warning ? this.openDirect(id) : undefined;
    if (od?.directFiles?.length) this.store.updateTask(id, { warning: `"${od.title}" has uncommitted files in the project folder; merging waits until you Finish or Discard it.` });
    this.starting.add(id); // claimed before the awaits, so Run all never double-starts a task
    this.changed();
    try {
      if (this.d.saveSources) {
        this.setPhase(id, 'Saving claude.ai sources locally…');
        const text = [t.title, t.description, prompt].filter(Boolean).join('\n');
        try { await this.d.saveSources(text); } finally { this.setPhase(id); }
        this.useLinkedSources(t.sprintId, text);
      }
      if (t.where === 'direct') {
        const patch: Partial<Task> = {};
        if (!t.startHead) {
          patch.startHead = await g.git(this.root, ['rev-parse', 'HEAD']).catch(() => '');
          const before = await g.dirtyFiles(this.root).catch(() => [] as string[]);
          fs.mkdirSync(A.taskDir(this.root, id), { recursive: true });
          fs.writeFileSync(path.join(A.taskDir(this.root, id), 'dirty-before.txt'), before.join('\n'));
        }
        if (Object.keys(patch).length) this.store.updateTask(id, patch);
        if (this.onLine(t)) return await this.sendOnLine(this.store.task(id)!, prompt);
        return await this.start(t, bin, this.root, patch, prompt);
      }
      const prep = await this.prepare(t);
      if (!prep) return; // the user cancelled
      if (prep.fresh) await this.setupFolder(id, prep.worktree);
      const note = prep.refreshed && t.sessionId && !prompt
        ? `JustCode brought the latest ${prep.base} into this task's folder. Re-check the files you rely on and continue the task.` : prompt;
      await this.start(t, bin, prep.worktree, { base: prep.base, branch: prep.branch, worktree: prep.worktree }, note);
    } catch (e) {
      // The card shows it; one notification, however the run was started.
      this.fail(id, e);
      const error = this.store.task(id)?.error;
      if (error) this.d.notify('error', `"${t.title}" stopped: ${error}`, id, true);
    } finally {
      this.starting.delete(id);
      this.changed();
    }
  }

  // The task's own copy of the project. Asks before creating a git repo or committing the user's uncommitted files.
  prepare(t: Task) {
    return this.serial(async () => {
      if (!await g.isRepo(this.root)) {
        const c = await this.d.choose(`${path.basename(this.root)} is not a git repository yet. JustCode gives every task its own branch, so it needs one. ` +
          'Create a local repository (no remote) and commit the current files? Secrets like .env, keys and node_modules are left out.', 'Create repository');
        if (!c) return;
        await g.ensureRepo(this.root);
      } else if (!await g.hasCommits(this.root)) await g.ensureRepo(this.root);
      // A sprint task starts from the sprint's branch; the sprint's first task cuts it from the branch you are on.
      const current = await g.currentBranch(this.root);
      let sprint = t.sprintId && !t.worktree ? this.store.sprint(t.sprintId) : undefined;
      if (sprint?.closed) sprint = undefined;
      if (sprint?.branch && !await g.branchExists(this.root, sprint.branch)) {
        this.store.updateSprint(sprint.id, { branch: undefined, target: undefined }); // deleted by hand: start it again
        sprint = this.store.sprint(sprint.id);
      }
      const from = sprint ? sprint.branch ?? current : t.base ?? current;
      if (from === 'HEAD') throw new Error('Your project folder is on a detached HEAD. Check out a branch first (git switch main).');
      if (!t.worktree && current === from) {
        const dirty = await g.dirtyFiles(this.root);
        if (dirty.length) {
          const c = await this.d.choose(`${dirty.length} file(s) in ${path.basename(this.root)} are not committed (${dirty.slice(0, 4).join(', ')}${dirty.length > 4 ? ', …' : ''}). ` +
            `The task works on a copy of what is committed on ${from}. Commit them first so the task sees them?`, 'Commit and run', 'Run without them');
          if (!c) return;
          if (c === 'Commit and run') {
            const snap = await g.snapshot(this.root);
            if (snap.skipped.length) this.d.notify('warn', `Left out of git (over 10 MB): ${snap.skipped.join(', ')}`);
          }
        }
      }
      let base = from;
      if (sprint && !sprint.branch) {
        base = g.sprintBranch(sprint.name, sprint.id);
        if (!await g.branchExists(this.root, base)) await g.git(this.root, ['branch', base, from]);
        this.store.updateSprint(sprint.id, { branch: base, target: from });
        this.d.notify('info', `${sprint.name} works on its own branch ${base}. Its tasks merge there; when the last one merges, ${base} merges into ${from}.`);
      }
      const branch = t.branch ?? g.taskBranch(t.title, t.id);
      const worktree = t.worktree ?? g.worktreeDir(this.root, t.id);
      const copy = this.d.settings().worktreeCopy;
      await g.exclude(this.root, false, copy);
      const fresh = !fs.existsSync(path.join(worktree, '.git'));
      await g.addWorktree(this.root, worktree, branch, base);
      g.copyEnvFiles(this.root, worktree, copy);
      const refreshed = await g.catchUp(worktree, base).catch(() => false);
      return { base, branch, worktree, refreshed, fresh };
    });
  }



  secretsAsked = new Set<string>();





  async start(t: Task, bin: string, cwd: string, patch: Partial<Task>, prompt?: string) {
    const id = t.id;
    const sessionId = t.sessionId ?? randomUUID();
    const resume = !!t.sessionId && sessionExists(cwd, sessionId);
    // A fresh session gets the task itself (plus anything the board adds); a resumed one only the new message.
    if (!fs.existsSync(cwd)) throw new Error(`This task's folder is gone (${cwd}). Use Discard to start it over.`);
    // The code map of the folder this session works in (its task folder on its branch, or the project folder), built
    // before anything else so the task is never marked working without a session behind it.
    const map = await CodeMap.forSession(cwd, this.root, this.d.settings().codeMap !== false);
    // A task folder made before its dependencies were set up (or a resumed one): set up now; quick when already done.
    if (cwd !== this.root && !t.chat) await this.setupFolder(id, cwd, true);
    const sources = A.sprintSources(A.loadSources(this.root), t.sprintId ? this.store.data.sprints.find(x => x.id === t.sprintId) : undefined);
    // An artifact task that names a page an earlier task published updates that page (same link) instead of a new one.
    const reuse = !resume && t.output === 'artifact' && !t.artifactUrl ? this.publishedNamedIn(t) : undefined;
    if (reuse) { patch = { ...patch, artifactUrl: reuse.url }; R.link(this.root, reuse.url, t.id, t.sprintId); }
    const title = (x: string) => this.store.task(x)?.title;
    const first = t.chat ? (prompt ?? 'Hi') : resume ? (prompt ?? 'Continue the task.') : [taskPrompt(t, A.writeBrief(this.root, t, sources, title, this.d.cli)), t.init === 'design' ? designFromCodeBody() : t.init === 'fixdesign' ? this.fixDesignPrompt(t) : t.init ? setupSkillBody() : '',
      t.output === 'artifact' ? artifactBrief(A.artifactFile(this.root, id), !!installedPlugin('frontend-design', undefined, 'skills'), reuse && { ...reuse, file: this.previousPage(reuse) }) : '', prompt].filter(Boolean).join('\n\n');
    if (!resume) this.linkArtifacts(t, sources);
    const task = this.store.updateTask(id, { ...patch, sessionId, status: t.status === 'todo' ? 'doing' : t.status, error: undefined, live: true, startedAt: t.startedAt ?? Date.now() })!;
    const set = this.d.settings();
    const carry = carryOver(this.root, cwd);
    const personal = set.personalSetup ? [] : userAllowRules();
    const web = webOptions(A.isUiTask(task), A.shotsDir(this.root, id), this.d.cli ? designCommands(this.d.cli) : []);
    const terse = set.terseReplies !== false ? Terse.rules() : undefined;
    // The code map, used by JustCode rather than left to Claude (which rarely calls it): a task whose plan names its
    // files gets no map at all (its rule would only cost tokens on every step); any other task gets the map's best
    // guess of where to look in its first message, plus the map commands.
    const planned = /^Files:/m.test(t.description ?? '');
    const useMap = map.rule && (t.chat || !planned) ? map : { allowed: [] as string[], rule: undefined };
    const look = useMap.rule && !t.chat && !resume ? await CodeMap.lookFirst(cwd, [t.title, /^Goal:\s*(.*)$/m.exec(t.description ?? '')?.[1] ?? (t.description ?? '').split('\n')[0]].join(' ')) : undefined;
    const envNote = t.chat ? undefined : C.setupNote(this.root, cwd);
    const notes = [envNote, look && `## Where to look first (code map)\n${look}\nThe map's best guess from the task's words: check these before searching wider.`].filter(Boolean).join('\n\n');
    const s = new Session({
      ...(task.chat ? { append: CHAT_APPEND, showFirst: true } : {}),
      // Working together: the code map finds code with fewer reads, terse replies spend fewer output tokens.
      ...((extra => extra.length ? { append: [task.chat ? CHAT_APPEND : TASK_APPEND, ...extra].join('\n\n') } : {})([useMap.rule, terse].filter((x): x is string => !!x))),
      // The reply style with every message Claude gets, since system-prompt rules fade over a long task.
      ...(terse ? { remind: Terse.REMIND } : {}),
      bin, cwd, sessionId, resume, mode: this.modeFor(task), model: set.taskModel || undefined, effort: set.taskEffort || undefined, subagents: set.subagents, agent: task.agent,
      agents: carry.agents, settingsFile: carry.settingsFile, personal: set.personalSetup, chrome: set.chrome,
      plugins: this.plugins(task.output === 'artifact' && !set.personalSetup ? [installedPlugin('frontend-design', undefined, 'skills')] : []),
      // The task's artifacts folder (brief, handoff), its screenshots and any sources outside the project.
      addDirs: [...new Set([...carry.addDirs, A.taskDir(this.root, id), ...(task.images?.length ? [path.dirname(task.images[0])] : []), ...A.outsideDirs(this.root, sources)])],
      mcpServers: web.mcpServers,
      allowed: [...new Set([...web.allowed, ...useMap.allowed, ...set.allowedTools, ...personal, ...this.store.rules, ...(task.allow ?? []), `Edit(${A.handoffFile(this.root, id)})`, `Write(${A.handoffFile(this.root, id)})`])],
      rules: () => [...set.allowedTools, ...this.store.rules, ...(this.store.task(id)?.allow ?? [])],
      env: this.folderEnv(id, cwd), idleMs: Math.max(1, set.idleMinutes) * 60_000, label: task.title,
      audit: (event, detail, actor) => this.audit(event, id, detail, actor),
      guard: this.guard(id, cwd),
    });
    this.sessions.set(id, s);
    s.on('change', () => this.changed());
    s.on('ask', a => { if (a.kind === 'plan' && a.plan) try { A.writePlan(this.root, id, a.plan); } catch { /* the card still shows it */ } });
    s.on('ask', a => this.d.notify('warn', `"${task.title}" needs you: ${a.kind === 'question' ? 'Claude has a question' : `${a.tool} ${a.detail}`.slice(0, 120)}`, id, true));
    s.onRules(rules => { this.store.addRules(rules); this.d.notify('info', `Approved for every task in ${path.basename(this.root)}: ${rules.join(', ')}`); });
    s.on('rate', info => this.d.limits.update(info));
    s.on('running', () => {
      const cur = this.store.task(id);
      if (cur?.status === 'review' && cur.where !== 'direct' && !cur.init) this.store.updateTask(id, { status: 'doing', live: true, noProjectChanges: undefined });
      else if (cur && !cur.live) this.store.updateTask(id, { live: true, noProjectChanges: undefined });
    });
    s.on('turn', turn => void this.turnEnded(id, turn).catch(e => this.d.notify('error', e.message, id)));
    s.on('exit', error => {
      if (this.sessions.get(id) === s) this.sessions.delete(id);
      if (error && this.store.task(id)) this.fail(id, new Error(error));
      this.changed();
      this.pump();
    });
    try { await s.start(notes && !task.chat ? `${first}\n\n${notes}` : first); } catch (e) { this.sessions.delete(id); s.kill(); throw e; }
  }

  // The project session's options: nothing in them depends on a task, chat or plan, so every message to the session
  // reuses the cached prompt. What a message is (task brief, files, screenshots) goes in the message itself.
  async projectOptions(sessionId: string, resume: boolean): Promise<SessionOptions> {
    const set = this.d.settings();
    const map = await CodeMap.forSession(this.root, this.root, set.codeMap !== false);
    const terse = set.terseReplies !== false ? Terse.rules() : undefined;
    const web = webOptions(A.isUiProject(this.root), path.join(this.root, '.justcode', 'shots'), this.d.cli ? designCommands(this.d.cli) : []);
    const personal = set.personalSetup ? [] : userAllowRules();
    const jc = path.join(this.root, '.justcode');
    return {
      bin: this.d.bin() ?? 'claude', cwd: this.root, sessionId, resume, mode: this.modeFor({ mode: this.defaultMode } as Task),
      model: set.taskModel || undefined, effort: set.taskEffort || undefined, subagents: set.subagents, personal: set.personalSetup, chrome: set.chrome,
      append: [PROJECT_APPEND, map.rule, terse].filter((x): x is string => !!x).join('\n\n'),
      ...(terse ? { remind: Terse.REMIND } : {}),
      plugins: this.plugins(), addDirs: [jc], mcpServers: web.mcpServers,
      allowed: [...new Set([...web.allowed, ...map.allowed, ...set.allowedTools, ...personal, ...this.store.rules, `Edit(${jc}/**)`, `Write(${jc}/**)`])],
      rules: () => [...set.allowedTools, ...this.store.rules],
      env: this.d.env(), idleMs: Math.max(1, set.idleMinutes) * 60_000, label: path.basename(this.root),
      audit: (event, detail, actor) => this.audit(event, undefined, detail, actor),
      guard: this.lineGuard(),
    };
  }

  // Folder tasks and chats run in the project session; branch tasks and setup runs keep their own.
  onLine(t: Task) { return !!t.chat || (t.where === 'direct' && !t.init); }
  lineOwner(t: Task): Owner { return t.chat ? { kind: 'chat', id: t.id } : { kind: 'task', id: t.id }; }

  makeLine() {
    const line = new ProjectLine({
      make: async (id, resume) => new Session(await this.projectOptions(id, resume)),
      exists: id => sessionExists(this.root, id),
      seed: () => `# Project state (read this first; it is .justcode/state.md)\n${ensureState(this.root, this.store.data).replace(/^# Project state\n/, '')}`,
      saved: () => this.store.data.project, save: p => this.store.setProject(p),
      rolloverTokens: () => this.d.settings().rolloverTokens ?? 80_000,
      ttlMs: () => (this.d.settings().cacheMinutes ?? 60) * 60_000, now: () => Date.now(),
    });
    line.on('change', () => { if (!this.disposed) this.changed(); });   // closing must not wake the board (it would make a new runner)
    line.on('session', s => {
      const ss = s as unknown as Session;
      ss.on('rate', info => this.d.limits.update(info));
      ss.onRules(rules => { this.store.addRules(rules); this.d.notify('info', `Approved for every task in ${path.basename(this.root)}: ${rules.join(', ')}`); });
      ss.on('ask', a => { if (a.kind === 'plan' && a.plan && line.owner?.kind === 'task') try { A.writePlan(this.root, line.owner.id, a.plan); } catch { /* the card still shows it */ } });
    });
    line.on('deliver', (o, s) => {
      if (o.kind === 'task' && o.id === 'feature-end') return;
      if (o.kind === 'plan') {
        const ps = s as unknown as Session;
        this.planFrom = ps.stepTotal; this.plannerTurnAt = Date.now();
        if (ps.mode !== 'default') void ps.setMode('default').catch(() => undefined);   // the guard keeps it read-only too
        return;
      }
      const ss = s as unknown as Session, t = this.store.task(o.id);
      this.sessions.set(o.id, ss);
      this.lineFrom.set(o.id, ss.stepTotal);
      this.setPhase(o.id);
      for (const w of line.queued) if (w.kind !== 'plan') this.setPhase(w.id, `Queued after "${t?.title ?? 'the current message'}"`);
      // Each message runs in its own card's mode (a chat after a bypass task does not inherit bypass).
      if (t) { const m = this.modeFor(t); if (ss.mode !== m) void ss.setMode(m).catch(() => undefined); }
    });
    line.on('ask', (o, a) => {
      // The feature end runs unattended: nobody can answer it, so anything it asks is declined and it carries on.
      if (o.kind === 'task' && o.id === 'feature-end') {
        setImmediate(() => line.answer({ id: a.id, choice: 'deny', message: 'The feature end runs unattended: nobody can approve this. Do without it, and say in your reply what still needs the user.' }));
        return;
      }
      // Planning is read-only: anything it asks to run that is not a question is declined (the guard says why).
      if (o.kind === 'plan') {
        if (a.kind !== 'question') setImmediate(() => line.answer({ id: a.id, choice: 'deny', message: 'Read-only planning: use Read, Grep, Glob or read-only commands (ls, cat, grep, git log), and reply with the proposed task list.' }));
        return;
      }
      const t = this.store.task(o.id);
      if (t) this.d.notify('warn', `"${t.title}" needs you: ${a.kind === 'question' ? 'Claude has a question' : `${a.tool} ${a.detail}`.slice(0, 120)}`, o.id, true);
    });
    line.on('turn', (o, turn) => {
      const total = turn.costUsd ?? 0, sid = turn.sessionId ?? this.store.data.project?.sessionId;
      const p = this.store.data.project, prev = p && p.sessionId === sid ? p.seen ?? 0 : 0;
      const delta = total >= prev ? total - prev : total;
      if (p && p.sessionId === sid) this.store.setProject({ ...p, seen: total });
      if (o.kind === 'plan') { const ps = this.line.session as unknown as Session | undefined; if (ps) this.planSteps = [...this.planSteps, ...since(ps, this.planFrom)]; }
      if (o.kind === 'plan' && !this.plannerOn) return;   // stopped meanwhile: its late reply is not shown
      if (o.kind === 'plan') return void this.onPlannerTurn({ ...turn, costUsd: (this.store.data.plannerCostSeen?.[sid ?? ''] ?? 0) + delta });
      if (o.id === 'feature-end') {
        this.store.addPlannerCost((this.store.data.plannerCostSeen?.[sid ?? ''] ?? 0) + delta, sid);
        return void this.endWaits.shift()?.(turn);
      }
      const s = this.sessions.get(o.id), edited = s?.takeEdited() ?? [];
      const from = this.lineFrom.get(o.id);
      if (s && from !== undefined) this.keepSteps(o.id, since(s, from));
      this.sessions.delete(o.id); this.lineFrom.delete(o.id);
      const t = this.store.task(o.id);
      if (!t) return this.pump();
      if (sid && t.sessionId !== sid) this.store.updateTask(o.id, { sessionId: sid });
      // The session's total covers every message it answered: this task is charged only what this turn added.
      const own = { ...turn, sessionId: sid, costUsd: (t.costSeen?.[sid ?? ''] ?? 0) + delta };
      void this.turnEnded(o.id, own, edited).catch(e => this.d.notify('error', e.message, o.id));
    });
    line.on('exit', (o, error) => {
      if (this.disposed) return;   // the window is closing: live tasks keep `live` and continue in the next one
      if (o?.kind === 'task' && o.id === 'feature-end') this.endWaits.shift()?.({ ok: false, text: '', error });
      if (o && o.kind !== 'plan') {
        this.sessions.delete(o.id); this.lineFrom.delete(o.id); this.setPhase(o.id);
        if (!error && this.store.task(o.id)?.live) this.store.updateTask(o.id, { live: undefined });
        // A folder task whose process ended mid-task (no error from you) goes on by itself.
        if (o.kind === 'task' && this.store.task(o.id)?.live && !/closed/.test(error ?? '') && this.autoContinue(o.id)) return this.changed();
        if (error && this.store.task(o.id)) this.fail(o.id, new Error(error));
      }
      this.changed();
      this.pump();
    });
    return line;
  }

  // A folder task that stopped on its own (an error, its process ended) goes on by itself, at most twice; then it
  // waits for you. Never after you pressed Stop, and never for a usage limit (that waits for the reset).
  autoContinue(id: string, cost?: number) {
    const t = this.store.task(id);
    if (!t || t.chat || t.init || !this.onLine(t) || t.userStopped || t.limited || this.d.limits.held()) return false;
    const n = t.autoContinues ?? 0;
    if (n >= 2) {
      this.store.updateTask(id, { error: 'Stopped by itself twice after continuing: needs you. Read its activity, then Resume.', live: undefined, ...(cost !== undefined ? { costUsd: cost } : {}) });
      this.d.notify('warn', `"${t.title}" stopped by itself again: it needs you.`, id, true);
      return true;
    }
    this.store.updateTask(id, { autoContinues: n + 1, error: undefined, ...(cost !== undefined ? { costUsd: cost } : {}) });
    setTimeout(() => void this.say(id, 'You stopped before finishing. Continue the task exactly where you stopped.').catch(e => this.fail(id, e)), 500).unref?.();
    return true;
  }

  // Run all's folder task commits on the current branch when its turn ends (the policy's approval rules still apply).
  async autoFinish(id: string) {
    try { await this.merge(id, true, 'justcode'); }
    catch (e: any) { this.store.updateTask(id, { warning: `Could not finish by itself: ${e.message}` }); this.d.notify('warn', `"${this.store.task(id)?.title}": ${e.message}`, id, true); }
    finally {
      const t = this.store.task(id);
      if (t?.status === 'done') {
        this.store.updateTask(id, { fromQueue: undefined });
        const k = t.sprintId ?? '';
        if (!this.endPending.has(k)) this.endSince.set(k, t.startedAt ?? Date.now());
        this.endPending.add(k);
      }
      this.pump();
      if (t?.status === 'done') void this.maybeEndFeature(t.sprintId);
    }
  }

  // A folder task or chat goes to the project session: its full brief the first time this session sees it (or when
  // the session starts fresh from the cheat sheet), only the new message after that.
  async sendOnLine(t: Task, prompt?: string) {
    const id = t.id, owner = this.lineOwner(t);
    const task = this.store.updateTask(id, { status: t.status === 'todo' ? 'doing' : t.status, error: undefined, live: true, startedAt: t.startedAt ?? Date.now() })!;
    let first = '';
    if (!t.chat) {
      const title = (x: string) => this.store.task(x)?.title;
      const sources = A.sprintSources(A.loadSources(this.root), t.sprintId ? this.store.data.sprints.find(x => x.id === t.sprintId) : undefined);
      const brief = A.writeBrief(this.root, task, sources, title, this.d.cli);
      const envNote = C.setupNote(this.root, this.root);
      first = taskMessage(task, brief, [envNote, prompt].filter(Boolean).join('\n\n') || undefined);
    }
    if (this.line.busy) {
      const cur = this.line.owner, curTitle = cur && cur.kind !== 'plan' ? this.store.task(cur.id)?.title : 'planning';
      this.setPhase(id, `Queued after "${curTitle ?? 'the current message'}"`);
    }
    this.line.send(owner, ({ fresh, sessionId }) => {
      if (t.chat) return chatMessage(prompt ?? 'Hi');
      const seen = !fresh && this.store.task(id)?.sessionId === sessionId;
      return seen ? `[TASK ${id}]\n${prompt ?? 'Continue the task.'}` : first;
    });
  }

  fail(id: string, e: unknown) {
    const msg = String((e as any)?.message ?? e).slice(0, 600);
    if (!this.store.task(id)) return;
    if (isLimitError(msg)) { this.d.limits.setReached('usage'); this.store.updateTask(id, { limited: true }); return; }
    this.store.updateTask(id, { error: msg, live: undefined });
  }

  // A message for the task's Claude: into the open session, or a resumed one started with it.
  async say(id: string, text: string) {
    const s = this.sessions.get(id);
    if (s?.open && s.send(text)) { this.store.updateTask(id, { live: true, error: undefined }); return; }
    await this.run(id, text);
  }

  // An automatic follow-up (review issues, failing checks, conflicts, a changed plan). A long session re-sends its
  // whole history on every step: past freshAfterTokens the follow-up starts a fresh session from the task's artifacts
  // (brief, handoff, diff, review) instead, with the same knowledge in a fraction of the context. Your own messages
  // always keep the session.
  async followUp(id: string, text: string) {
    const t = this.store.task(id);
    if (!t) return;
    const set = this.d.settings(), s = this.sessions.get(id);
    const big = set.freshAfterTokens > 0 && !!t.sessionId && (s?.open ? s.context > set.freshAfterTokens
      : sessionSize(t.worktree ?? this.root, t.sessionId) > set.freshAfterTokens * 6);
    if (!big) return this.say(id, text);
    this.stop(id);
    this.store.updateTask(id, { sessionId: undefined, pastSessions: [...(t.pastSessions ?? []), t.sessionId!], status: 'doing' });
    const diff = t.where === 'direct' ? `git diff ${t.startHead} -- ${(t.directFiles ?? []).join(' ')}` : `git diff ${t.base}...HEAD`;
    await this.run(id, `This task was already built on this branch (see ${diff}) and ${A.handoffFile(this.root, id)} describes it.` +
      `${t.review ? ` The review is in ${A.reviewFile(this.root, id)}.` : ''}\n\n${text}`);
  }

  answer(id: string, a: Answer) { return this.sessions.get(id)?.answer(a) ?? false; }
  async setMode(id: string, mode: string) {
    if (loadPolicy(this.root).policy.forbidModes.includes(mode)) {
      const why = `The project policy forbids the "${mode}" permission mode (.justcode/policy.json, forbidModes).`;
      this.audit('policy.deny', id, why, 'policy');
      throw new Error(why);
    }
    this.store.updateTask(id, { mode: mode as Task['mode'] });
    await this.sessions.get(id)?.setMode(mode);
  }
  async interrupt(id: string) { await this.sessions.get(id)?.interrupt(); }

  // Ends the session (and Run all's claim on the task). Work stays in the task's folder; Resume continues it.
  stop(id: string) {
    this.store.setQueue(this.store.queue.filter(q => q !== id));
    if (this.store.task(id)) this.store.updateTask(id, { userStopped: true });
    const s = this.sessions.get(id);
    this.sessions.delete(id);
    const t = this.store.task(id);
    if (t && this.onLine(t)) {
      // The project session stays: only this task's message is stopped (or taken out of the line).
      this.line.drop(this.lineOwner(t));
      if (s && s === (this.line.session as unknown)) void this.line.interrupt();
      this.lineFrom.delete(id);
    } else s?.kill();
    if (this.store.task(id)?.live) this.store.updateTask(id, { live: undefined });
    this.changed();
  }

  /* ---------- Remote Control hand-off ---------- */



  /* ---------- turn ends ---------- */

  async turnEnded(id: string, turn: TurnEnd, editedOnLine?: string[]) {
    const t = this.store.task(id);
    if (!t) return;
    const { delta, seen } = spent(t.costSeen, turn.sessionId ?? t.sessionId, turn.costUsd ?? 0);
    const cost = (t.costUsd ?? 0) + delta;
    if (delta || seen !== t.costSeen) this.store.updateTask(id, { costSeen: seen, costUsd: cost });
    if (turn.usage) this.store.updateTask(id, { usage: { ...t.usage, build: addUsage(t.usage?.build as Usage | undefined, { input_tokens: turn.usage.input, output_tokens: turn.usage.output, cache_read_input_tokens: turn.usage.cacheRead, cache_creation_input_tokens: turn.usage.cacheWrite }) } });
    if (turn.limit || (this.d.limits.held() && !turn.ok)) {
      this.d.limits.setReached('usage');
      this.store.updateTask(id, { limited: true, costUsd: cost });
      this.d.notify('warn', `Claude's usage limit stopped "${t.title}". It continues by itself after the reset.`, id);
      return;
    }
    if (!turn.ok) {
      if (this.autoContinue(id, cost)) return;
      this.store.updateTask(id, { error: turn.error ?? 'Claude stopped on an error', live: undefined, costUsd: cost });
      this.d.notify('error', `"${t.title}" stopped: ${String(turn.error).slice(0, 200)}`, id);
      return this.pump();
    }
    // A chat turn is just a reply: nothing is committed, checked, reviewed or announced.
    if (t.chat) {
      // What the chat changed in the project folder so far (its Changes tab), not counting what was dirty before it started.
      let before: string[] = [];
      try { before = fs.readFileSync(path.join(A.taskDir(this.root, id), 'dirty-before.txt'), 'utf8').split('\n').filter(Boolean); } catch { /* none */ }
      const now = await g.dirtyFiles(this.root).catch(() => [] as string[]);
      this.store.updateTask(id, { live: undefined, reply: turn.text.trim().slice(-4000) || undefined, costUsd: cost, directFiles: now.filter(f => !before.includes(f)) });
      return;
    }
    let committed = false;
    if (t.where === 'direct' && !t.init) {
      let before: string[] = [];
      try { before = fs.readFileSync(path.join(A.taskDir(this.root, id), 'dirty-before.txt'), 'utf8').split('\n').filter(Boolean); } catch { /* none */ }
      const now = await g.dirtyFiles(this.root).catch(() => [] as string[]);
      this.store.updateTask(id, { directFiles: now.filter(f => !before.includes(f)) });
    }
    // Claude resolved the conflicts this turn (no markers, nothing unmerged): finish the merge and carry on to checks,
    // review and merge, instead of leaving the card on "Conflicts" until someone clicks Mark resolved.
    let conflicted = !!t.conflicts?.length;
    if (conflicted && t.worktree && fs.existsSync(t.worktree)) {
      const unmerged = (await g.git(t.worktree, ['diff', '--name-only', '--diff-filter=U']).catch(() => 'x')).trim();
      if (!unmerged && !g.markersLeft(t.worktree, t.conflicts!).length) {
        try {
          if (await g.merging(t.worktree)) await g.finishResolve(t.worktree);
          this.store.updateTask(id, { conflicts: undefined, warning: undefined });
          this.audit('conflicts.resolved', id, t.conflicts!.join(', '), 'justcode');
          conflicted = false;
        } catch (e: any) { this.store.updateTask(id, { warning: `Conflicts look resolved, but finishing the merge failed: ${e.message}` }); }
      }
    }
    if (t.worktree && fs.existsSync(t.worktree) && !conflicted) {
      await this.strayCommitMessage(t);
      try { committed = await g.commitAll(t.worktree, A.commitMessage(this.root, t), this.secretScan()); } catch (e: any) {
        if (e instanceof SecretsFound) return this.secretsBlocked(id, e, cost);
        this.store.updateTask(id, { error: `Could not commit the task's changes: ${e.message}`, live: undefined, costUsd: cost });
        return this.d.notify('error', `"${t.title}": ${e.message}`, id);
      }
      // This turn's work is committed: the task folder's code map catches up (in the background) for the next turn and the review.
      if (committed && this.d.settings().codeMap !== false) void CodeMap.refresh(t.worktree);
    }
    if (t.sessionId && !this.onLine(t)) try { A.archiveTranscript(this.root, id, transcript(t.worktree ?? this.root, t.sessionId), t.sessionId); } catch { /* the archive is a convenience */ }
    // Files Claude edited outside the project folder and the task's folder (a sibling repo): git here never sees them.
    if (!t.init) {
      const edited = editedOnLine ?? this.sessions.get(id)?.takeEdited() ?? [];
      const outside = await Out.outsideEdits(edited, [this.root, ...(t.worktree ? [t.worktree] : [])], t.outside).catch(() => t.outside ?? []);
      if (outside.length || t.outside?.length) this.store.updateTask(id, { outside: outside.length ? outside : undefined });
    }
    const reply = turn.text.trim().slice(-4000) || undefined;
    // A test or audit task that found problems: the card asks whether to add fix tasks for them.
    const found = !t.chat && !t.init ? parseFound(turn.text) : undefined;
    if (found) this.store.updateTask(id, { found });
    if (t.appFix) void App.start(this.root, 'after Claude\'s fix').catch(() => undefined);   // ▶ App shows whether the fix worked
    if (t.init) this.store.updateTask(id, { status: 'done', live: undefined, reply, costUsd: cost });
    if (t.init === 'fixdesign') this.designSetupDone(id);   // the setup made the reference: the style check runs (no Claude)
    else this.store.updateTask(id, { status: t.status === 'done' ? 'done' : 'review', live: undefined, reply, costUsd: cost });
    if (!t.init && this.checkBudget(id)) return;
    const pricey = !t.init && !t.chat ? costWarning({ ...t, costUsd: cost }, this.store.data.tasks) : undefined;
    if (pricey && !t.warning) this.store.updateTask(id, { warning: pricey });
    this.emptyAt.delete(id);
    if (!committed && t.worktree && !(await this.hasWork(id))) this.emptyAt.add(id); // Claude only answered: nothing to review
    // No project file changed: nothing for a later task to build on, so Run all does not wait for this one.
    if (t.worktree && !t.init) this.store.updateTask(id, { noProjectChanges: this.emptyAt.has(id) || undefined });
    this.changed();
    this.pump();
    const cur = this.store.task(id);
    // An artifact task's page is published (again, after a change) once Claude has written it.
    if (cur?.output === 'artifact' && fs.existsSync(A.artifactFile(this.root, id))) { this.d.publish?.(id); return; }
    if (cur?.status !== 'review' || !(cur.branch || (cur.where === 'direct' && !cur.init)) || this.emptyAt.has(id) || cur.quick) return;
    // A folder task: no checks or review per task (the feature's end runs them once). Run all finishes it by itself;
    // one you started by hand waits for your Finish.
    if (cur.where === 'direct' && !cur.init) { if (cur.fromQueue) await this.autoFinish(id); return; }
    if (await this.check(id) === 'fail') return;
    if (this.d.settings().review.auto) await this.review(id);
  }

  // Claude sometimes writes the commit message to commit.md in the code instead of the task's folder, and it rode
  // along in the commit. A commit.md the base does not have is moved to where JustCode reads it.
  async strayCommitMessage(t: Task) {
    const stray = path.join(t.worktree!, 'commit.md');
    if (!t.base || !fs.existsSync(stray) || await g.git(t.worktree!, ['cat-file', '-e', `${t.base}:commit.md`]).then(() => true, () => false)) return;
    try {
      fs.mkdirSync(A.taskDir(this.root, t.id), { recursive: true });
      fs.renameSync(stray, A.commitFile(this.root, t.id));
    } catch { /* left as is */ }
  }

  /* ---------- task folder setup and checks (no tokens) ---------- */





  // Which of `cmds` pass on the base branch, cached per base commit. Runs in .justcode/worktrees/_base.
  baselineRuns = new Map<string, Promise<Map<string, boolean>>>();


  /* ---------- queue ---------- */








  pumpTimer?: NodeJS.Timeout;




  /* ---------- keeping cards moving ---------- */




  /* ---------- AI review ---------- */






  /* ---------- review / merge ---------- */











  // Closing the window: every Claude process this project started ends. Tasks that were mid-turn keep `live`, so the
  // next window continues them.
  /* ---------- planner / editor chat ---------- */

  // A read-only chat that plans new tasks or edits the To do list. You see its history and keep talking to it; it
  // maintains a proposed task list you apply when ready. One per project; lives only while open.
  plannerOn = false;          // a planning chat is open (it runs in the project session)
  planFrom = 0;               // where its steps start in the project session's log
  planSteps: Step[] = [];     // its steps when the session last answered it (it may be working on a task now)
  get planner(): Session | undefined { return this.plannerOn ? this.line.session as Session | undefined : undefined; }
  plannerSession?: string;
  plannerMap?: string;        // the folder whose code map the planner uses (see plannerMapDir)
  plannerOthers: string[] = [];         // started and done tasks of the sprint: checked, changed only if needed
  plannerTargets: string[] = [];        // the To do task ids this chat is editing (empty = planning fresh)
  plannerProposals?: RefineResult[];
  plannerNote?: string;  // last apply result, shown in the panel
  plannerTurnAt = 0;     // when Claude's current planning turn started (the panel's progress bar)
  plannerSprint?: string; // the sprint this chat edits, when started with ✦ Edit sprint
  plannerBranch?: string; // the project folder's branch when the chat started ("current" in the plan panel)


  plannerPhase?: string;









  defaultMode: Task['mode'] = 'auto';
  designStatus?: string;   // Fix to match measuring: what it is on now (shown on the board), undefined when idle
  // set by the extension from justCode.defaultMode


  dispose() {
    if (this.holdsLease()) fs.rmSync(this.leaseFile, { force: true });
    this.disposed = true;
    clearInterval(this.leaseTimer);
    this.unsub.dispose();
    clearTimeout(this.sweepTimer);
    clearTimeout(this.pumpTimer);
    try { this.line.close(); } catch { /* the rest still closes */ }
    for (const s of this.sessions.values()) s.kill();
    this.sessions.clear();
    for (const r of this.reviews.values()) r.ac.abort();
    this.reviews.clear();
    this.store.dispose();
    this.ev.removeAllListeners();
  }
}

import { queueMethods } from './queue';
import { checkMethods } from './checkflow';
import { reviewMethods } from './reviewflow';
import { mergeMethods } from './merge';
import { plannerMethods } from './planner';
import { sessionMethods } from './sessions';
import { guardMethods } from './guards';
import { featureEndMethods } from './featureend';
import { costWarning } from './guards';

// The Runner's methods live in one file per concern (queue, checks, review, merge, planner, guards).
type Methods = typeof queueMethods & typeof checkMethods & typeof reviewMethods & typeof mergeMethods & typeof plannerMethods & typeof sessionMethods & typeof guardMethods & typeof featureEndMethods;
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface Runner extends Methods {}
Object.assign(Runner.prototype, queueMethods, checkMethods, reviewMethods, mergeMethods, plannerMethods, sessionMethods, guardMethods, featureEndMethods);
