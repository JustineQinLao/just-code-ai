import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { ControlService } from '../control-service';
import { uid } from '../control-store';
import { AgentSession } from '../control-runtime';
import { lastBlock } from '../control-work';
import { runPlans, composePorts, projectDomains } from '../control-run';
import { localDomains } from '../control-work';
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
    assert.equal(runPlans(f.root)[0].parts[0].cmd, 'npm run dev');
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

test('run app detection covers Docker Compose, split frontend/backend, Dockerfile, Python and nothing, without changing the project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-run-'));
  const put = (f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); };
  try {
    const a = path.join(dir, 'a'); fs.mkdirSync(a);
    assert.deepEqual(runPlans(a), [], 'nothing to run');
    put('b/docker-compose.yml', 'services:\n  backend:\n    build: .\n    ports:\n      - "${BACKEND_PORT}:8060"\n  web:\n    ports:\n      - "${WEB_PORT:-4300}:4200"\n      - 9000\nvolumes:\n  data:\n');
    put('b/.env', 'BACKEND_PORT=8061\nSECRET=x\n');
    put('b/frontend/package.json', JSON.stringify({ scripts: { start: 'ng serve' } }));
    put('b/backend/manage.py', '');
    const b = runPlans(path.join(dir, 'b'));
    assert.deepEqual(b.map(x => x.label), ['Docker Compose', 'Without Docker']);
    assert.deepEqual(b[0].parts[0].ports, [8061, 4300, 9000]);
    assert.deepEqual(b[1].parts.map(x => [x.label, x.cmd, x.ports]), [['backend', 'python3 manage.py runserver', [8000]], ['frontend', 'npm run start', [4200]]]);
    put('c/Dockerfile', 'FROM node\nEXPOSE 3000\n');
    assert.match(runPlans(path.join(dir, 'c'))[0].parts[0].cmd, /docker build -t jc-c \. && docker run --rm -p 3000:3000 jc-c/);
    put('d/main.py', 'from fastapi import FastAPI\napp = FastAPI()\n'); put('d/.venv/bin/python', '');
    assert.match(runPlans(path.join(dir, 'd'))[0].parts[0].cmd, /\.venv\/bin\/python" -m uvicorn main:app/);
    assert.deepEqual(composePorts('services:\n  x:\n    ports:\n      - "127.0.0.1:5432:5432"\n'), [{ service: 'x', port: 5432 }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('run app starts every part and finds the link from the expected port when the app prints none', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    for (const [dir, port] of [['api', 5291], ['web', 5292]] as const) {
      fs.mkdirSync(path.join(f.root, dir));
      fs.writeFileSync(path.join(f.root, dir, 'package.json'), JSON.stringify({ scripts: { dev: `PORT=${port} node -e "require('http').createServer((q,r)=>r.end('ok')).listen(process.env.PORT)"` } }));
    }
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId;
    await cmd(s, 'app.start', id);
    await waitFor(() => (s.work.apps.get(id)?.urls.length ?? 0) === 2);
    assert.deepEqual(s.work.apps.get(id)!.urls.map(u => u.url).sort(), ['http://localhost:5291/', 'http://localhost:5292/']);
    await cmd(s, 'app.stop', id);
    await waitFor(() => s.work.apps.get(id)!.procs.every(p => p.exitCode !== null || p.signalCode !== null));
  } finally { await s.close(); f.clean(); }
});

test('run app finds the project domains and keeps only the ones that point at this computer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-dom-'));
  try {
    fs.mkdirSync(path.join(dir, 'nginx'));
    fs.writeFileSync(path.join(dir, 'nginx', 'default.conf'), 'server {\n  listen 443 ssl;\n  server_name shop.test *.shop.test api.shop.test _;\n}\n');
    fs.writeFileSync(path.join(dir, 'Caddyfile'), 'admin.shop.test, localhost {\n  reverse_proxy app:8000\n}\n');
    fs.writeFileSync(path.join(dir, '.env'), 'APP_DOMAIN=https://app.shop.test:8443\nSECRET_KEY=nope\n');
    fs.writeFileSync(path.join(dir, 'hosts'), '127.0.0.1 shop.test demo.shop.test\n10.0.0.5 far.shop.test\n');
    assert.deepEqual(projectDomains(dir, path.join(dir, 'hosts')).sort(), ['admin.shop.test', 'api.shop.test', 'app.shop.test', 'demo.shop.test', 'shop.test']);
    assert.deepEqual(await localDomains(['example.invalid']), [], 'names that do not point here are dropped');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
