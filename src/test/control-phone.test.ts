import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { ControlService } from '../control-service';
import { startControlServer } from '../control-server';
import { findProjects } from '../control-folders';

function call(port: number, method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; cookie?: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, res => {
      let text = ''; res.on('data', c => text += c);
      res.on('end', () => { let json: any; try { json = JSON.parse(text); } catch { json = text; } resolve({ status: res.statusCode!, json, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }); });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

test('phone access: off by default, one-time QR link, own sessions, computer-only switch, off signs phones out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-phone-')), service = new ControlService(dir), bearer = 'b'.repeat(64);
  const server = await startControlServer(service, 0, path.join(__dirname, '..', '..', 'media'), bearer, undefined, { ips: () => ['127.0.0.1'] });
  const L = { authorization: `Bearer ${bearer}` };
  try {
    assert.equal((await call(server.port, 'POST', '/api/phone', { action: 'status' }, L)).json.on, false);
    assert.equal((await call(server.port, 'POST', '/api/phone', { action: 'on' }, { origin: `http://127.0.0.1:${server.port}` })).status, 401, 'needs a computer sign-in');
    const on = (await call(server.port, 'POST', '/api/phone', { action: 'on' }, L)).json;
    assert.equal(on.on, true); assert.match(on.qr, /<svg/);
    const u = new URL(on.url), port = Number(u.port), token = u.hash.split('=')[1], host = { host: u.host, origin: `http://${u.host}` };
    assert.notEqual(port, server.port);
    assert.equal((await call(port, 'GET', '/api/state', undefined, { host: u.host })).status, 401, 'no sign-in, no data');
    assert.equal((await call(port, 'GET', '/api/state', undefined, { ...L, host: u.host })).status, 401, 'the service token does not work over Wi-Fi');
    const boot = await call(port, 'POST', '/api/bootstrap', { token }, host);
    assert.equal(boot.status, 200); assert.match(boot.cookie!, /^jc_phone=/);
    assert.equal((await call(port, 'POST', '/api/bootstrap', { token }, host)).status, 401, 'the code works once');
    const phone = { ...host, cookie: boot.cookie! };
    assert.equal((await call(port, 'GET', '/api/state', undefined, phone)).status, 200);
    assert.equal((await call(port, 'GET', '/api/health', undefined, phone)).json.phone, true);
    assert.equal((await call(port, 'POST', '/api/phone', { action: 'off' }, phone)).status, 403, 'a phone cannot change phone access');
    assert.equal((await call(port, 'POST', '/api/pick-folder', {}, phone)).status, 403);
    assert.equal((await call(port, 'POST', '/api/stop', {}, phone)).status, 404);
    assert.equal((await call(port, 'GET', '/api/state', undefined, { host: `evil.test:${port}`, cookie: boot.cookie! })).status, 403, 'other host names are refused');
    assert.equal((await call(server.port, 'GET', '/api/state', undefined, { cookie: boot.cookie!.replace('jc_phone', 'jc_session') })).status, 401, 'a phone session is not a computer session');
    await call(server.port, 'POST', '/api/phone', { action: 'off' }, L);
    await assert.rejects(call(port, 'GET', '/api/state', undefined, phone), 'the Wi-Fi door is closed');
    const again = (await call(server.port, 'POST', '/api/phone', { action: 'on' }, L)).json, u2 = new URL(again.url);
    assert.equal((await call(Number(u2.port), 'GET', '/api/state', undefined, { host: u2.host, origin: `http://${u2.host}`, cookie: boot.cookie! })).status, 401, 'old phone sign-ins end when access turns off');
  } finally { await server.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('phone access turns itself off after its time is up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-phone-')), service = new ControlService(dir), bearer = 'c'.repeat(64);
  const server = await startControlServer(service, 0, path.join(__dirname, '..', '..', 'media'), bearer, undefined, { ips: () => ['127.0.0.1'], hours: 0.3 / 3600 });
  try {
    const L = { authorization: `Bearer ${bearer}` };
    assert.equal((await call(server.port, 'POST', '/api/phone', { action: 'on' }, L)).json.on, true);
    await new Promise(r => setTimeout(r, 600));
    assert.equal((await call(server.port, 'POST', '/api/phone', { action: 'status' }, L)).json.on, false);
  } finally { await server.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('add project suggestions find Git folders, skip registered ones and dependencies, JustCode projects first', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-home-'));
  try {
    const mk = (p: string, ...files: string[]) => { fs.mkdirSync(path.join(home, p), { recursive: true }); for (const f of files) fs.mkdirSync(path.join(home, p, f), { recursive: true }); };
    mk('code/alpha', '.git'); mk('code/beta', '.git', '.justcode'); mk('Desktop/work/gamma', '.git'); mk('code/alpha2/node_modules/dep', '.git'); mk('code/skipme', '.git');
    const skip = new Set([fs.realpathSync(path.join(home, 'code/skipme'))]);
    const names = findProjects(home, skip).map(x => x.name);
    assert.equal(names[0], 'beta');
    assert.deepEqual([...names].sort(), ['alpha', 'beta', 'gamma']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('phone access never takes over a port another program listens on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-phone-busy-')), service = new ControlService(dir), bearer = 'c'.repeat(64);
  const server = await startControlServer(service, 0, path.join(__dirname, '..', '..', 'media'), bearer, undefined, { ips: () => ['127.0.0.1'] });
  const other = http.createServer((_q, r) => r.end('other app'));
  await new Promise<void>((ok, bad) => { other.once('error', bad); other.listen(server.port + 1, '0.0.0.0', () => ok()); });
  try {
    const on = (await call(server.port, 'POST', '/api/phone', { action: 'on' }, { authorization: `Bearer ${bearer}` })).json;
    assert.notEqual(Number(new URL(on.url).port), server.port + 1, 'a busy port is skipped');
  } finally { other.close(); await server.stop(); service.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('phone door refuses computer-only commands (add, remove, move, cleanup, Allow everything) but still answers and controls work', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jc-phone-')), service = new ControlService(dir), bearer = 'd'.repeat(64);
  const server = await startControlServer(service, 0, path.join(__dirname, '..', '..', 'media'), bearer, undefined, { ips: () => ['127.0.0.1'] });
  try {
    const L = { authorization: `Bearer ${bearer}` };
    const u = new URL((await call(server.port, 'POST', '/api/phone', { action: 'on' }, L)).json.url), host = { host: u.host, origin: `http://${u.host}` };
    const boot = await call(Number(u.port), 'POST', '/api/bootstrap', { token: u.hash.split('=')[1] }, host);
    const phone = { ...host, cookie: boot.cookie! }, cmd = (type: string, payload: unknown = {}, h: Record<string, string> = phone, port = Number(u.port)) =>
      call(port, 'POST', '/api/command', { commandId: `cmd-${Math.random().toString(36).slice(2, 12)}`, type, projectId: 'x', payload }, h);
    for (const t of ['project.add', 'project.remove', 'project.relocate', 'project.cleanup']) {
      const r = await cmd(t); assert.equal(r.status, 403, t); assert.match(r.json.error, /computer/i);
    }
    assert.equal((await cmd('project.permission', { mode: 'auto' })).status, 403, 'Allow everything is set on the computer');
    assert.notEqual((await cmd('project.permission', { mode: 'ask' })).status, 403, 'a phone may make a project stricter');
    assert.notEqual((await cmd('sprint.answer')).status, 403, 'answers still work from a phone');
    assert.notEqual((await cmd('project.add', {}, L, server.port)).status, 403, 'the computer is not limited');
  } finally { await server.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
