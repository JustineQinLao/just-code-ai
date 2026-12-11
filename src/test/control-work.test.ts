import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';
import { ControlService } from '../control-service';
import { uid } from '../control-store';
import { AgentSession } from '../control-runtime';
import { lastBlock } from '../control-work';
import { runPlans, composePorts, projectDomains } from '../control-run';
import { localDomains, chatGuard, linkSettings, portHolder } from '../control-work';
import { SessionOptions, Answer } from '../session';
import * as g from '../git';

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-work-test-')), root = path.join(dir, 'repo'); fs.mkdirSync(root);
  await g.git(root, ['init', '-b', 'main']); await g.git(root, ['config', 'user.name', 'Test']); await g.git(root, ['config', 'user.email', 'test@example.test']);
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture\n'); await g.git(root, ['add', '.']); await g.git(root, ['commit', '-qm', 'initial']);
  return { dir, root, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
// Edits a file when the prompt says "edit"; otherwise only answers.
const prompts: string[] = [], appends: string[] = [], opts: SessionOptions[] = [];
class FakeSession extends EventEmitter implements AgentSession {
  steps = []; asks = new Map(); context = 100; open = true;
  constructor(readonly options: SessionOptions) { super(); }
  async start(prompt = '') {
    prompts.push(prompt); appends.push(this.options.append ?? ''); opts.push(this.options);
    if (!this.options.readOnly && /edit/.test(prompt)) fs.writeFileSync(path.join(this.options.cwd, 'change.txt'), prompt.slice(-40));
    const text = /make a sprint/.test(prompt) ? 'Added it.\n```justcode-sprint\n{"name":"Price tiers","goal":"Add price tiers","tasks":[{"title":"Tier table","acceptance":"table exists"},"Tier page"]}\n```'
      : /big/.test(prompt) && !/approved the plan/.test(prompt) ? 'Plan:\n```justcode-plan\n["Step one","Step two"]\n```' : 'Changed the file.';
    setImmediate(() => this.emit('turn', { ok: true, text, sessionId: this.options.sessionId }));
  }
  close() { this.open = false; setImmediate(() => this.emit('exit')); }
  kill() { this.open = false; this.emit('exit'); }
  answer(_a: Answer) { return true; }
  async listCommands() { return [{ name: 'review', description: 'Review the code' }, { name: 'my-skill', description: 'From the project', argumentHint: '<file>' }]; }
}
const deps = { makeSession: (o: SessionOptions) => new FakeSession(o), bin: () => '/bin/true', sessionExists: () => true };
const waitFor = async (ok: () => boolean, ms = 15000) => { const t = Date.now(); while (!ok()) { if (Date.now() - t > ms) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 25)); } };
const cmd = (s: ControlService, type: string, projectId?: string, payload: Record<string, unknown> = {}) => s.command({ commandId: uid(), type, projectId, payload });

test('quick request: Claude fixes it in the project folder itself (no copy, no branch, no commit); Undo puts exactly those files back', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    p.checks = 'node -e "process.exit(0)"';
    // The user's own unsaved work and staging area must survive Claude's change and its undo.
    fs.writeFileSync(path.join(f.root, 'mine.txt'), 'my edit\n'); await g.git(f.root, ['add', 'mine.txt']);
    const start = await g.git(f.root, ['rev-parse', 'HEAD']), staged = await g.git(f.root, ['diff', '--cached', '--name-only']);
    await cmd(s, 'talk.send', id, { text: 'please edit the readme' });
    await waitFor(() => p.talk.messages.some(m => m.role !== 'user'));
    const job = p.jobs[0];
    assert.equal(job?.state, 'applied', JSON.stringify(p.talk.messages.slice(-1)));
    assert.equal(job.direct, true);
    assert.ok(fs.existsSync(path.join(f.root, 'change.txt')), 'changed right in the folder');
    assert.equal(fs.existsSync(path.join(f.root, '.justcode', 'work')), false, 'no second copy of the project');
    assert.equal(await g.git(f.root, ['rev-parse', 'HEAD']), start, 'nothing committed');
    assert.equal(await g.git(f.root, ['diff', '--cached', '--name-only']), staged, 'staging area untouched');
    assert.deepEqual(job.files?.map(x => x.file), ['change.txt']);
    assert.ok(job.checks?.every(c => c.ok));
    assert.match(((await cmd(s, 'job.diff', id, { jobId: job.id })) as any).text, /change\.txt/);
    await cmd(s, 'job.undo', id, { jobId: job.id });
    assert.equal(job.state, 'undone');
    assert.equal(fs.existsSync(path.join(f.root, 'change.txt')), false, 'undo puts the folder back');
    assert.equal(fs.readFileSync(path.join(f.root, 'mine.txt'), 'utf8'), 'my edit\n', 'your own edits stay');
    await cmd(s, 'job.restore', id, { jobId: job.id });
    assert.ok(fs.existsSync(path.join(f.root, 'change.txt')), 'bring it back');
    fs.writeFileSync(path.join(f.root, 'change.txt'), 'edited by me later');
    await assert.rejects(cmd(s, 'job.undo', id, { jobId: job.id }), /changed since/, 'undo never overwrites later edits');
    assert.equal(fs.readFileSync(path.join(f.root, 'change.txt'), 'utf8'), 'edited by me later');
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

test('a failing check is shown on a quick change; it stays in the folder for Claude or you to fix', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    p.checks = 'node -e "process.exit(1)"';
    await cmd(s, 'talk.send', id, { text: 'edit something' });
    await waitFor(() => p.talk.messages.length === 2);
    const job = p.jobs[0];
    assert.equal(job.state, 'applied'); assert.equal(job.checks?.[0].ok, false);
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

test('run app names what holds a busy port; only an old copy from this project can be stopped, with one click', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps), other = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-other-'));
  const serve = (port: number) => `require('http').createServer((q,r)=>r.end('ok')).listen(${port},'127.0.0.1',()=>console.log('Local: http://localhost:${port}/'))`;
  const old = spawn(process.execPath, ['-e', serve(5391)], { cwd: f.root, stdio: 'ignore' });
  const stranger = spawn(process.execPath, ['-e', serve(5392)], { cwd: other, stdio: 'ignore' });
  try {
    fs.writeFileSync(path.join(f.root, 'server.js'), serve(5391));
    fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.js' } }));
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId;
    await new Promise(r => setTimeout(r, 500));
    await cmd(s, 'app.start', id);
    await waitFor(() => !!s.work.apps.get(id)?.busy);
    const busy = s.work.apps.get(id)!.busy!;
    assert.equal(s.work.apps.get(id)!.state, 'failed');
    assert.deepEqual([busy.port, busy.pid, busy.mine], [5391, old.pid, true]);
    assert.match(busy.cmd, /node/);
    await cmd(s, 'app.free', id);
    await waitFor(() => s.work.apps.get(id)?.state === 'running');
    assert.notEqual(old.exitCode ?? old.signalCode, null, 'the old copy was stopped');
    await cmd(s, 'app.stop', id);
    // Something from elsewhere on the port: it is named, never stopped.
    fs.writeFileSync(path.join(f.root, 'server.js'), serve(5392));
    await cmd(s, 'app.start', id);
    await waitFor(() => !!s.work.apps.get(id)?.busy);
    assert.deepEqual([s.work.apps.get(id)!.busy!.pid, s.work.apps.get(id)!.busy!.mine], [stranger.pid, false]);
    await assert.rejects(cmd(s, 'app.free', id), /not from this project/);
    assert.equal(stranger.exitCode, null, 'the other program keeps running');
  } finally { old.kill('SIGKILL'); stranger.kill('SIGKILL'); await s.close(); f.clean(); fs.rmSync(other, { recursive: true, force: true }); }
});

test('run app shows an app that already runs from this project instead of starting a second copy, and can stop it', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps), other = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-other-'));
  const script = `PORT=5393 node -e "require('http').createServer((q,r)=>r.end('ok')).listen(process.env.PORT)"`;
  fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ scripts: { dev: script } }));
  const old = spawn(process.execPath, ['-e', "require('http').createServer((q,r)=>r.end('ok')).listen(5393)"], { cwd: f.root, stdio: 'ignore' });
  try {
    assert.deepEqual(runPlans(f.root)[0].parts[0].ports, [5393]);
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId;
    for (let i = 0; i < 200 && !(await portHolder(5393, f.root)); i++) await new Promise(r => setTimeout(r, 50));
    await cmd(s, 'app.start', id);
    const run = s.work.apps.get(id)!;
    assert.deepEqual([run.state, run.procs.length, run.found?.pids], ['running', 0, [old.pid]], 'found, nothing new started');
    await waitFor(() => run.urls.some(u => u.url === 'http://localhost:5393/'));
    assert.equal((s.snapshot() as any).work.apps[id].found, true);
    await cmd(s, 'app.stop', id);
    await waitFor(() => old.exitCode !== null || old.signalCode !== null);
    await cmd(s, 'app.check', id);
    assert.equal(s.work.apps.get(id)!.state, 'stopped', 'nothing runs any more');
    assert.deepEqual((s.snapshot() as any).work.appChecks[id].taken, [], 'nothing in the way');
    // A program from elsewhere on the app's port: named before Run app is pressed, never taken for the app.
    const stranger = spawn(process.execPath, ['-e', "require('http').createServer((q,r)=>r.end('ok')).listen(5393)"], { cwd: other, stdio: 'ignore' });
    try {
      for (let i = 0; i < 200 && !(await portHolder(5393, f.root)); i++) await new Promise(r => setTimeout(r, 50));
      await cmd(s, 'app.check', id);
      assert.equal(s.work.apps.get(id)!.state, 'stopped');
      const taken = (s.snapshot() as any).work.appChecks[id].taken;
      assert.deepEqual(taken.map((x: any) => [x.plan, x.port]), [['local', 5393]]);
      assert.match(taken[0].by, new RegExp(`node \\(process ${stranger.pid}\\)`));
    } finally { stranger.kill('SIGKILL'); }
  } finally { old.kill('SIGKILL'); await s.close(); f.clean(); fs.rmSync(other, { recursive: true, force: true }); }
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
    o = await turn(4); assert.ok(o.allowed.includes('Bash')); assert.equal(o.approveAll, true, 'allow everything approves every tool, MCP included');
    assert.match(o.guard!('Bash', { command: 'git push' }) ?? '', /JustCode owns Git/, 'git stays blocked');
    await cmd(s, 'project.permission', id, { mode: 'read' });
    const jobs = p.jobs.length;
    o = await turn(6); assert.equal(o.readOnly, true); assert.ok(o.tools!.includes('Read') && !o.tools!.some(t => ['Write', 'Edit', 'Bash'].includes(t)));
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
    assert.deepEqual(b[0].parts[0].names, { 8061: 'backend', 4300: 'web', 9000: 'web' }, 'ports are named after their service');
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
    assert.deepEqual(s.work.apps.get(id)!.waiting, [], 'every expected port answered');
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

test('chat cannot start or stop apps, containers or processes; reading and tests still work', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-guard-'));
  try {
    const guard = chatGuard(dir, dir, false);
    for (const c of ['docker compose up -d', 'docker compose -f docker-compose.yml up --build', 'docker stop viajeapp-db-1', 'docker-compose down', 'podman run x', 'docker compose exec -d backend celery worker', 'docker compose run backend pytest', 'docker run -d --rm nginx', 'npm run dev', 'npm start', 'yarn dev', 'python manage.py runserver', 'pkill node', 'lsof -ti :80 | xargs kill', 'kill 1234', 'uvicorn main:app'])
      assert.match(guard('Bash', { command: c }) ?? '', /Run app/, c);
    for (const c of ['docker ps', 'docker compose logs backend', 'npm test', 'npm run test', 'python manage.py test', 'git status --short', 'docker compose exec backend python manage.py test', 'docker compose exec -T backend pytest -q', 'docker exec aqua-rush-final-backend-1 pytest', 'docker compose run --rm backend pytest'])
      assert.equal(guard('Bash', { command: c }), undefined, c);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a big job worktree links the real .env files instead of copying them, and never turns them into a change', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    fs.writeFileSync(path.join(f.root, '.gitignore'), '.env\n'); fs.mkdirSync(path.join(f.root, 'backend'));
    fs.writeFileSync(path.join(f.root, 'backend', '.env.example'), 'A=\n');
    await g.git(f.root, ['add', '.']); await g.git(f.root, ['commit', '-qm', 'ignore env']);
    fs.writeFileSync(path.join(f.root, '.env'), 'SECRET=1\n'); fs.writeFileSync(path.join(f.root, 'backend', '.env'), 'DB=x\n');
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    p.checks = 'node -e "process.exit(0)"';
    await cmd(s, 'talk.send', id, { text: 'Start. edit (big)', big: true });
    await waitFor(() => p.talk.messages.length === 2);
    const wt = path.join(p.root, '.justcode', 'work');
    assert.equal(fs.readlinkSync(path.join(wt, '.env')), path.join(p.root, '.env'));
    assert.equal(fs.readFileSync(path.join(wt, 'backend', '.env'), 'utf8'), 'DB=x\n', 'linked, so it reads the real file');
    assert.equal(fs.lstatSync(path.join(wt, 'backend', '.env.example')).isSymbolicLink(), false, 'tracked files stay as committed');
    assert.deepEqual(p.jobs[0].files?.map(x => x.file), ['change.txt']);
    fs.writeFileSync(path.join(f.root, '.env'), 'SECRET=2\n');
    assert.equal(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'SECRET=2\n', 'always current');
    assert.match(chatGuard(p.root, wt, false)('Write', { file_path: path.join(wt, '.env'), content: 'x' }) ?? '', /outside|may not be changed/, 'edits through the link are refused');
    linkSettings(p.root, wt);
  } finally { await s.close(); f.clean(); }
});

test('the snapshot shows each project current branch', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId;
    s.snapshot();
    await waitFor(() => (s.snapshot().projects.find(p => p.id === id) as any).branch === 'main');
  } finally { await s.close(); f.clean(); }
});

test('slash commands: the / menu lists Claude Code commands without a model request, chats load the user setup, /clear starts fresh', async () => {
  const f = await fixture(), seen: SessionOptions[] = [];
  const s = new ControlService(path.join(f.dir, 'state'), { ...deps, makeSession: (o: SessionOptions) => { seen.push(o); return new FakeSession(o); } });
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    const r = (await cmd(s, 'talk.commands', id)) as any;
    assert.deepEqual(r.commands.map((c: any) => c.name), ['review', 'my-skill']);
    assert.deepEqual(seen[0].tools, ['Read', 'Skill'], 'listing commands opens a session without a task');
    await cmd(s, 'talk.send', id, { text: '/review' });
    await waitFor(() => p.talk.messages.length === 2);
    const o = seen[seen.length - 1];
    assert.equal(o.personal, true); assert.equal(o.isolatedSettings, false);
    assert.equal(o.tools, undefined, 'quick chat gets every tool, plugin and MCP server, like the Claude Code terminal');
    assert.equal(o.guard!('Skill', { skill: 'review' }), undefined, 'the guard lets skills through');
    const sid = p.talk.sessionId; assert.ok(sid);
    await cmd(s, 'talk.send', id, { text: '/clear' });
    assert.equal(p.talk.sessionId, undefined, 'next message starts a fresh conversation');
    assert.equal(p.talk.messages.length, 0, '/clear leaves a blank chat');
    const old = p.talk.past![0]; assert.ok(old.messages.length > 0 && old.sessionId, 'the old chat is in the history');
    const listed = (s.snapshot().projects.find((x: any) => x.id === id) as any).talk.past; assert.deepEqual(listed.map((c: any) => [c.id, c.count]), [[old.id, old.messages.length]], 'the page gets the history list');
    await cmd(s, 'talk.open', id, { chatId: old.id });
    assert.equal(p.talk.sessionId, old.sessionId, 'opening a past chat resumes its session');
    assert.equal(p.talk.past!.length, 0, 'an empty current chat is not kept in the history');
  } finally { await s.close(); f.clean(); }
});

test('asking the quick chat for a sprint adds it to the board as a draft; nothing runs or changes', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    await cmd(s, 'talk.send', id, { text: 'make a sprint for price tiers' });
    await waitFor(() => p.talk.messages.some(m => m.role !== 'user'));
    const m = p.talk.messages.find(x => x.role === 'assistant')!;
    assert.equal(p.sprints.length, 1); const sp = p.sprints[0];
    assert.equal(m.sprintId, sp.id, 'the reply links to the new sprint');
    assert.deepEqual([sp.name, sp.goal, sp.state, sp.target], ['Price tiers', 'Add price tiers', 'draft', 'main']);
    assert.deepEqual(sp.tasks.map(t => [t.title, t.acceptance]), [['Tier table', 'table exists'], ['Tier page', 'Tier page']]);
    assert.equal(p.jobs.length, 0, 'no files changed');
    assert.match(appends[prompts.findIndex(x => /make a sprint/.test(x))] ?? '', /justcode-sprint/, 'the chat is told how to add a sprint');
  } finally { await s.close(); f.clean(); }
});

test('the /jc:sprint skill ships in the project .justcode folder and loads in quick chats and the / menu', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    await cmd(s, 'talk.send', id, { text: '/jc:sprint add price tiers' });
    await waitFor(() => p.talk.messages.some(m => m.role !== 'user'));
    const dir = path.join(p.root, '.justcode', 'center-plugin');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'jc');
    const skill = fs.readFileSync(path.join(dir, 'skills', 'sprint', 'SKILL.md'), 'utf8');
    assert.match(skill, /^---\nname: sprint\n/); assert.match(skill, /justcode-sprint/); assert.match(skill, /\$ARGUMENTS/);
    const chat = opts.filter(o => o.cwd === p.root && o.label === p.name).pop()!;
    assert.deepEqual(chat.plugins, [dir], 'quick chat loads the skill');
    p.commands = undefined; await cmd(s, 'talk.commands', id);
    assert.deepEqual(opts[opts.length - 1].plugins, [dir], 'the / menu lists it');
    assert.equal(await g.git(f.root, ['status', '--porcelain']), '', 'nothing outside .justcode/ (which Git ignores) is added');
  } finally { await s.close(); f.clean(); }
});

test('the / menu refreshes when the Claude setup changes (a plugin installed), not only after 6 hours', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps), home = process.env.HOME;
  const fakeHome = path.join(f.dir, 'home'); fs.mkdirSync(path.join(fakeHome, '.claude', 'plugins'), { recursive: true }); process.env.HOME = fakeHome;
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    s.store.data.modelListAt = Date.now(); p.commands = { at: Date.now() - 60_000, list: [{ name: 'jc:sprint', description: 'x' }, { name: 'old', description: 'cached' }] };
    assert.deepEqual(((await cmd(s, 'talk.commands', id)) as any).commands.map((c: any) => c.name), ['jc:sprint', 'old'], 'unchanged setup: cached list');
    fs.writeFileSync(path.join(fakeHome, '.claude', 'plugins', 'installed_plugins.json'), '{}');
    assert.deepEqual(((await cmd(s, 'talk.commands', id)) as any).commands.map((c: any) => c.name), ['review', 'my-skill'], 'plugin installed after the list was made: fresh list');
  } finally { process.env.HOME = home; await s.close(); f.clean(); }
});

test('the snapshot tells the page how full the quick chat context is', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    p.talk.contextTokens = 34_000;
    assert.equal(s.snapshot().projects.find(x => x.id === id)!.talk.contextTokens, 34_000);
  } finally { await s.close(); f.clean(); }
});

test('a big quick chat keeps its session like Claude Code (which compacts by itself); /compact goes to Claude', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    p.talk.sessionId = 'kept'; p.talk.contextTokens = 150_000;
    await cmd(s, 'talk.send', id, { text: '/compact' });
    await waitFor(() => p.talk.messages.some(m => m.role !== 'user'));
    const o = opts.filter(x => x.label === p.name).pop()!;
    assert.deepEqual([o.sessionId, o.resume], ['kept', true], 'same session, resumed');
    assert.equal(prompts[prompts.length - 1], '/compact', 'Claude Code handles /compact itself');
    assert.ok(p.talk.messages.some(m => m.role === 'assistant'), 'a reply is shown');
  } finally { await s.close(); f.clean(); }
});

test('the chat model can be changed from the chat; the next message uses it in the same session', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    p.talk.sessionId = 'same';
    await cmd(s, 'project.model', id, { model: 'opus' });
    await assert.rejects(cmd(s, 'project.model', id, { model: 'bad model' }), /model/i);
    await cmd(s, 'talk.send', id, { text: 'hello' });
    await waitFor(() => p.talk.messages.some(m => m.role !== 'user'));
    const o = opts.filter(x => x.label === p.name).pop()!;
    assert.deepEqual([o.model, o.sessionId, o.resume], ['opus', 'same', true]);
  } finally { await s.close(); f.clean(); }
});

test('clean up old JustCode files: preview, then delete the old board, its worktrees and merged branches; keep what the center uses', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id), jc = path.join(p.root, '.justcode');
    await g.exclude(p.root, false); fs.mkdirSync(jc, { recursive: true });
    for (const x of ['board.json', 'audit.jsonl', 'policy.json', 'progress.md']) fs.writeFileSync(path.join(jc, x), 'old');
    for (const d of ['plugin/skills', 'graphify-out', 'center-plugin', 'sprints/a', 'work']) fs.mkdirSync(path.join(jc, d), { recursive: true });
    fs.writeFileSync(path.join(jc, 'runner.lock'), '1');
    await g.git(p.root, ['branch', 'jc/old-merged']);
    await g.git(p.root, ['worktree', 'add', '-q', '-b', 'jc/old-open', path.join(jc, 'worktrees', 't1')]);
    fs.writeFileSync(path.join(jc, 'worktrees', 't1', 'x.txt'), 'x'); await g.git(path.join(jc, 'worktrees', 't1'), ['add', '.']); await g.git(path.join(jc, 'worktrees', 't1'), ['commit', '-qm', 'unmerged']);
    await g.git(p.root, ['branch', 'jc/control-keep']); await g.git(p.root, ['branch', 'jc/job-keep']);
    const pre = (await cmd(s, 'project.cleanup.preview', id)) as any;
    assert.deepEqual(pre.files.map((x: any) => x.name).sort(), ['audit.jsonl', 'board.json', 'graphify-out', 'plugin', 'policy.json', 'progress.md', 'worktrees']);
    assert.deepEqual([pre.merged, pre.unmerged], [['jc/old-merged'], ['jc/old-open']]);
    await cmd(s, 'project.cleanup', id, {});
    assert.deepEqual(fs.readdirSync(jc).sort(), ['center-plugin', 'runner.lock', 'sprints', 'work']);
    const branches = (await g.git(p.root, ['branch', '--list', 'jc/*', '--format=%(refname:short)'])).split('\n').sort();
    assert.deepEqual(branches, ['jc/control-keep', 'jc/job-keep', 'jc/old-open'], 'unmerged work kept unless asked');
    await cmd(s, 'project.cleanup', id, { unmerged: true });
    assert.equal(await g.git(p.root, ['branch', '--list', 'jc/old-open']), '');
    assert.equal(fs.readFileSync(path.join(jc, 'runner.lock'), 'utf8'), '1');
  } finally { await s.close(); f.clean(); }
});

test('@ in the chat lists the project files: tracked and new, never ignored ones or .justcode', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId;
    fs.mkdirSync(path.join(f.root, 'src')); fs.writeFileSync(path.join(f.root, 'src', 'app.ts'), 'x');
    fs.writeFileSync(path.join(f.root, '.gitignore'), 'secret.log\n'); fs.writeFileSync(path.join(f.root, 'secret.log'), 'x');
    fs.mkdirSync(path.join(f.root, '.justcode'), { recursive: true }); fs.writeFileSync(path.join(f.root, '.justcode', 'board.json'), '{}');
    const files = ((await cmd(s, 'project.files', id)) as any).files as string[];
    assert.deepEqual(files.sort(), ['.gitignore', 'README.md', 'src/app.ts']);
  } finally { await s.close(); f.clean(); }
});

test('background work keeps the chat session open, shows in the view, and posts its result when it finishes', async () => {
  const f = await fixture();
  let fake: any;
  class BgSession extends FakeSession {
    tasks = [{ name: 'local_bash', description: 'Run backend tests', started: Date.now() }];
    agents = new Map([['main', { id: 'main' }], ['t1', { id: 't1', name: 'local_bash', description: 'Run backend tests', status: 'running', tools: 0, tokens: 0, ms: 0, started: Date.now() }]]) as any;
    background() { return this.tasks; }
    async start(_prompt = '') { fake = this; setImmediate(() => this.emit('turn', { ok: true, text: 'Tests are running in the background.', sessionId: this.options.sessionId })); }
  }
  const s = new ControlService(path.join(f.dir, 'state'), { ...deps, makeSession: (o: SessionOptions) => new BgSession(o) });
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId, p = s.store.project(id);
    await cmd(s, 'talk.send', id, { text: 'what is the test status?' });
    await waitFor(() => p.talk.messages.some(m => m.role === 'assistant'));
    const key = `${id}:talk`;
    await waitFor(() => s.work.bg.has(key));
    assert.equal(fake.open, true, 'session not closed while tests run');
    assert.deepEqual((s.work.view() as any).background.map((b: any) => b.tasks[0].description), ['Run backend tests']);
    assert.deepEqual((s.work.view() as any).background[0].agents.map((x: any) => [x.name, x.status]), [['local_bash', 'running']], 'the agents list shows it, not the main thread');
    await assert.rejects(cmd(s, 'talk.send', id, { text: 'another' }), /background/);
    fake.tasks = []; fake.emit('turn', { ok: true, text: '470 tests passed.', sessionId: fake.options.sessionId });
    await waitFor(() => p.talk.messages.some(m => m.text === '470 tests passed.'));
    await waitFor(() => !s.work.bg.has(key));
    assert.equal(fake.open, false, 'closed after the background work finished');
  } finally { await s.close(); f.clean(); }
});

test('busy names what Claude is doing, so stop can refuse instead of ending it', async () => {
  const f = await fixture(), s = new ControlService(path.join(f.dir, 'state'), deps);
  try {
    const id = ((await cmd(s, 'project.add', undefined, { root: f.root })) as any).projectId;
    assert.deepEqual(s.busy(), []);
    s.work.live.set(`${id}:talk`, {} as any);
    assert.deepEqual(s.busy(), [`${s.store.project(id).name} chat`]);
    s.work.live.delete(`${id}:talk`);
  } finally { await s.close(); f.clean(); }
});
