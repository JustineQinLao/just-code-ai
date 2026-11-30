import * as fs from 'fs';
import * as CodeMap from './codemap';
import * as os from 'os';
import * as path from 'path';
import { randomUUID, createHash } from 'crypto';
import { EventEmitter } from 'events';
import { Store, Task } from './store';
import * as g from './git';
import { setupSkillBody } from './skill';
import * as App from './app';
import { Session, Answer, Ask, AgentNode, TurnEnd, RunState } from './session';
import * as R from './registry';
import * as Audit from './audit';
import { SecretsFound, describeSecrets } from './secrets';
import { loadPolicy, violations, toolArg } from './policy';
import { trackIssues, openIssues, acceptedIssues, roundLimit } from './issues';
import { transcript } from './claude';
import { taskText, PlanWhere } from './claude';
import { carryOver, discoverAgents, reviewPrompt, runReview, sessionExists, sessionSize, taskPrompt, adb, userAllowRules, addUsage, Usage, PLANNER_APPEND, plannerFirst, planMessage, parseProposals, RefineResult, installedPlugin, webOptions } from './claude';
import * as A from './artifacts';
import { ensurePlugin, pluginDir } from './plugin';
import * as C from './checks';
import { Limits, isLimitError } from './limits';
import type { Runner } from './runner';
import { BASELINE, sha, TEST_CMD, UI_FILE, effectiveMode } from './runner';

// Runner methods: The planning chat: start it, read its proposals, apply them to the board.
// Attached to Runner.prototype in runner.ts; `this` is the project's Runner.
export const plannerMethods = {
  plannerLive(this: Runner) {
    const s = this.planner, mine = this.line.owner?.kind === 'plan';
    if (!this.plannerOn && !this.plannerProposals) return undefined;
    return { run: mine && s?.open ? s.state : this.line.has({ kind: 'plan' }) ? 'starting' : 'idle', steps: mine && s ? s.steps.slice(Math.max(0, this.planFrom)) : this.planSteps, proposals: this.plannerProposals, targets: this.plannerTargets, others: this.plannerOthers, context: s?.context ?? 0, model: s?.model, note: this.plannerNote, turnAt: this.plannerTurnAt, sprint: this.plannerSprint,
      branch: this.plannerBranch, where: this.planWhere(),
      asks: mine && s?.open ? [...s.asks.values()].filter(a => a.kind === 'question') : [] };
  },

  // Where the proposed tasks run, as the panel's picker starts: what Claude set from the request, else the Default
  // where setting (direct: the current branch; branch: one branch per task; auto: a sprint when Claude named one).
  planWhere(this: Runner): PlanWhere {
    const p = this.plannerProposals ?? [];
    const said = p.map(c => c.where).find(Boolean);
    if (said) return said;
    if (this.plannerSprint) return 'sprint';
    const w = this.d.settings().defaultWhere;
    return w === 'direct' ? 'current' : w === 'branch' ? 'task' : p.some(c => c.sprint) ? 'sprint' : 'current';
  },

  // A claude.ai link pasted in a sprint's task or plan prompt becomes one of that sprint's sources.
  useLinkedSources(this: Runner, sprintId: string | undefined, text: string) {
    const sp = sprintId ? this.store.data.sprints.find(x => x.id === sprintId) : undefined;
    if (!sp?.sources) return;
    const add = A.linkedSources(A.loadSources(this.root), text).map(s => s.id).filter(id => !sp.sources!.includes(id));
    if (add.length) this.store.updateSprint(sp.id, { sources: [...sp.sources, ...add] });
  },

  async startPlanner(this: Runner, instruction: string, targetIds: string[], sprint?: { name: string; goal?: string }, into?: string) {
    const bin = this.d.bin();
    if (!bin) throw new Error('Claude Code is not installed. Open JustCode: Check Setup.');
    if (this.d.limits.held()) throw new Error('Your Claude usage limit is reached. Try again after the reset.');
    if (this.line.owner?.kind === 'plan') await this.line.interrupt();
    this.line.drop({ kind: 'plan' });
    this.plannerOn = true; this.planSteps = [];
    this.plannerTargets = targetIds;
    // Reworking a sprint also checks the tasks already started or done in it.
    const sid = sprint ? this.store.data.sprints.find(x => x.name === sprint.name && !x.closed)?.id : undefined;
    const others = sid ? this.store.data.tasks.filter(t => t.sprintId === sid && !t.archived && !t.init && !targetIds.includes(t.id) && (t.status !== 'todo' || !!t.worktree)) : [];
    this.plannerOthers = others.map(t => t.id);
    this.plannerProposals = undefined;
    this.plannerNote = undefined;
    this.plannerBranch = await g.currentBranch(this.root).catch(() => undefined);
    await this.tidySprints().catch(() => undefined);   // finished sprints are not offered for reuse
    this.plannerTurnAt = Date.now();
    this.plannerSprint = sprint?.name;
    this.plannerPhase = 'Saving the claude.ai design locally first. This takes about 30 seconds…';
    this.changed();
    try { await this.d.saveSources?.(instruction); } finally { this.plannerPhase = undefined; }
    this.useLinkedSources(sid, instruction);
    const tasks = targetIds.map(id => this.store.task(id)).filter((t): t is Task => !!t);
    const set = this.d.settings();
    this.plannerSession = this.store.data.project?.sessionId;
    A.logPrompt(this.root, { kind: 'plan', text: instruction, sessionId: this.plannerSession, title: sprint ? `Edit ${sprint.name}` : 'Plan' });
    // The planner's map: the freshest one with the sprint's work (a task folder on the sprint branch), since the project
    // folder may be on another branch (main without the sprint's code); else the project folder's.
    const mapDir = this.plannerMapDir(sid);
    const map = await CodeMap.forSession(mapDir, this.root, set.codeMap !== false);
    const mapNotes = map.rule ? await this.mapNotes(mapDir, instruction, true) : '';
    // The plan runs in the project session (read-only by its guard), so planning reuses what it already read.
    const sprints = this.store.data.sprints.filter(x => !x.closed).map(x => ({ name: x.name, goal: x.goal }));
    const planSources = A.sprintSources(A.loadSources(this.root), sid ? this.store.data.sprints.find(x => x.id === sid) : undefined);
    const arts = A.artifactsSection(this.root, planSources, x => this.store.task(x)?.title);
    this.line.send({ kind: 'plan' }, planMessage((A.projectSection(this.root) ? `${A.projectSection(this.root)}\n\n` : '') + A.sourceLines(this.root, planSources) + (arts ? `${arts}\n\n` : '') + plannerFirst(tasks.map(t => ({ id: t.id, title: t.title, description: t.description })), instruction, sprints, sprint,
      others.map(t => ({ id: t.id, title: t.title, description: t.description, status: t.status })), into && this.store.data.sprints.some(x => x.name === into && !x.closed) ? into : undefined, this.plannerBranch) + mapNotes));
    this.plannerMap = map.rule ? mapDir : undefined;
    this.changed();
  },

  onPlannerTurn(this: Runner, turn: TurnEnd) {
    this.store.addPlannerCost(turn.costUsd ?? 0, turn.sessionId ?? this.plannerSession);
    if (turn.limit) { this.d.limits.setReached('usage'); return; }
    if (!turn.ok) { this.d.notify('error', `Planner stopped: ${String(turn.error).slice(0, 200)}`); return; }
    const ids = new Set([...this.plannerTargets, ...this.plannerOthers]);
    const p = parseProposals(turn.text, ids);
    if (p) { this.plannerProposals = p; this.plannerNote = undefined; }
    this.changed();
  },

  plannerAnswer(this: Runner, a: Answer) { if (this.line.owner?.kind === 'plan') this.line.answer(a); },

  // JustCode asks the code map itself (the planner rarely does): the project's outline (first message only) and the
  // files and names most related to the request, so the planner writes exact "Files:" lines without searching.
  async mapNotes(this: Runner, dir: string, text: string, outline: boolean) {
    const o = outline ? CodeMap.overview(dir) : undefined, look = await CodeMap.lookFirst(dir, text);
    return [o && `## Project outline (code map)\n${o}`, look && `## Code related to this request (code map)\n${look}\nThe map's best guess from the request's words: check before relying on it.`]
      .filter(Boolean).map(x => `\n\n${x}`).join('');
  },

  plannerMapDir(this: Runner, sprintId?: string) {
    const mtime = (d: string) => { try { return fs.statSync(CodeMap.graphFile(d)).mtimeMs; } catch { return 0; } };
    const dirs = this.store.data.tasks.filter(t => t.worktree && !t.archived && t.status !== 'done' && (!sprintId || t.sprintId === sprintId) && fs.existsSync(t.worktree)).map(t => t.worktree!);
    return dirs.filter(d => mtime(d)).sort((a, b) => mtime(b) - mtime(a))[0] ?? this.root;
  },

  async plannerSay(this: Runner, text: string) {
    if (!this.plannerOn) throw new Error('The planning chat has ended. Start it again.');
    const notes = this.plannerMap ? await this.mapNotes(this.plannerMap, text, false) : '';
    this.line.send({ kind: 'plan' }, `[PLAN]\n${text}${notes}`);
    A.logPrompt(this.root, { kind: 'plan', text, sessionId: this.plannerSession, title: 'Plan' });
    this.plannerTurnAt = Date.now();
  },

  // A done task that must change goes back to To do with the new text. Its work is already merged, so the next run
  // starts a fresh branch and session on top of it; the old session stays in its history.
  reopen(this: Runner, t: Task, c: RefineResult) {
    this.store.updateTask(t.id, { status: 'todo', title: c.title, description: c.description || undefined, ...(this.sprintFor(c.sprint) ? { sprintId: this.sprintFor(c.sprint) } : {}),
      pastSessions: t.sessionId ? [...(t.pastSessions ?? []), t.sessionId] : t.pastSessions, sessionId: undefined, branch: undefined, worktree: undefined, base: undefined,
      doneAt: undefined, startedAt: undefined, checks: undefined, review: undefined, error: undefined, reply: undefined, conflicts: undefined, live: undefined, pr: undefined, usage: undefined });
  },

  // A working or in-review task that must change: the new text is saved and the change goes to its Claude.
  async amend(this: Runner, t: Task, c: RefineResult) {
    this.store.updateTask(t.id, { title: c.title, description: c.description || undefined });
    await this.followUp(t.id, `The plan for this task changed. Update your work to match, verify it, update your handoff, then finish your turn.\n\n# ${c.title}\n${c.description ?? ''}`)
      .catch(e => this.d.notify('error', `"${t.title}": ${e.message}`, t.id));
  },

  stopPlanner(this: Runner) { if (this.line.owner?.kind === 'plan') void this.line.interrupt(); this.line.drop({ kind: 'plan' }); this.plannerOn = false; this.planSteps = []; this.plannerProposals = undefined; this.plannerTargets = []; this.changed(); },

  // Applies the proposals the user kept: edits, adds (in order), removes, reorder of the To do tasks.
  // Where a task lands: the sprint Claude named (created when the board has no open sprint of that name), else an
  // edited task keeps its sprint, and a fresh plan uses the active sprint (so the tasks appear where you work).
  // where (the panel's picker): current = the tasks run in the project folder on its branch (no sprint, no new branch);
  // task = each on its own branch, no sprint; sprint = the sprint rules above. Without it (older panels), as before.
  applyProposals(this: Runner, changes: (RefineResult & { kind: string; apply?: boolean })[], removes: { id: string; apply?: boolean }[], where?: PlanWhere) {
    const noSprint = where === 'current' || where === 'task';
    // Sprints run on the current branch too (a group of tasks, no sprint branch): only "task" is isolated (its own branch).
    const runWhere = where === 'task' ? { where: 'branch' as const } : { where: 'direct' as const };
    const sprintId = noSprint ? undefined : this.plannerTargets.map(id => this.store.task(id)?.sprintId).find(Boolean)
      ?? (this.plannerTargets.length ? undefined : this.store.data.sprints.find(s => s.active && !s.closed)?.id);
    const orderIds: string[] = [];
    let added = 0, edited = 0, removed = 0, reopened = 0, sent = 0;
    const made = new Map<RefineResult, string>();   // proposal → the task it became
    for (const c of changes) {
      const started = c.ref && this.plannerOthers.includes(c.ref) ? this.store.task(c.ref) : undefined;
      if (started && started.status !== 'todo') {
        if (!c.apply) continue;
        if (started.status === 'done') { this.reopen(started, c); orderIds.push(started.id); reopened++; }
        else { void this.amend(started, c); sent++; }
        continue;
      }
      if (!c.apply) { if (c.ref) orderIds.push(c.ref); continue; }
      const named = noSprint ? undefined : this.sprintFor(c.sprint);
      if (c.ref) {
        const was = this.store.task(c.ref);
        // A To do task not started yet can still move: to the current branch (out of its sprint) or to its own branch.
        const move = was && !was.worktree && was.status === 'todo' ? { ...runWhere, ...(noSprint ? { sprintId: undefined } : {}) } : {};
        this.store.updateTask(c.ref, { title: c.title, description: c.description || undefined, ...(named ? { sprintId: named } : {}), ...move }); orderIds.push(c.ref); edited++;
      }
      else { const t = this.store.addTask({ title: c.title, description: c.description || undefined, sprintId: named ?? (sprintId || undefined), mode: this.defaultMode, ...runWhere }); orderIds.push(t.id); made.set(c, t.id); added++; }
    }
    for (const rm of removes) if (rm.apply) { void this.remove(rm.id); removed++; }
    // "after": titles of tasks this one waits for (from this list or the board), resolved once all exist.
    const byTitle = (x: string) => this.store.data.tasks.find(o => !o.archived && o.title.trim().toLowerCase() === x.trim().toLowerCase())?.id;
    changes.forEach(c => {
      if (!c.apply || !c.after?.length) return;
      const id = c.ref ?? made.get(c);
      const deps = c.after.map(byTitle).filter((d): d is string => !!d && d !== id);
      if (id && deps.length) this.store.updateTask(id, { dependsOn: [...new Set(deps)] });
    });
    const after = this.store.data.tasks.find(t => t.status === 'todo' && !orderIds.includes(t.id) && !this.plannerTargets.includes(t.id));
    // Each goes in front of the same task (or to the end), so in proposal order they keep the planner's build order.
    for (const id of orderIds) this.store.reorder(id, after?.id);
    // The proposals are now real tasks: clear the panel (no double-apply) and let further chat refine them.
    this.plannerProposals = undefined;
    this.plannerTargets = orderIds.slice();
    this.plannerOthers = this.plannerOthers.filter(id => !this.plannerTargets.includes(id));
    const n = added + edited + removed + reopened + sent;
    const parts = [added && `added ${added}`, edited && `updated ${edited}`, removed && `removed ${removed}`, reopened && `${reopened} done back to To do`, sent && `sent the change to ${sent} started`].filter(Boolean);
    this.plannerNote = parts.length ? `Applied: ${parts.join(', ')} task${n === 1 ? '' : 's'}. Keep chatting to add or change more.` : 'No tasks changed.';
    this.changed();
  },

  // "Sprint 2: Search" → the open sprint named "Sprint 2", created with goal "Search" when there is none.
  sprintFor(this: Runner, label?: string) {
    if (!label) return undefined;
    const m = /^(.*?)\s*(?:[:—–]\s*|\s-\s)(.*)$/.exec(label);
    const name = (m ? m[1] : label).trim(), goal = m?.[2].trim() || undefined;
    if (!name) return undefined;
    const k = (x: string) => x.toLowerCase().replace(/\s+/g, ' ').trim();
    return this.store.data.sprints.find(x => !x.closed && k(x.name) === k(name))?.id ?? this.store.addSprint(name, goal).id;
  },
};
