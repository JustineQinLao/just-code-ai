import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { atomicJson } from './control-store';
import { ControlService } from './control-service';
import { startControlServer } from './control-server';

interface Info { pid: number; port: number; token: string }
function request(info: Info, endpoint: string, method = 'GET'): Promise<any> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: info.port, path: endpoint, method,
      headers: { authorization: `Bearer ${info.token}`, 'content-type': 'application/json' }, timeout: 3000 }, res => {
      let data = ''; res.on('data', b => data += b); res.on('end', () => { try { const v = JSON.parse(data); res.statusCode === 200 ? resolve(v) : reject(new Error(v.error ?? 'Service unavailable')); } catch { reject(new Error('Invalid service response')); } });
    });
    r.on('error', reject); r.on('timeout', () => r.destroy(new Error('Service did not respond.')));
    r.end(method === 'POST' ? '{}' : undefined);
  });
}
export function openBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true }); child.on('error', () => {}); child.unref();
}
export async function controlCli(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  const val = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const dir = path.resolve(val('--data-dir') ?? path.join(os.homedir(), '.justcode'));
  const file = path.join(dir, 'service.json'), lock = path.join(dir, 'service.lock');
  const read = (): Info | undefined => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; } };
  const info = read();
  if (cmd === 'status' || cmd === 'open' || cmd === 'stop') {
    if (!info) throw new Error('Local service is not running. Run just-code-ai start.');
    const health = await request(info, '/api/health'), busy: string[] = health.busy ?? [];
    if (cmd === 'status') { console.log(`JustCode running at http://127.0.0.1:${info.port} (PID ${info.pid})${busy.length ? `. Claude is working: ${busy.join(', ')}` : ''}`); return 0; }
    // Stopping ends what Claude is doing; say what, and stop only when asked again with --force.
    if (cmd === 'stop' && busy.length && !args.includes('--force')) throw new Error(`Claude is working (${busy.join(', ')}). Stopping JustCode would end it. Wait, or run stop --force.`);
    if (cmd === 'stop') { await request(info, '/api/stop', 'POST'); console.log('Stopping JustCode; active sprints will be paused.'); return 0; }
    const link = await request(info, '/api/link', 'POST'); console.log(link.url); if (!args.includes('--no-open')) openBrowser(link.url); return 0;
  }
  if (info && await request(info, '/api/health').then(() => true, () => false)) {
    console.log(`JustCode already running at http://127.0.0.1:${info.port}`); return 0;
  }
  const port = Number(val('--port') ?? 7979);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be between 1 and 65535.');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (cmd === 'start') {
    const log = fs.openSync(path.join(dir, 'service.log'), 'a', 0o600);
    const child = spawn(process.execPath, [process.argv[1], 'serve', '--data-dir', dir, '--port', String(port)], { detached: true, stdio: ['ignore', log, log] });
    fs.closeSync(log); child.unref();
    let failed: Error | undefined; child.on('error', e => failed = e);
    for (let n = 0; n < 50; n++) {
      if (failed) throw failed;
      await new Promise(r => setTimeout(r, 100)); const current = read();
      if (current && await request(current, '/api/health').then(() => true, () => false)) {
        console.log(`JustCode started at http://127.0.0.1:${current.port}`);
        const link = await request(current, '/api/link', 'POST'); console.log(link.url);
        if (!args.includes('--no-open')) openBrowser(link.url); return 0;
      }
    }
    throw new Error(`Service did not start. Inspect ${path.join(dir, 'service.log')}.`);
  }
  if (cmd !== 'serve') throw new Error('Unknown service command.');
  if (fs.existsSync(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8')); let alive = true;
    try { process.kill(pid, 0); } catch (e: any) { alive = e.code !== 'ESRCH'; }
    if (alive) throw new Error('A JustCode service already owns this data directory.');
    fs.unlinkSync(lock);
  }
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  let stopped = false;
  try {
    const service = new ControlService(dir); const token = randomBytes(32).toString('hex');
    const server = await startControlServer(service, port, path.join(__dirname, '..', 'media'), token, () => void stop());
    atomicJson(file, { pid: process.pid, port: server.port, token });
    const stop = async () => {
      if (stopped) return; stopped = true;
      await server.stop(); fs.rmSync(file, { force: true }); fs.rmSync(lock, { force: true });
      process.exit(0);
    };
    process.once('SIGINT', () => void stop()); process.once('SIGTERM', () => void stop());
    console.log(`JustCode listening on http://127.0.0.1:${server.port}. Use just-code-ai open for a sign-in link.`);
    return 0;
  } catch (e) { fs.rmSync(lock, { force: true }); throw e; }
}
