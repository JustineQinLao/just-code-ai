import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { ControlService } from '../control-service';
import { uid } from '../control-store';
import { AgentSession } from '../control-runtime';
import { lastBlock, startScript } from '../control-work';
import { SessionOptions, Answer } from '../session';
import * as g from '../git';

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-work-test-')), root = path.join(dir, 'repo'); fs.mkdirSync(root);
  await g.git(root, ['init', '-b', 'main']); await g.git(root, ['config', 'user.name', 'Test']); await g.git(root, ['config', 'user.email', 'test@example.test']);
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture\n'); await g.git(root, ['add', '.']); await g.git(root, ['commit', '-qm', 'initial']);
  return { dir, root, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
// Edits a file when the prompt says "edit"; otherwise only answers.
const prompts: string[] = [];
class FakeSession extends EventEmitter implements AgentSession {
  steps = []; asks = new Map(); context = 100; open = true;
  constructor(readonly options: SessionOptions) { super(); }
  async start(prompt = '') {
    prompts.push(prompt);
    if (!this.options.readOnly && /edit/.test(prompt)) fs.writeFileSync(path.join(this.options.cwd, 'change.txt'), prompt.slice(-40));
    const text = /big/.test(prompt) && !/approved the plan/.test(prompt) ? 'Plan:\n```justcode-plan\n["Step one","Step two"]\n```' : 'Changed the file.';
    setImmediate(() => this.emit('turn', { ok: true, text, sessionId: this.options.sessionId }));
  }
  close() { this.open = false; setImmediate(() => this.emit('exit')); }
  kill() { this.open = false; this.emit('exit'); }
  answer(_a: Answer) { return true; }
}
const deps = { makeSession: (o: SessionOptions) => new FakeSession(o), bin: () => '/bin/true', sessionExists: () => true };
const waitFor = async (ok: () => boolean, ms = 15000) => { const t = Date.now(); while (!ok()) { if (Date.now() - t > ms) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 25)); } };
const cmd = (s: ControlService, type: string, projectId?: string, payload: Record<string, unknown> = {}) => s.command({ commandId: uid(), type, projectId, payload });

test('small request: Claude edits the safe copy, the change is added to the branch at once and Undo reverts it', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    // A dependency install in the new safe copy writes a lock file; it must not become part of the change.
    fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
    await g.git(f.root, ['add', '.']); await g.git(f.root, ['commit', '-qm', 'package']);
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    p.checks = 'node -e "process.exit(0)"';
    const start = await g.git(f.root, ['rev-parse', 'HEAD']);
    await cmd(s, 'talk.send', id, { text: 'please edit the readme' });
    await waitFor(() => p.talk.messages.some(m => m.role !== 'user'));
    const job = p.jobs[0];
    assert.equal(job?.state, 'applied', JSON.stringify(p.talk.messages.slice(-1)));
    assert.ok(fs.existsSync(path.join(f.root, 'change.txt')), 'change is on the user branch');
    assert.equal(await g.currentBranch(f.root), 'main');
    assert.ok(job.checks?.every(c => c.ok));
    assert.deepEqual(job.files?.map(x => x.file), ['change.txt']);
    await cmd(s, 'job.undo', id, { jobId: job.id });
    assert.equal(job.state, 'undone');
    assert.equal(fs.existsSync(path.join(f.root, 'change.txt')), false, 'undo puts the code back');
    assert.notEqual(await g.git(f.root, ['rev-parse', 'HEAD']), start, 'undo is a new commit, history kept');
  } finally { await s.close(); f.clean(); }
});

test('big request: plan first, then Start works in the safe copy and waits for Approve', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    p.checks = 'node -e "process.exit(0)"';
    await cmd(s, 'talk.send', id, { text: 'a big feature' });
    await waitFor(() => p.talk.messages.length === 2);
    assert.deepEqual(lastBlock(p.talk.messages[1].text, 'plan'), ['Step one', 'Step two']);
    assert.equal(p.jobs.length, 0, 'planning changes nothing');
    await cmd(s, 'talk.send', id, { text: 'Start. edit as planned (big)', big: true });
    await waitFor(() => p.talk.messages.length === 4);
    const job = p.jobs[0];
    assert.equal(job.state, 'ready');
    assert.equal(fs.existsSync(path.join(f.root, 'change.txt')), false, 'not added before approval');
    const diff = (await cmd(s, 'job.diff', id, { jobId: job.id })) as any;
    assert.match(diff.text, /change\.txt/);
    await cmd(s, 'job.approve', id, { jobId: job.id });
    assert.equal(job.state, 'applied');
    assert.ok(fs.existsSync(path.join(f.root, 'change.txt')));
  } finally { await s.close(); f.clean(); }
});

test('a failing check keeps a small change waiting instead of adding it; discard and bring back work', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    p.checks = 'node -e "process.exit(1)"';
    await cmd(s, 'talk.send', id, { text: 'edit something' });
    await waitFor(() => p.talk.messages.length === 2);
    const job = p.jobs[0];
    assert.equal(job.state, 'ready');
    await cmd(s, 'job.undo', id, { jobId: job.id }); assert.equal(job.state, 'undone');
    await cmd(s, 'job.restore', id, { jobId: job.id }); assert.equal(job.state, 'ready');
  } finally { await s.close(); f.clean(); }
});

test('questions without edits create no change; main chat is read-only and sees every project', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    await cmd(s, 'talk.send', id, { text: 'what does this project do?' });
    await waitFor(() => p.talk.messages.length === 2);
    assert.equal(p.jobs.length, 0);
    prompts.length = 0;
    await cmd(s, 'main.send', undefined, { text: 'what is left?' });
    await waitFor(() => s.store.data.main.messages.length === 2);
    assert.match(prompts[0], /repo \(/);
    assert.equal(s.store.data.main.messages[1].role, 'assistant');
  } finally { await s.close(); f.clean(); }
});

test('saved prompts are stored for all projects or one project', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId;
    const before = s.store.data.prompts.length;
    assert.ok(before >= 4, 'default prompts exist');
    await cmd(s, 'prompt.save', undefined, { text: 'Deploy to staging', projectId: id });
    const pr = s.store.data.prompts.find(x => x.text === 'Deploy to staging')!;
    assert.equal(pr.projectId, id);
    await cmd(s, 'prompt.save', undefined, { id: pr.id, text: 'Deploy to staging now' });
    assert.equal(pr.projectId, undefined);
    await cmd(s, 'prompt.delete', undefined, { id: pr.id });
    assert.equal(s.store.data.prompts.length, before);
  } finally { await s.close(); f.clean(); }
});

test('run app starts the dev script, shows the printed link and stops', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ scripts: { dev: 'node -e "console.log(\'  Local:   http://localhost:5173/\');setInterval(()=>{},1000)"' } }));
    assert.deepEqual(startScript(f.root), { cmd: 'npm', args: ['run', 'dev'] });
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId;
    await cmd(s, 'app.start', id);
    await waitFor(() => s.work.apps.get(id)?.state === 'running');
    assert.deepEqual(s.work.apps.get(id)!.urls.map(u => u.url), ['http://localhost:5173/']);
    await cmd(s, 'app.stop', id);
    assert.equal(s.work.apps.get(id)!.state, 'stopped');
    fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ scripts: { dev: 'node -e "process.exit(3)"' } }));
    await cmd(s, 'app.start', id);
    await waitFor(() => s.work.apps.get(id)?.state === 'failed');
  } finally { await s.close(); f.clean(); }
});

test('permission per chat: read only never edits, allow everything lets any command run, ask keeps the short list', async () => {
  const f = await fixture(), seen: SessionOptions[] = [];
  const s = new ControlService(path.join(f.dir, 'state'), { ...deps, makeSession: (o: SessionOptions) => { seen.push(o); return new FakeSession(o); } });
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    const turn = async (n: number) => { await cmd(s, 'talk.send', id, { text: 'please edit' }); await waitFor(() => p.talk.messages.length === n); return seen[seen.length - 1]; };
    let o = await turn(2);
    assert.equal(o.readOnly, false); assert.ok(!o.allowed.includes('Bash'));
    await cmd(s, 'project.permission', id, { mode: 'auto' });
    o = await turn(4); assert.ok(o.allowed.includes('Bash'));
    assert.match(o.guard!('Bash', { command: 'git push' }) ?? '', /JustCode owns Git/, 'git stays blocked');
    await cmd(s, 'project.permission', id, { mode: 'read' });
    const jobs = p.jobs.length;
    o = await turn(6); assert.equal(o.readOnly, true); assert.deepEqual(o.tools, ['Read', 'Glob', 'Grep']);
    assert.equal(p.jobs.length, jobs, 'read only makes no change');
    await assert.rejects(cmd(s, 'project.permission', id, { mode: 'root' }), /Unknown permission/);
  } finally { await s.close(); f.clean(); }
});
