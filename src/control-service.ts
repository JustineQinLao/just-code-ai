import * as fs from 'fs';
import { PromptImage } from './session';
import * as path from 'path';
import { createHash } from 'crypto';
import { ControlStore, ControlProject, ControlSprint, ControlTask, ControlNote, textField, uid, validateTasks, contextFor, stableContext, planFromText, modelId, archiveChat } from './control-store';
import { ControlRuntime, RuntimeDeps } from './control-runtime';
import { ControlWork, onPath } from './control-work';
import { runPlans, RunPlan } from './control-run';
import { changedFiles, unpushed, commitGroups, push } from './control-git';
import { findProjects } from './control-folders';
import { cleanup, cleanupPreview } from './control-cleanup';
import * as g from './git';
import * as C from './checks';

export interface ControlCommand { commandId: string; type: string; projectId?: string; sprintId?: string; revision?: number; payload?: Record<string, any> }
const kinds = new Set(['decision', 'constraint', 'fact', 'question', 'discovery', 'next']);
// Their results can be large and repeating them is harmless, so no receipt is kept.
// Images pasted into the chat: at most 5, each a PNG, JPEG, GIF or WebP under 5 MB (Claude's own limit), base64 only.
export function promptImages(x: unknown): PromptImage[] {
  if (x === undefined) return [];
  if (!Array.isArray(x) || x.length > 5) throw new Error('Attach at most 5 images.');
  return x.map(i => {
    const mediaType = i?.mediaType, data = i?.data;
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mediaType)) throw new Error('Images must be PNG, JPEG, GIF or WebP.');
    if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(data) || data.length * 3 / 4 > 5_000_000) throw new Error('Each image must be under 5 MB.');
    return { mediaType, data };
  });
}
// Answers to Claude's questions (AskUserQuestion): question text -> chosen label(s) or the user's own words.
export function answerMap(x: unknown): Record<string, string> | undefined {
  if (x === undefined || x === null) return undefined;
  if (typeof x !== 'object' || Array.isArray(x)) throw new Error('Invalid answers.');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(x).slice(0, 10)) { if (typeof v !== 'string') throw new Error('Invalid answers.'); out[k.slice(0, 2000)] = v.slice(0, 4000); }
  return out;
}
const readOnlyCommands = new Set(['project.files', 'project.cleanup.preview', 'sprint.context', 'sprint.diff', 'legacy.list', 'job.diff', 'project.suggest', 'talk.commands']);
const safeUrl = (url: unknown) => { try { return ['http:', 'https:'].includes(new URL(String(url)).protocol); } catch { return false; } };

const realDir = (value: unknown) => { const given = textField(value, 'Project folder', 4096); try { return fs.realpathSync(given); } catch { throw new Error(`Folder not found: ${given}`); } };

// Capped per project, so a busy project cannot push a quiet one out of its own briefing.
function recentPerProject<T extends { projectId: string }>(events: T[], max: number): T[] {
  const seen = new Map<string, number>(), kept: T[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const n = seen.get(events[i].projectId) ?? 0;
    if (n < max) { kept.push(events[i]); seen.set(events[i].projectId, n + 1); }
  }
  return kept.reverse();
}

export class ControlService {
  readonly store: ControlStore;
  readonly runtime: ControlRuntime;
  readonly work: ControlWork;
  private serial: Promise<unknown> = Promise.resolve();
  constructor(dir: string, deps: RuntimeDeps = {}) {
    this.store = new ControlStore(dir); this.store.recover(); this.runtime = new ControlRuntime(this.store, deps);
    this.work = new ControlWork(this.store, deps, dir);
    for (const p of this.store.data.projects) if (fs.existsSync(p.root)) { void this.work.prune(p).catch(() => undefined); void this.work.findRunning(p).catch(() => undefined); }
  }
  // Ways to start each project, re-read at most every 10 seconds (snapshots are frequent).
  private planCache = new Map<string, { at: number; plans: (Pick<RunPlan, 'id' | 'label'> & { cmd: string; ready: boolean; needs?: string })[] }>();
  private plans(p: ControlProject) {
    const hit = this.planCache.get(p.id); if (hit && Date.now() - hit.at < 10_000) return hit.plans;
    const plans = fs.existsSync(p.root) ? runPlans(p.root).map(x => ({ id: x.id, label: x.label, needs: x.needs, ready: !x.needs || onPath(x.needs), cmd: x.parts.map(y => `${y.label}: ${y.cmd}`).join('\n') })) : [];
    this.planCache.set(p.id, { at: Date.now(), plans }); return plans;
  }
  // Each project's current branch, refreshed in the background (snapshots are synchronous and frequent).
  // Changed files and unpushed commits per project, for the Commit and Push buttons (read at most every 5 seconds).
  private gitInfo = new Map<string, { at: number; changed: number; ahead: number }>();
  private git(p: ControlProject) {
    const hit = this.gitInfo.get(p.id);
    if ((!hit || Date.now() - hit.at > 5000) && fs.existsSync(p.root)) {
      this.gitInfo.set(p.id, { at: Date.now(), changed: hit?.changed ?? 0, ahead: hit?.ahead ?? 0 });
      void Promise.all([changedFiles(p.root), unpushed(p.root)]).then(([files, u]) => {
        const old = this.gitInfo.get(p.id), next = { at: Date.now(), changed: files.length, ahead: u.ahead };
        this.gitInfo.set(p.id, next); if (old?.changed !== next.changed || old?.ahead !== next.ahead) this.store.events.emit('change');
      }, () => undefined);
    }
    return { changed: hit?.changed ?? 0, ahead: hit?.ahead ?? 0 };
  }
  private branches = new Map<string, { at: number; name: string }>();
  private branch(p: ControlProject) {
    const hit = this.branches.get(p.id);
    if (!hit || Date.now() - hit.at > 5000) {
      this.branches.set(p.id, { at: Date.now(), name: hit?.name ?? '' });
      if (fs.existsSync(p.root)) void g.currentBranch(p.root).then(name => { if (this.branches.get(p.id)?.name !== name) { this.branches.set(p.id, { at: Date.now(), name }); this.store.events.emit('change'); } }, () => undefined);
    }
    return hit?.name ?? '';
  }
  // What Claude is doing right now (chats, background work, sprint steps), named for people: `stop` refuses while
  // anything runs, because stopping the service ends it.
  busy() {
    const name = (key: string) => { const id = key.split(':')[0], p = this.store.data.projects.find(x => x.id === id), s = this.store.data.projects.flatMap(x => x.sprints ?? []).find(x => x.id === id); return p ? `${p.name} chat` : s ? `sprint ${s.name}` : 'main chat'; };
    return [...new Set([...this.work.live.keys(), ...this.work.bg.keys(), ...this.runtime.live.keys()].map(name))];
  }
  snapshot() {
    return { revision: this.store.data.revision, sequence: this.store.data.sequence,
      projects: this.store.data.projects.map(p => ({ ...p, available: fs.existsSync(p.root),
        detectedChecks: fs.existsSync(p.root) ? C.checksFor(p.root, p.checks) : [],
        sprints: p.sprints.map(s => ({ ...s, chat: { ...s.chat, messages: s.chat.messages.slice(-50) } })),
        talk: { messages: p.talk.messages.slice(-80), contextTokens: p.talk.contextTokens ?? 0, past: (p.talk.past ?? []).map(c => ({ id: c.id, title: c.title, at: c.at, count: c.messages.length })) }, jobs: p.jobs.slice(-30), runPlans: this.plans(p), branch: this.branch(p), git: this.git(p),
      })), events: recentPerProject(this.store.data.events, 100), live: this.runtime.view(),
      main: { messages: this.store.data.main.messages.slice(-80) }, prompts: this.store.data.prompts, models: this.store.data.models, modelList: this.store.data.modelList ?? [], work: this.work.view() };
  }
  command(c: ControlCommand): Promise<unknown> {
    const run = this.serial.then(() => this.apply(c)); this.serial = run.catch(() => undefined); return run;
  }
  private async apply(c: ControlCommand) {
    if (!c || typeof c !== 'object' || !/^[\w-]{8,100}$/.test(c.commandId) || typeof c.type !== 'string') throw new Error('Invalid command envelope.');
    if (readOnlyCommands.has(c.type)) return this.dispatch(c);
    const fingerprint = createHash('sha256').update(JSON.stringify(c)).digest('hex');
    const previous = this.store.data.receipts[c.commandId];
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new Error('Command ID was reused with different content.');
      if (previous.state === 'done') return previous.result;
      throw new Error(previous.error ?? 'Operation is pending reconciliation.');
    }
    const receipt = this.store.data.receipts[c.commandId] = { fingerprint, state: 'pending' as const, at: Date.now() } as import('./control-store').Receipt;
    this.store.save();
    try {
      const result = await this.dispatch(c); receipt.state = 'done'; receipt.result = result ?? { ok: true }; this.store.save(); return receipt.result;
    } catch (e: any) { receipt.state = 'failed'; receipt.error = String(e.message); this.store.save(); throw e; }
  }
  // Run `change`, then pause and un-approve only the sprints whose context actually changed.
  private withContextCheck(p: ControlProject, change: () => void) {
    const before = new Map(p.sprints.map(s => [s.id, s.state === 'merged' ? '' : stableContext(p, s)]));
    change();
    for (const s of p.sprints) {
      if (s.state === 'merged' || before.get(s.id) === stableContext(p, s)) continue;
      if (s.state === 'running' || s.state === 'queued') this.runtime.pause(p, s);
      s.approvedRevision = undefined; s.verifiedHead = undefined; s.verifiedTarget = undefined; s.state = 'draft'; s.revision++;
    }
  }
  // Planning chat turn; a reply with a plan replaces the tasks while nothing has run yet.
  private planChat(p: ControlProject, s: ControlSprint, text: string) {
    void this.runtime.chat(p, s, text).then(() => {
      const last = [...s.chat.messages].reverse().find(m => m.role === 'assistant'), tasks = last && planFromText(last.text);
      if (!tasks || !p.sprints.includes(s) || s.state !== 'draft' || s.worktree || s.tasks.some(t => t.state !== 'todo')) return;
      s.tasks = tasks; s.state = 'draft'; s.approvedRevision = undefined; s.revision++;
      this.store.event(p, `Claude planned ${tasks.length} task${tasks.length === 1 ? '' : 's'}`, s);
    }).catch(e => this.store.event(p, `Chat: ${e.message}`, s));
  }
  private editable(s: ControlSprint, revision: number | undefined) {
    if (revision !== s.revision) throw new Error('The plan changed. Refresh and try again.');
    if (['queued', 'running', 'merged'].includes(s.state)) throw new Error('Pause the sprint before changing its plan. Merged sprints are immutable.');
    s.state = 'draft'; s.approvedRevision = undefined; s.verifiedHead = undefined; s.verifiedTarget = undefined; s.revision++;
  }
  private async dispatch(c: ControlCommand): Promise<unknown> {
    const v = c.payload ?? {};
    // The project list order, shared by every device: the array order is the order.
    if (c.type === 'project.order') {
      const ids: unknown = v.ids, have = this.store.data.projects;
      if (!Array.isArray(ids) || ids.length !== have.length || new Set(ids).size !== ids.length || !ids.every(id => have.some(p => p.id === id))) throw new Error('Send every project exactly once.');
      this.store.data.projects = (ids as string[]).map(id => have.find(p => p.id === id)!); this.store.save(); return;
    }
    if (c.type === 'project.add') {
      const root = realDir(v.root);
      if (!fs.statSync(root).isDirectory() || !await g.isRepo(root) || !await g.hasCommits(root)) throw new Error('Choose an existing Git repository with an initial commit. Registration does not initialize or commit files.');
      const top = fs.realpathSync(await g.git(root, ['rev-parse', '--show-toplevel']));
      if (root !== top) throw new Error('Choose the repository root, not a subfolder.');
      const commonDir = fs.realpathSync(path.resolve(root, await g.git(root, ['rev-parse', '--git-common-dir'])));
      const existing = this.store.data.projects.find(p => p.commonDir === commonDir);
      if (existing) return { projectId: existing.id };
      const p: ControlProject = { id: uid(), root, commonDir, name: path.basename(root), pinned: false, checks: 'auto', model: 'sonnet', effort: 'medium', sprints: [], notes: [], lastVisited: 0, links: [], talk: { messages: [] }, jobs: [] };
      this.store.data.projects.push(p); this.store.event(p, 'Project registered'); return { projectId: p.id };
    }
    if (c.type === 'project.suggest') return { projects: findProjects(undefined, new Set(this.store.data.projects.map(p => p.root))) };
    if (c.type === 'main.send') { await this.work.mainSend(textField(v.text, 'Message')); return { accepted: true }; }
    if (c.type === 'main.stop') { this.work.stop('main'); return; }
    if (c.type === 'settings.models') {
      this.store.data.models = { plan: modelId(v.plan, 'Plan'), build: modelId(v.build, 'Build'), review: modelId(v.review, 'Review') };
      this.store.save(); return;
    }
    if (c.type === 'prompt.save') {
      const text = textField(v.text, 'Prompt', 500), projectId = v.projectId ? this.store.project(v.projectId).id : undefined;
      const old = this.store.data.prompts.find(x => x.id === v.id); if (v.id && !old) throw new Error('Unknown prompt.');
      if (old) Object.assign(old, { text, projectId }); else this.store.data.prompts.push({ id: uid(), text, projectId });
      this.store.save(); return;
    }
    if (c.type === 'prompt.delete') { this.store.data.prompts = this.store.data.prompts.filter(x => x.id !== v.id); this.store.save(); return; }
    if (c.type === 'work.answer') { this.work.answer(textField(v.key, 'Key', 200), { id: textField(v.id, 'Question ID', 200), choice: v.choice === 'allow' ? 'allow' : 'deny', message: typeof v.message === 'string' ? v.message.slice(0, 4000) : undefined, answers: answerMap(v.answers) }); return; }
    const p = this.store.project(c.projectId);
    if (c.type === 'talk.send') { if (!fs.existsSync(p.root)) throw new Error('Project folder not found.'); await this.work.send(p, textField(v.text, 'Message'), v.big === true, promptImages(v.images)); return { accepted: true }; }
    if (c.type === 'talk.commands') return { commands: await this.work.commands(p) };
    if (c.type === 'talk.open') {
      if (this.work.chatBusy(p)) throw new Error('Claude is still answering here. Wait or press Stop.');
      const i = (p.talk.past ?? []).findIndex(x => x.id === v.chatId); if (i < 0) throw new Error('That chat is no longer in the history.');
      const [old] = p.talk.past!.splice(i, 1); archiveChat(p.talk, uid());
      Object.assign(p.talk, { sessionId: old.sessionId, contextTokens: old.contextTokens, messages: old.messages }); return;
    }
    if (c.type === 'talk.stop') { this.work.stop(`${p.id}:talk`); return; }
    if (c.type === 'project.permission') { if (!['ask', 'auto', 'read'].includes(v.mode)) throw new Error('Unknown permission.'); p.permission = v.mode; this.store.event(p, `Permission: ${v.mode}`);
      // Running chats and sprint steps take the new choice now, not only on their next turn.
      const mine = (k: string) => k.startsWith(`${p.id}:`) || p.sprints.some(s => k.startsWith(`${s.id}:`));
      for (const [k, s] of [...this.work.live, ...this.runtime.live]) if (mine(k)) s.setApproveAll?.(v.mode === 'auto');
      return; }
    if (c.type.startsWith('job.')) {
      const job = p.jobs.find(j => j.id === v.jobId); if (!job) throw new Error('Unknown change.');
      if (c.type === 'job.approve') { await this.work.apply(p, job); return; }
      if (c.type === 'job.undo') { await this.work.undo(p, job); return; }
      if (c.type === 'job.restore') { await this.work.restore(p, job); this.store.save(); return; }
      if (c.type === 'job.diff') return { text: await this.work.diff(p, job) };
    }
    if (c.type === 'git.status') { const [files, u] = await Promise.all([changedFiles(p.root), unpushed(p.root)]); return { files, ...u, branch: await g.currentBranch(p.root) }; }
    if (c.type === 'git.suggest') return { groups: await this.work.suggestCommits(p) };
    if (c.type === 'git.commit' || c.type === 'git.push') {
      if (this.work.chatBusy(p)) throw new Error('Claude is still working in this chat. Wait for it to finish first.');
      this.gitInfo.delete(p.id);
      if (c.type === 'git.push') { const r = await push(p.root); this.store.event(p, `Pushed ${r.branch}`); return r; }
      const made = await commitGroups(p.root, Array.isArray(v.groups) ? v.groups : []);
      this.store.event(p, `Committed ${made.length} commit${made.length === 1 ? '' : 's'}`); return { commits: made };
    }
    if (c.type === 'app.start') { if (!await this.work.findRunning(p)) this.work.startApp(p, typeof v.plan === 'string' ? v.plan : undefined); return; }
    if (c.type === 'app.check') { await this.work.findRunning(p); return; }
    if (c.type === 'app.stop') { await this.work.stopApp(p.id); return; }
    if (c.type === 'app.free') { await this.work.freeApp(p); return; }
    if (c.type === 'project.remove') {
      if (this.work.live.has(`${p.id}:talk`)) throw new Error('Wait for Claude to finish first.');
      this.work.stopApp(p.id); this.store.data.projects = this.store.data.projects.filter(x => x.id !== p.id); this.store.save(); return;
    }
    if (c.type === 'project.visit') { p.lastVisited = Math.min(Number(v.sequence) || 0, this.store.data.sequence); this.store.save(); return; }
    if (c.type === 'project.hide') { p.hidden = v.hidden === true || undefined; this.store.save(); return; }
    if (c.type === 'project.pin') { p.pinned = !p.pinned; this.store.save(); return; }
    if (c.type === 'project.files') {
      // For @ mentions in the chat: tracked and new files, as Git sees them (ignored ones and .justcode left out).
      const out = await g.git(p.root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).catch(() => '');
      return { files: [...new Set(out.split('\0').filter(x => x && !x.startsWith('.justcode/')))].slice(0, 20000) };
    }
    if (c.type === 'project.cleanup.preview') return cleanupPreview(p.root);
    if (c.type === 'project.cleanup') {
      if (p.sprints.some(s => s.state === 'running' || s.state === 'queued') || this.work.live.has(`${p.id}:talk`)) throw new Error('Wait until Claude is done in this project, then clean up.');
      const r = await cleanup(p.root, v.unmerged === true);
      this.store.event(p, `Cleaned up old JustCode files: ${r.files.length} item(s), ${r.branches.length} branch(es)`); return r;
    }
    if (c.type === 'project.model') {
      if (v.effort !== undefined) { if (!['', 'low', 'medium', 'high', 'xhigh', 'max'].includes(v.effort)) throw new Error('Invalid effort.'); p.effort = v.effort; if (v.model === undefined) return; }
      p.model = modelId(v.model, 'Chat model');
      // An effort the new model does not offer goes back to the model's default.
      const info = this.store.data.modelList?.find(m => m.value === p.model); if (info && p.effort && !info.efforts.includes(p.effort)) p.effort = ''; this.store.event(p, `Chat model: ${p.model}`); return; }
    if (c.type === 'project.settings') {
      if (p.sprints.some(s => ['queued', 'running'].includes(s.state)) || this.runtime.view().some(x => p.sprints.some(s => x.id.startsWith(s.id + ':')))) throw new Error('Wait for active conversations and pause execution before changing settings.');
      const name = textField(v.name, 'Project name', 200), model = textField(v.model, 'Model', 200);
      if (!/^[\w.[\]:-]+$/.test(model)) throw new Error('Invalid model ID.');
      if (!['', 'low', 'medium', 'high', 'xhigh', 'max'].includes(v.effort)) throw new Error('Invalid effort.');
      if (typeof v.checks !== 'string' || !v.checks.trim() || v.checks.length > 8000) throw new Error('Set auto or one verification command per line.');
      const links = Array.isArray(v.links) ? v.links : [];
      if (links.length > 20 || links.some((l: any) => !safeUrl(l.url) || typeof l.label !== 'string')) throw new Error('Links must use HTTP or HTTPS.');
      Object.assign(p, { name, model, effort: v.effort, checks: v.checks, links });
      for (const s of p.sprints) if (s.state === 'ready') { s.state = 'blocked'; s.error = 'Project settings changed. Resume to verify again.'; s.verifiedHead = undefined; }
      this.store.event(p, 'Project settings updated'); return;
    }
    if (c.type === 'project.relocate') {
      if (p.sprints.some(s => s.worktree && s.state !== 'merged')) throw new Error('Finish or restore existing sprint worktrees before relocating.');
      const root = realDir(v.root);
      const commonDir = fs.realpathSync(path.resolve(root, await g.git(root, ['rev-parse', '--git-common-dir'])));
      if (this.store.data.projects.some(x => x.id !== p.id && x.commonDir === commonDir)) throw new Error('That repository is already registered.');
      p.root = root; p.commonDir = commonDir; this.store.event(p, 'Project folder relocated'); return;
    }
    if (c.type === 'note.save') {
      const title = textField(v.title, 'Note title', 300), body = textField(v.body, 'Note body');
      if (!kinds.has(v.kind)) throw new Error('Unknown note kind.');
      if (v.sprintId) this.store.sprint(p, v.sprintId);
      let n = p.notes.find(x => x.id === v.id);
      if (v.id && !n) throw new Error('Note not found in this project.');
      if (n && n.revision !== v.revision) throw new Error('This note changed. Refresh before editing.');
      const head = await g.git(p.root, ['rev-parse', 'HEAD']).catch(() => undefined);
      this.withContextCheck(p, () => {
        if (n) { n.history.push({ title: n.title, body: n.body, at: n.updated }); n.revision++; }
        else { n = { id: uid(), title, body, kind: v.kind, confirmed: false, pinned: false, archived: false, revision: 1, updated: Date.now(), history: [] }; p.notes.push(n); }
        Object.assign(n, { title, body, kind: v.kind, sprintId: v.sprintId || undefined, confirmed: v.confirmed === true, pinned: v.pinned === true, updated: Date.now(), head });
      });
      this.store.event(p, `Note ${n!.confirmed ? 'confirmed' : 'saved as suggestion'}: ${title}`); return { noteId: n!.id };
    }
    if (c.type === 'note.archive') {
      const n = p.notes.find(x => x.id === v.id); if (!n) throw new Error('Unknown note.');
      if (n.revision !== v.revision) throw new Error('Note changed. Refresh.');
      this.withContextCheck(p, () => { n.archived = true; n.revision++; n.updated = Date.now(); });
      this.store.event(p, `Archived note: ${n.title}`); return;
    }
    if (c.type === 'sprint.create') {
      const target = textField(v.target, 'Target branch', 200);
      await g.git(p.root, ['check-ref-format', '--branch', target]);
      await g.git(p.root, ['rev-parse', '--verify', `refs/heads/${target}`]);
      const s = this.store.createSprint(p, textField(v.name, 'Sprint name', 300), textField(v.goal, 'Goal'), target, textField(v.acceptance, 'Acceptance criteria'));
      return { sprintId: s.id };
    }
    if (c.type === 'sprint.new') {
      const goal = textField(v.goal, 'Goal'), name = goal.split('\n')[0].trim().slice(0, 60) || 'Sprint';
      const sp = this.store.createSprint(p, name, goal, await g.currentBranch(p.root), goal);
      this.planChat(p, sp, `Plan this sprint as ordered tasks, each small enough for one build-and-review round.\nGoal: ${goal}`);
      return { sprintId: sp.id };
    }
    if (c.type === 'project.sprintFromChat') {
      const msgs = p.talk.messages, at = msgs.map(m => m.role === 'assistant' && !!planFromText(m.text)).lastIndexOf(true);
      if (at < 0) throw new Error('There is no plan in this chat yet. Ask Claude for one first.');
      const goal = [...msgs.slice(0, at)].reverse().find(m => m.role === 'user')?.text.trim() || 'Sprint from chat';
      const sp = this.store.createSprint(p, goal.split('\n')[0].slice(0, 60), goal, await g.currentBranch(p.root), goal);
      sp.tasks = planFromText(msgs[at].text)!; sp.revision++; this.store.event(p, `Sprint made from the chat plan (${sp.tasks.length} tasks)`, sp);
      return { sprintId: sp.id };
    }
    if (c.type === 'legacy.list') {
      const file = path.join(p.root, '.justcode', 'board.json');
      if (!fs.existsSync(file)) return { sprints: [] };
      const b = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { sprints: (b.sprints ?? []).filter((x: any) => !x.closed).map((x: any) => ({ id: x.id, name: x.name, open: (b.tasks ?? []).filter((t: any) => t.sprintId === x.id && !t.archived && !t.chat && t.status !== 'done').length })) };
    }
    if (c.type === 'legacy.import') {
      const file = path.join(p.root, '.justcode', 'board.json');
      const b = JSON.parse(fs.readFileSync(file, 'utf8'));
      const old = b.sprints?.find((x: any) => x.id === v.id); if (!old) throw new Error('Legacy sprint not found.');
      const target = await g.currentBranch(p.root);
      const s = this.store.createSprint(p, `Imported: ${old.name}`, old.goal || old.name, target, 'Review the imported task acceptance criteria before approving.');
      s.tasks = (b.tasks ?? []).filter((t: any) => t.sprintId === old.id && !t.archived && !t.chat && t.status !== 'done').map((t: any) => ({ id: uid(), title: t.title, acceptance: t.description || 'Specify acceptance criteria before approval.', dependsOn: [], state: 'todo' }));
      this.store.event(p, 'Legacy sprint copied as an unapproved draft; original board and history preserved', s); return { sprintId: s.id };
    }
    const s = this.store.sprint(p, c.sprintId);
    if (c.type === 'sprint.chat') {
      const text = textField(v.text, 'Message');
      if (this.runtime.live.has(`${s.id}:chat`)) throw new Error('The sprint conversation is still responding.');
      this.planChat(p, s, text); return { accepted: true };
    }
    if (c.type === 'sprint.context') return { text: contextFor(p, s) };
    if (c.type === 'sprint.pause') { this.runtime.pause(p, s); return; }
    if (c.type === 'sprint.answer') {
      if (typeof v.key !== 'string' || !v.key.startsWith(s.id + ':') || !['allow', 'deny'].includes(v.choice)) throw new Error('Invalid approval response.');
      const ask = this.runtime.live.get(v.key)?.asks.get(v.id);
      const message = typeof v.message === 'string' ? v.message.slice(0, 16000) : undefined;
      const given = answerMap(v.answers);
      if (ask?.kind === 'question' && v.choice === 'allow' && !given && !message?.trim()) throw new Error('Enter an answer to Claude’s question.');
      this.runtime.answer(v.key, { id: textField(v.id, 'Question ID', 200), choice: v.choice, message,
        ...(ask?.kind === 'question' ? { answers: given ?? Object.fromEntries((ask.questions ?? []).map(q => [q.question, message ?? ''])) } : {}) }); return;
    }
    if (c.type === 'sprint.notes.import') {
      const message = [...s.chat.messages].reverse().find(m => m.role === 'assistant' && /```justcode-notes/.test(m.text));
      const rows = JSON.parse(/```justcode-notes\s*([\s\S]*?)```/.exec(message?.text ?? '')?.[1] ?? 'null');
      if (!Array.isArray(rows) || rows.length > 30) throw new Error('Ask Claude to propose notes in a justcode-notes block first.');
      const notes: ControlNote[] = rows.map((row: any) => ({ id: uid(), sprintId: s.id, title: textField(row.title, 'Note title', 300), body: textField(row.body, 'Note body'), kind: kinds.has(row.kind) ? row.kind : 'discovery', confirmed: false, pinned: false, archived: false, revision: 1, updated: Date.now(), history: [], source: message!.id }));
      p.notes.push(...notes.filter(n => !p.notes.some(old => old.source === n.source && old.title === n.title)));
      this.store.event(p, 'Claude’s note suggestions saved for your review', s); return;
    }
    if (c.type === 'sprint.plan') {
      let proposed = v.tasks;
      if (v.fromChat === true) {
        const message = [...s.chat.messages].reverse().find(m => m.role === 'assistant' && /```justcode-plan/.test(m.text));
        proposed = JSON.parse(/```justcode-plan\s*([\s\S]*?)```/.exec(message?.text ?? '')?.[1] ?? 'null');
      }
      if (!Array.isArray(proposed) || !proposed.length || proposed.length > 100) throw new Error('Provide 1–100 tasks, or ask Claude for a justcode-plan block.');
      const tasks = proposed.map((x: any) => ({ id: uid(), title: textField(x.title, 'Task title', 300), acceptance: textField(x.acceptance, 'Task acceptance'), dependsOn: [] as string[], state: 'todo' as const }));
      for (let i = 1; i < tasks.length; i++) tasks[i].dependsOn = [tasks[i - 1].id];
      if (s.tasks.some(t => t.state !== 'todo')) throw new Error('This sprint already has checkpoints. Add a follow-up task instead of replacing its history.');
      this.editable(s, c.revision); s.tasks = tasks; this.store.event(p, 'Draft plan updated; approval required', s); return;
    }
    if (c.type === 'sprint.task.edit' || c.type === 'sprint.task.remove') {
      const t = s.tasks.find(x => x.id === v.taskId); if (!t) throw new Error('Unknown task.');
      if (s.state !== 'draft' || t.state !== 'todo') throw new Error('Tasks can be changed only while planning, before the sprint runs.');
      const title = c.type === 'sprint.task.edit' ? textField(v.title, 'Task title', 300) : '', acceptance = c.type === 'sprint.task.edit' ? textField(v.acceptance, 'Task acceptance') : '';
      this.editable(s, c.revision);
      if (c.type === 'sprint.task.edit') Object.assign(t, { title, acceptance });
      else { s.tasks = s.tasks.filter(x => x !== t); s.tasks.forEach((x, i) => { x.dependsOn = i ? [s.tasks[i - 1].id] : []; }); }
      this.store.event(p, c.type === 'sprint.task.edit' ? `Task changed: ${title}` : `Task removed: ${t.title}`, s); return;
    }
    if (c.type === 'sprint.delete') {
      if (s.state === 'running' || s.state === 'queued') throw new Error('Pause the sprint before deleting it.');
      if (this.runtime.busy(s)) throw new Error('Claude is still working in this sprint. Wait until it stops, then delete it.');
      if (s.worktree && !path.resolve(s.worktree).startsWith(path.join(p.root, '.justcode', 'sprints') + path.sep)) throw new Error('This sprint folder is not where JustCode keeps sprints. Remove it yourself.');
      if (s.worktree) { await g.git(p.root, ['worktree', 'remove', '--force', s.worktree]).catch(() => ''); fs.rmSync(s.worktree, { recursive: true, force: true }); await g.git(p.root, ['worktree', 'prune']).catch(() => ''); }
      if (s.branch) await g.git(p.root, ['branch', '-D', s.branch]).catch(() => '');
      p.sprints = p.sprints.filter(x => x !== s); this.store.event(p, `Deleted sprint: ${s.name}`); return;
    }
    if (c.type === 'sprint.task.add') {
      const task = { id: uid(), title: textField(v.title, 'Task title', 300), acceptance: textField(v.acceptance, 'Task acceptance'), dependsOn: s.tasks.length ? [s.tasks[s.tasks.length - 1].id] : [], state: 'todo' as const };
      this.editable(s, c.revision); s.tasks.push(task); this.store.event(p, 'Follow-up task added; plan approval required', s); return;
    }
    if (c.type === 'sprint.approve' || c.type === 'sprint.run') {
      if (s.revision !== c.revision || ['running', 'queued', 'merged'].includes(s.state)) throw new Error('Plan changed or sprint is already executing.');
      validateTasks(s.tasks); contextFor(p, s);
      s.approvedRevision = s.revision; s.error = undefined;
      this.store.event(p, `You approved plan revision ${s.revision}`, s); this.runtime.queue(p, s); return;
    }
    if (c.type === 'sprint.resume') { this.runtime.queue(p, s); return; }
    if (c.type === 'sprint.stuck') {
      const t = s.tasks.find(x => x.id === v.taskId && x.stuck); if (!t) throw new Error('This task is no longer waiting for you.');
      if (this.runtime.busy(s)) throw new Error('Wait for the sprint to stop first.');
      await this.runtime.unstick(p, s, t, String(v.action), { hint: typeof v.hint === 'string' ? v.hint.slice(0, 4000) : undefined,
        title: v.title === undefined ? undefined : textField(v.title, 'Task title', 300), acceptance: v.acceptance === undefined ? undefined : textField(v.acceptance, 'Done when', 2000) });
      return;
    }
    if (c.type === 'sprint.diff') return { text: await this.runtime.diff(p, s) };
    if (c.type === 'sprint.merge') return this.runtime.merge(p, s, textField(v.head, 'Source head', 64), textField(v.target, 'Target head', 64));
    throw new Error('Unknown command.');
  }
  async close() { this.work.close(); await this.runtime.close(); }
}
