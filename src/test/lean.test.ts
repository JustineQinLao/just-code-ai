import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { Store } from '../store';
import { Runner } from '../runner';
import { Limits } from '../limits';
import { Session } from '../session';

// Tests for the lean rework (one project session, one review per feature, fewer settings).
export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jc-lean-'));
export const repo = () => {
  const root = tmp();
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: root });
  sh('init', '-q', '-b', 'main'); sh('config', 'user.email', 't@t'); sh('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.txt'), 'x'); sh('add', '-A'); sh('commit', '-qm', 'init');
  return { root, sh };
};
export const runner = (store: Store, notes: string[] = [], settings: Record<string, unknown> = {}): any => new Runner(store, {
  bin: () => 'claude', env: () => ({ PATH: process.env.PATH! }),
  settings: () => ({ maxParallel: 1, worktreeCopy: [], allowedTools: [], idleMinutes: 10, codeMap: false, review: { auto: false }, ...settings }) as any,
  limits: new Limits(), notify: (_l: string, text: string) => { notes.push(text); }, choose: async () => 'x', cli: '' });

// Records every Session the code under test starts (its options and first message) instead of running Claude.
export function captureSessions() {
  const started: { o: any; first?: string; s: any }[] = [];
  const orig = Session.prototype.start;
  (Session.prototype as any).start = async function (this: any, first?: string) { started.push({ o: this.o, first, s: this }); };
  return { started, restore: () => { Session.prototype.start = orig; } };
}

test('the planner session is read-only with the planner effort', async () => {
  const { root } = repo();
  const r = runner(new Store(root), [], { plannerModel: 'sonnet', plannerEffort: 'low' });
  const cap = captureSessions();
  try {
    await r.startPlanner('plan x', []);
    const o = cap.started[0].o;
    assert.equal(o.readOnly, true);
    assert.equal(o.effort, 'low');
  } finally { cap.restore(); r.planner?.kill(); r.dispose(); }
});

test('one model setting drives tasks, planner and review', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  const conf = [pkg.contributes.configuration].flat().reduce((o: any, c: any) => ({ ...o, ...c.properties }), {});
  assert.equal(conf['justCode.model']?.default, 'sonnet');
  for (const k of ['taskModel', 'plannerModel', 'reviewModel', 'reviewLightModel']) assert.equal(conf[`justCode.${k}`], undefined, k);
  const dialogs = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'dialogs.js'), 'utf8');
  assert.doesNotMatch(dialogs, /field\('(taskModel|plannerModel|reviewModel|reviewLightModel)'/);
});

test('raising a budget resumes the tasks it stopped and reports how many', async () => {
  const { setBudget } = await import('../policy');
  const { root } = repo();
  const store = new Store(root);
  const r = runner(store);
  r.pump = () => {};
  const why = 'Budget reached: $5.10 of $5 (task). Raise the task budget in ⚙ Settings → Policy, then press Resume.';
  const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct', costUsd: 5.1, error: why });
  const b = store.addTask({ title: 'B', mode: 'auto', where: 'direct', costUsd: 5.1, error: why });
  store.updateTask(b.id, { status: 'doing' });
  setBudget(root, 'task', 20);
  assert.equal(r.budgetRaised(), 2);
  assert.equal(store.task(a.id)!.error, undefined);
  assert.equal(store.task(b.id)!.error, undefined);
  assert.ok(store.queue.includes(a.id));
  const dialogs = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'dialogs.js'), 'utf8');
  assert.match(dialogs, /budgetSaved/);
  r.dispose();
});

test('buildState has every heading in order and lists next and done tasks', async () => {
  const S = await import('../state');
  const { root } = repo();
  fs.mkdirSync(path.join(root, '.justcode'), { recursive: true });
  fs.writeFileSync(path.join(root, '.justcode', 'project.md'), '# Shop\nA shop for fish.\nRun tests with `npm test` and build with `npm run build`.\n');
  fs.mkdirSync(path.join(root, 'src'));
  const store = new Store(root);
  const d = store.addTask({ title: 'Login page', mode: 'auto' }); store.updateTask(d.id, { status: 'done', doneAt: 5 });
  store.addTask({ title: 'Cart page', mode: 'auto' });
  const md = S.buildState(root, store.data);
  const heads = ['# Project state', '## What this is', '## Commands', '## Key places', '## Current milestone', '## Done recently', '## Next', '## Known problems'];
  let at = -1;
  for (const h of heads) { const i = md.indexOf(h); assert.ok(i > at, h); at = i; }
  assert.match(md, /A shop for fish/);
  assert.match(md, /- test: npm test/);
  assert.match(md, /## Done recently\n- Login page/);
  assert.match(md, /## Next\n- Cart page/);
  assert.match(md, /- src\//);
});

test('ensureState never overwrites an existing state.md', async () => {
  const S = await import('../state');
  const { root } = repo();
  const store = new Store(root);
  fs.mkdirSync(path.join(root, '.justcode'), { recursive: true });
  fs.writeFileSync(S.stateFile(root), '# Project state\nmine');
  assert.equal(S.ensureState(root, store.data), '# Project state\nmine');
  fs.rmSync(S.stateFile(root));
  assert.match(S.ensureState(root, store.data), /^# Project state/);
  assert.ok(fs.existsSync(S.stateFile(root)));
});

test('stateCommands reads the commands and skips unknown', async () => {
  const S = await import('../state');
  assert.deepEqual(S.stateCommands('## Commands\n- test: npm test\n- build: (unknown)\n\n## Key places\n- test: no'), { test: 'npm test' });
});

test('project messages carry their kind; the plan message carries the planner rules', async () => {
  const C = await import('../claude');
  const t: any = { id: 'ab12', title: 'Cart', description: 'Goal: cart', where: 'direct', mode: 'auto', status: 'todo', created: 1 };
  assert.match(C.taskMessage(t, 'BRIEF', 'NOTES'), /^\[TASK ab12\]\n[\s\S]*BRIEF[\s\S]*NOTES$/);
  assert.equal(C.chatMessage('hi'), '[CHAT]\nhi');
  const p = C.planMessage('FIRST');
  assert.match(p, /^\[PLAN\]\n/);
  assert.ok(p.includes(C.PLANNER_APPEND) && p.endsWith('FIRST'));
  assert.match(C.PROJECT_APPEND, /\[TASK <id>\]/);
  assert.match(C.PROJECT_APPEND, /\[CHAT\]/);
  assert.match(C.PROJECT_APPEND, /\[PLAN\]/);
});

test('project options are identical for every task, chat and plan', async () => {
  const { root } = repo();
  const store = new Store(root);
  const r = runner(store);
  const pick = (o: any) => JSON.stringify({ append: o.append, allowed: o.allowed, addDirs: o.addDirs, mcpServers: o.mcpServers, model: o.model, cwd: o.cwd, mode: o.mode });
  const a = pick(await r.projectOptions('s', false));
  store.addTask({ title: 'UI page', mode: 'auto', where: 'direct', allow: ['Bash(make:*)'], images: [path.join(root, 'x.png')] });
  store.addTask({ title: 'Chat', mode: 'auto', chat: true });
  const b = pick(await r.projectOptions('s', true));
  assert.equal(a, b);
  const o = await r.projectOptions('s', false);
  assert.deepEqual(o.addDirs, [path.join(root, '.justcode')]);
  assert.equal(o.cwd, root);
  r.dispose();
});

// A stand-in for Session: records what it was started and sent with, and ends turns on demand.
import { EventEmitter } from 'events';
class FakeSession extends EventEmitter {
  open = true; context = 0; firsts: string[] = []; sent: string[] = []; killed = false; interrupted = 0;
  constructor(readonly id: string, readonly resume: boolean) { super(); }
  async start(first?: string) { if (first) this.firsts.push(first); }
  send(text: string) { this.sent.push(text); return true; }
  turn(text = 'ok', extra: Record<string, unknown> = {}) { this.emit('turn', { ok: true, text, sessionId: this.id, ...extra }); }
  exit(error?: string) { this.open = false; this.emit('exit', error); }
  answer() { return true; }
  async interrupt() { this.interrupted++; }
  kill() { this.killed = true; this.open = false; }
}
const lineFor = async (opts: { saved?: any; exists?: boolean; now?: number } = {}) => {
  const { ProjectLine } = await import('../projectline');
  const made: FakeSession[] = [];
  let saved = opts.saved;
  const line = new ProjectLine({
    make: async (id: string, resume: boolean) => { const s = new FakeSession(id, resume); made.push(s); return s as any; },
    exists: () => opts.exists ?? true, seed: () => '# Project state\nseed',
    saved: () => saved, save: (p: any) => { saved = p; },
    rolloverTokens: () => 80_000, ttlMs: () => 3_600_000, now: () => opts.now ?? 1_000_000_000,
  });
  return { line, made, saved: () => saved };
};
const tick = () => new Promise(r => setImmediate(r));

test('needsRollover: over tokens or past the cache lifetime', async () => {
  const { needsRollover } = await import('../projectline');
  const t = 1e12;
  assert.equal(needsRollover(90_000, t, t, 80_000, 3.6e6), true);
  assert.equal(needsRollover(10_000, t - 61 * 60e3, t, 80_000, 3.6e6), true);
  assert.equal(needsRollover(10_000, t - 60e3, t, 80_000, 3.6e6), false);
  assert.equal(needsRollover(0, undefined, t, 80_000, 3.6e6), true);
});

test('a chat sent mid-task waits and its turn goes to the chat', async () => {
  const { line, made } = await lineFor();
  const turns: any[] = [];
  line.on('turn', (o: any) => turns.push(o));
  line.send({ kind: 'task', id: 'A' }, '[TASK A]\ndo a');
  await tick();
  line.send({ kind: 'chat', id: 'C' }, '[CHAT]\nhi');
  assert.deepEqual(line.queued, [{ kind: 'chat', id: 'C' }]);
  assert.equal(made.length, 1);
  made[0].turn();
  await tick();
  assert.deepEqual(turns[0], { kind: 'task', id: 'A' });
  assert.deepEqual(made[0].sent, ['[CHAT]\nhi']);
  made[0].turn();
  await tick();
  assert.deepEqual(turns[1], { kind: 'chat', id: 'C' });
  assert.equal(line.owner, undefined);
});

test('a fresh line starts from the cheat sheet; a warm one resumes', async () => {
  const cold = await lineFor();
  cold.line.send({ kind: 'chat', id: 'C' }, '[CHAT]\nhi');
  await tick();
  assert.equal(cold.made[0].resume, false);
  assert.match(cold.made[0].firsts[0], /^# Project state[\s\S]*\[CHAT\]\nhi$/);
  assert.equal(cold.saved().sessionId, cold.made[0].id);
  const warm = await lineFor({ saved: { sessionId: 'old', startedAt: 1, lastTurnAt: 1_000_000_000 - 60_000 } });
  warm.line.send({ kind: 'chat', id: 'C' }, '[CHAT]\nhi');
  await tick();
  assert.equal(warm.made[0].id, 'old');
  assert.equal(warm.made[0].resume, true);
  assert.equal(warm.made[0].firsts[0], '[CHAT]\nhi');
  const stale = await lineFor({ saved: { sessionId: 'old', startedAt: 1, lastTurnAt: 1 } });
  stale.line.send({ kind: 'chat', id: 'C' }, '[CHAT]\nhi');
  await tick();
  assert.notEqual(stale.made[0].id, 'old');
  assert.deepEqual(stale.saved().pastSessions, ['old']);
});

test('an exit while a task owns the line fails that task and the next message resumes', async () => {
  const { line, made } = await lineFor();
  const exits: any[] = [];
  line.on('exit', (o: any, e?: string) => exits.push([o, e]));
  line.send({ kind: 'task', id: 'A' }, '[TASK A]\na');
  await tick();
  made[0].turn();
  await tick();
  line.send({ kind: 'task', id: 'B' }, '[TASK B]\nb');
  await tick();
  made[0].exit('boom');
  await tick();
  assert.deepEqual(exits[0], [{ kind: 'task', id: 'B' }, 'boom']);
  line.send({ kind: 'chat', id: 'C' }, '[CHAT]\nc');
  await tick();
  assert.equal(made.length, 2);
  assert.equal(made[1].id, made[0].id);
  assert.equal(made[1].resume, true);
});

test('the store keeps the project session', () => {
  const { root } = repo();
  const s = new Store(root);
  s.setProject({ sessionId: 'p1', startedAt: 5 });
  assert.equal(new Store(root).data.project!.sessionId, 'p1');
});
