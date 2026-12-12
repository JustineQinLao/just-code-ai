import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import type { CheckResult } from './checks';

export interface ControlTask {
  id: string; title: string; acceptance: string; dependsOn: string[];
  state: 'todo' | 'working' | 'verified'; startHead?: string; endHead?: string;
  sessionId?: string; handoff?: string;
  // While working: the step it is on and the round (1–3); after a failed round, what checks or review found.
  step?: 'build' | 'checks' | 'review'; round?: number; issues?: string[];
  stepAt?: number;                       // when the current step started
  tries?: TaskTry[];                     // every try, oldest first
  stuck?: boolean;                       // three tries did not pass: waiting for the user's choice
  hint?: string;                         // the user's guidance for the next tries
  outcome?: 'accepted' | 'skipped';      // done by the user's choice instead of a passing review
}
// One build, test and review pass of a task, kept so the user can see what each try did and why it failed.
export interface TaskTry {
  n: number; at: number; ms?: number;
  files?: { file: string; add: number; del: number }[];
  notes?: string;                        // Claude's handoff, shortened
  checks?: 'pass' | 'fail' | 'none'; failed?: string[];
  review?: 'pass' | 'fail'; issues?: string[];
}
export interface Conversation {
  sessionId?: string; pastSessions: string[]; contextHash?: string; contextTokens?: number; progressHash?: string;
  messages: { id: string; role: 'user' | 'assistant' | 'error'; text: string; at: number }[];
}
export interface ControlSprint {
  id: string; name: string; goal: string; acceptance: string; revision: number; approvedRevision?: number;
  state: 'draft' | 'queued' | 'running' | 'paused' | 'blocked' | 'ready' | 'merged';
  // One Claude session builds every task of the sprint, so later tasks remember earlier ones (Claude compacts it when full).
  buildSession?: string;
  tasks: ControlTask[]; chat: Conversation; branch?: string; worktree?: string; target: string;
  baseHead?: string; verifiedHead?: string; verifiedTarget?: string; mergeHead?: string;
  phase?: string; error?: string; checks: CheckResult[]; review?: string;
  // The project has no test commands: tasks are reviewed without checks.
  noChecks?: boolean;
  costUsd: number; costSeen: Record<string, number>; budgetUsd: number;
  created: number; updated: number;
}
export interface ControlNote {
  id: string; sprintId?: string; title: string; body: string;
  kind: 'decision' | 'constraint' | 'fact' | 'question' | 'discovery' | 'next';
  confirmed: boolean; pinned: boolean; archived: boolean; head?: string;
  source?: string; revision: number; updated: number;
  history: { body: string; title: string; at: number }[];
}
export interface TalkMessage { id: string; role: 'user' | 'assistant' | 'error'; text: string; at: number; jobId?: string; sprintId?: string; images?: number }
export interface PastChat { id: string; title: string; at: number; sessionId?: string; contextTokens?: number; messages: TalkMessage[] }
export interface Talk { sessionId?: string; contextTokens?: number; messages: TalkMessage[]; past?: PastChat[] }
// Keeps the current chat in the history (newest first, at most 20) so the user can go back to it.
export function archiveChat(t: Talk, id: string) {
  if (!t.messages.length) return;
  const first = t.messages.find(m => m.role === 'user')?.text ?? 'Chat';
  t.past = [{ id, title: first.replace(/\s+/g, ' ').trim().slice(0, 80), at: t.messages[t.messages.length - 1].at, sessionId: t.sessionId, contextTokens: t.contextTokens, messages: t.messages }, ...(t.past ?? [])].slice(0, 20);
  t.sessionId = undefined; t.contextTokens = 0; t.messages = [];
}
export interface Job {
  id: string; request: string; big: boolean; state: 'working' | 'ready' | 'applied' | 'undone';
  // direct: made in the project folder itself (base/head are folder trees, nothing is committed).
  direct?: boolean;
  base: string; target: string; branch: string; head?: string; files?: { file: string; add: number; del: number }[];
  checks?: CheckResult[]; summary?: string; note?: string; applied?: { from: string; to: string }; reverted?: boolean; pruned?: boolean;
  created: number; updated: number;
}
export interface SavedPrompt { id: string; text: string; projectId?: string }
export interface ControlEvent { sequence: number; at: number; projectId: string; sprintId?: string; text: string }
export interface ControlProject {
  id: string; name: string; root: string; commonDir: string; pinned: boolean;
  checks: string; model: string; effort: string; sprints: ControlSprint[]; notes: ControlNote[];
  lastVisited: number; links: { label: string; url: string }[];
  talk: Talk; jobs: Job[];
  // What Claude may do in this project's chat: ask before other commands, run any command in the safe copy, or only read.
  permission?: 'ask' | 'auto' | 'read';
  // Left out of the Overview's project cards and the sidebar (its waiting items still show in Needs you).
  hidden?: boolean;
  // Slash commands Claude Code offers in this project (built-in, the user's own, skills, plugins), for the / menu.
  commands?: { at: number; list: { name: string; description: string; argumentHint?: string }[] };
}
export interface Receipt { fingerprint: string; state: 'pending' | 'done' | 'failed'; result?: unknown; error?: string; at: number }
export interface ControlData {
  version: 1; revision: number;
  // Claude Code's model menu for this account (names, descriptions, effort levels), refreshed with the / menu.
  modelListAt?: number;
  modelList?: { value: string; name: string; description: string; efforts: string[] }[]; sequence: number; projects: ControlProject[];
  events: ControlEvent[]; receipts: Record<string, Receipt>;
  main: Talk; prompts: SavedPrompt[];
  // Sprint models, set once for all projects. Plan, build and review are separate sessions, so each keeps its own cache.
  models: SprintModels;
}
export interface SprintModels { plan: string; build: string; review: string }
export const DEFAULT_MODELS: SprintModels = { plan: 'opus', build: 'sonnet', review: 'sonnet' };
// The effort to send for a model: unchanged when the model list is unknown, else only a level the model offers
// (the nearest lower one, or none for a model without effort).
export function effortFor(list: { value: string; efforts: string[] }[] | undefined, model: string, effort: string | undefined) {
  const info = list?.find(m => m.value === model); if (!effort || !info) return effort || undefined;
  if (info.efforts.includes(effort)) return effort;
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  return order.slice(0, order.indexOf(effort)).reverse().find(e => info.efforts.includes(e));
}
export const modelId = (v: unknown, name: string) => { if (typeof v !== 'string' || !/^[a-z][\w.:-]{0,80}(?:\[1m\])?$/.test(v)) throw new Error(`${name}: unknown model. Pick one from the model menu.`); return v; };
export const DEFAULT_PROMPTS = ['Run tests and fix', 'Review my changes', 'Explain this project simply', 'Update the README'];
export const uid = () => randomUUID();
export const textField = (value: unknown, name: string, max = 16000): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${name} must contain 1–${max} characters.`);
  return value.trim();
};

// One service writer, one durable snapshot. A receipt is persisted before an external
// side effect; unfinished receipts are never replayed automatically after a crash.
export function atomicJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${uid()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try {
    fs.renameSync(tmp, file);
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally { fs.rmSync(tmp, { force: true }); }
}

// Finished receipts older than a day are dropped once there are many. A client never
// legitimately retries a command that old; pending receipts are always kept.
export function pruneReceipts(data: ControlData, now = Date.now()) {
  const ids = Object.keys(data.receipts);
  if (ids.length <= 500) return;
  for (const id of ids) { const r = data.receipts[id]; if (r.state !== 'pending' && now - r.at > 24 * 60 * 60_000) delete data.receipts[id]; }
}

export class ControlStore {
  data: ControlData;
  readonly events = new EventEmitter();
  readonly file: string;
  constructor(readonly dir: string) {
    this.file = path.join(dir, 'control.json');
    if (fs.existsSync(this.file)) {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (this.data.version !== 1 || !Array.isArray(this.data.projects) || !this.data.receipts) throw new Error('Unsupported or corrupt control.json. Restore a backup; the file was not overwritten.');
    } else this.data = { version: 1, revision: 0, sequence: 0, projects: [], events: [], receipts: {}, main: { messages: [] }, prompts: DEFAULT_PROMPTS.map(text => ({ id: uid(), text })), models: { ...DEFAULT_MODELS } };
    // Fields added by the simple center; older files get empty defaults.
    this.data.main ??= { messages: [] };
    this.data.prompts ??= DEFAULT_PROMPTS.map(text => ({ id: uid(), text }));
    this.data.models ??= { ...DEFAULT_MODELS };
    for (const p of this.data.projects) { p.talk ??= { messages: [] }; p.jobs ??= []; }
  }
  save() { pruneReceipts(this.data); this.data.revision++; atomicJson(this.file, this.data); this.events.emit('change'); }
  project(id: unknown) {
    const p = this.data.projects.find(x => x.id === id);
    if (!p) throw new Error('Unknown project.');
    return p;
  }
  sprint(p: ControlProject, id: unknown) {
    const s = p.sprints.find(x => x.id === id);
    if (!s) throw new Error('Unknown sprint in this project.');
    return s;
  }
  event(p: ControlProject, text: string, s?: ControlSprint) {
    if (s) s.updated = Date.now();
    this.data.events.push({ sequence: ++this.data.sequence, at: Date.now(), projectId: p.id, sprintId: s?.id, text });
    this.data.events = this.data.events.slice(-2000);
    this.save();
  }
  createSprint(p: ControlProject, name: string, goal: string, target: string, acceptance: string) {
    const s: ControlSprint = { id: uid(), name, goal, target, acceptance, revision: 1, state: 'draft', tasks: [],
      chat: { pastSessions: [], messages: [] }, costUsd: 0, costSeen: {}, budgetUsd: 10, checks: [], created: Date.now(), updated: Date.now() };
    p.sprints.push(s); this.event(p, `Created sprint: ${name}`, s); return s;
  }
  recover() {
    let changed = false;
    for (const r of Object.values(this.data.receipts)) if (r.state === 'pending') {
      r.state = 'failed'; r.error = 'Service interrupted this operation. Inspect its result before issuing a new command.'; changed = true;
    }
    for (const p of this.data.projects) for (const s of p.sprints) {
      if (s.state === 'running' || s.state === 'queued') {
        s.state = 'paused'; s.error = 'Service restarted. Work is preserved; inspect and resume explicitly.'; changed = true;
      }
    }
    if (changed) this.save();
  }
}

// Execution order is the array order; dependsOn only documents the predecessor and must point to an earlier task.
export function validateTasks(tasks: ControlTask[]) {
  if (!tasks.length) throw new Error('Add at least one task before approving this sprint.');
  const seen = new Set<string>();
  for (const task of tasks) {
    textField(task.title, 'Task title', 300); textField(task.acceptance, 'Task acceptance criteria');
    if (seen.has(task.id)) throw new Error('Duplicate task ID.');
    for (const id of task.dependsOn) if (!seen.has(id)) throw new Error('Dependencies must refer to earlier tasks in this sprint. Reorder the plan first.');
    seen.add(task.id);
  }
}

// Notes that actually reach Claude for this sprint.
export const effectiveNotes = (p: ControlProject, s: ControlSprint) =>
  p.notes.filter(n => !n.archived && n.confirmed && (!n.sprintId ? n.pinned || n.kind === 'constraint' : n.sprintId === s.id));

// Stable part of the context: goal, acceptance, plan and authoritative notes.
// Task progress is excluded on purpose so the chat session is not rotated per checkpoint.
export function stableContext(p: ControlProject, s: ControlSprint): string {
  return [
    `Project: ${p.name}\nSprint: ${s.name}\nGoal: ${s.goal}\nAcceptance: ${s.acceptance}\nPlan revision: ${s.revision}`,
    'Current authoritative notes (these supersede earlier versions in this conversation):',
    ...effectiveNotes(p, s).map(n => `[${n.id} revision ${n.revision}, ${n.kind}${n.head ? `, recorded at ${n.head}; recheck code facts against current HEAD` : ''}] ${n.title}\n${n.body}`),
    'Planned tasks:', ...s.tasks.map(t => `- ${t.id}: ${t.title}\n  Done when: ${t.acceptance}`),
  ].join('\n\n');
}

export const progressContext = (s: ControlSprint) => ['Task progress:',
  ...s.tasks.map(t => `- ${t.id}: ${t.title} [${t.state}]${t.handoff ? `\n  Handoff: ${t.handoff.slice(0, 1800)}` : ''}`),
].join('\n\n');

// Authoritative constraints are never silently truncated. Notes remain searchable
// on disk; only this scope's current confirmed notes enter the prompt.
export function contextFor(p: ControlProject, s: ControlSprint): string {
  const body = [stableContext(p, s), progressContext(s)].join('\n\n');
  if (body.length > 48000) throw new Error('Required sprint context exceeds 48,000 characters. Narrow the plan or archive irrelevant notes; no constraints were dropped.');
  return body;
}

// Tasks from a ```justcode-plan block: strings or {title, acceptance}, run in order.
export function planFromText(text: string): ControlTask[] | undefined {
  let rows: unknown; try { rows = JSON.parse(/```justcode-plan\s*([\s\S]*?)```/.exec(text)?.[1] ?? 'null'); } catch { return undefined; }
  return tasksFrom(rows);
}
function tasksFrom(rows: unknown): ControlTask[] | undefined {
  if (!Array.isArray(rows)) return undefined;
  const tasks: ControlTask[] = rows.slice(0, 100).map((r: any) => typeof r === 'string' ? { title: r, acceptance: r } : { title: r?.title, acceptance: r?.acceptance || r?.title })
    .filter(r => typeof r.title === 'string' && r.title.trim())
    .map(r => ({ id: uid(), title: String(r.title).trim().slice(0, 300), acceptance: String(r.acceptance).trim().slice(0, 4000), dependsOn: [], state: 'todo' as const }));
  tasks.forEach((t, i) => { if (i) t.dependsOn = [tasks[i - 1].id]; });
  return tasks.length ? tasks : undefined;
}
// A sprint the quick chat proposes: ```justcode-sprint {"name","goal","tasks":[...]}.
export function sprintFromText(text: string): { name: string; goal: string; tasks: ControlTask[] } | undefined {
  let v: any; try { v = JSON.parse(/```justcode-sprint\s*([\s\S]*?)```/.exec(text)?.[1] ?? 'null'); } catch { return undefined; }
  const tasks = tasksFrom(v?.tasks); if (!tasks) return undefined;
  const goal = String(v.goal || v.name || tasks[0].title).trim().slice(0, 4000), name = String(v.name || goal.split('\n')[0]).trim().slice(0, 60);
  return { name, goal, tasks };
}
