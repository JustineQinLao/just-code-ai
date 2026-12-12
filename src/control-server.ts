import * as http from 'http';
import * as net from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes, timingSafeEqual } from 'crypto';
import { ControlService } from './control-service';
import { qrSvg } from './phone';
import { pickFolder } from './control-folders';

const secret = () => randomBytes(32).toString('hex');
const equal = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export const lanIps = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i!.address);
export interface ControlServer { port: number; link(): string; stop(): Promise<void> }
export interface PhoneOptions { hours?: number; linkMs?: number; ips?: () => string[] }

// Commands a phone cannot send: they add, remove or move projects, delete files, or switch on Allow everything.
const computerOnly = new Set(['project.add', 'project.remove', 'project.relocate', 'project.cleanup']);
// One door per audience. "local" listens on 127.0.0.1 only. "phone" listens on the Wi-Fi address only while
// phone access is on: it has its own one-time links and sessions, and turning it off signs every phone out.
// How to get a fresh sign-in link on this computer: the installed command when it is on PATH, otherwise this CLI by its path.
export function openCommand(script = process.argv[1] ?? '', pathEnv = process.env.PATH ?? '') {
  const onPath = pathEnv.split(path.delimiter).some(d => d && fs.existsSync(path.join(d, 'just-code-ai')));
  return onPath || !/cli\.js$/.test(script) ? 'just-code-ai open' : `node "${script}" open`;
}
interface Door { name: 'local' | 'phone'; sessions: Map<string, number>; links: Map<string, number>; clients: Set<http.ServerResponse>; hosts: () => string[]; cookie: string }

export async function startControlServer(service: ControlService, port: number, media: string, bearer: string, onShutdown?: () => void, phoneOpts: PhoneOptions = {}): Promise<ControlServer> {
  let actualPort = port, stopping = false;
  const local: Door = { name: 'local', sessions: new Map(), links: new Map(), clients: new Set(), hosts: () => [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`], cookie: 'jc_session' };
  let phone: { door: Door; server: http.Server; port: number; ip: string; until: number; timer: NodeJS.Timeout } | undefined;
  const ips = phoneOpts.ips ?? lanIps;
  const link = () => { const token = secret(); local.links.set(token, Date.now() + 60_000); return `http://127.0.0.1:${actualPort}/#connect=${token}`; };
  const send = (res: http.ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data));
  };
  const doors = () => phone ? [local, phone.door] : [local];
  let pending: NodeJS.Timeout | undefined;
  const changed = () => {
    if (pending || stopping || !doors().some(d => d.clients.size)) return;
    pending = setTimeout(() => {
      pending = undefined;
      const packet = `id: ${service.store.data.revision}\ndata: ${JSON.stringify(service.snapshot())}\n\n`;
      for (const d of doors()) for (const res of d.clients) { if (res.writableLength > 4_000_000) { d.clients.delete(res); res.end(); continue; } res.write(packet); }
    }, 120);
  };
  service.store.events.on('change', changed);
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const d of doors()) {
      for (const [token, expiry] of d.sessions) if (expiry < now) d.sessions.delete(token);
      for (const [token, expiry] of d.links) if (expiry < now) d.links.delete(token);
      for (const res of d.clients) res.write(': keepalive\n\n');
    }
  }, 15_000);

  const phoneLink = () => {
    if (!phone) throw new Error('Phone access is off.');
    const token = secret(); phone.door.links.set(token, Math.min(phone.until, Date.now() + (phoneOpts.linkMs ?? 10 * 60_000)));
    return `http://${phone.ip}:${phone.port}/#connect=${token}`;
  };
  const phoneStatus = (fresh = false) => {
    if (!phone) return { on: false, ips: ips() };
    const url = fresh ? phoneLink() : undefined;
    return { on: true, until: phone.until, address: `http://${phone.ip}:${phone.port}`, phones: phone.door.sessions.size, ...(url ? { url, qr: qrSvg(url) } : {}) };
  };
  async function phoneOff() {
    if (!phone) return;
    const p = phone; phone = undefined; clearTimeout(p.timer);
    for (const res of p.door.clients) res.end();
    p.door.clients.clear(); p.door.sessions.clear(); p.door.links.clear();
    await new Promise<void>(r => { p.server.close(() => r()); p.server.closeAllConnections(); });
  }
  async function phoneOn() {
    if (phone) return;
    const ip = ips()[0]; if (!ip) throw new Error('No Wi-Fi or network connection found. Connect this computer to Wi-Fi first.');
    const door: Door = { name: 'phone', sessions: new Map(), links: new Map(), clients: new Set(), hosts: () => phone ? [`${phone.ip}:${phone.port}`] : [], cookie: 'jc_phone' };
    const server = http.createServer(handler(door));
    const listen = (p: number) => new Promise<number>((resolve, reject) => { server.once('error', reject); server.listen(p, ip, () => { server.off('error', reject); resolve((server.address() as import('net').AddressInfo).port); }); });
    // The next port is easy to remember, but only when nothing else listens on it on any address: a bind to one IP
    // would quietly take that IP's traffic from a program listening on all of them.
    const free = (p: number) => new Promise<boolean>(ok => { const t = net.createServer(); t.once('error', () => ok(false)); t.listen(p, '0.0.0.0', () => t.close(() => ok(true))); });
    const lanPort = await free(actualPort + 1) ? await listen(actualPort + 1).catch(() => listen(0)) : await listen(0);
    const until = Date.now() + (phoneOpts.hours ?? 8) * 3_600_000;
    phone = { door, server, port: lanPort, ip, until, timer: setTimeout(() => void phoneOff(), until - Date.now()) };
  }

  const files: Record<string, [string, string]> = {
    '/': ['control.html', 'text/html'], '/control.js': ['control.js', 'text/javascript'], '/inbox.js': ['inbox.js', 'text/javascript'],
    '/control.css': ['control.css', 'text/css'], '/icon.svg': ['icon.svg', 'image/svg+xml'],
  };
  function handler(door: Door) {
    return async (req: http.IncomingMessage, res: http.ServerResponse) => {
      const host = req.headers.host;
      if (!host || !door.hosts().includes(host) || (req.headers.origin && req.headers.origin !== `http://${host}`)) { res.writeHead(403); res.end(); return; }
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-src http: https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      const url = new URL(req.url ?? '/', `http://${host}`);
      // The service's own bearer token is for the CLI on this computer only.
      const trusted = door.name === 'local' && typeof req.headers.authorization === 'string' && equal(req.headers.authorization, `Bearer ${bearer}`);
      const cookie = new RegExp(`(?:^|;\\s*)${door.cookie}=([a-f0-9]{64})(?:;|$)`).exec(req.headers.cookie ?? '')?.[1];
      const authenticated = trusted || !!cookie && (door.sessions.get(cookie) ?? 0) > Date.now();
      // Signed out: the computer gets the exact command that makes a fresh link (the CLI may not be on PATH).
      const denied = () => send(res, 401, door.name === 'phone' ? { error: 'Scan the QR code on your computer to sign in.' } : { error: 'Your sign-in ended, for example because JustCode restarted.', command: openCommand() });
      try {
        if (req.method === 'GET' && files[url.pathname]) {
          const [file, type] = files[url.pathname]; res.setHeader('content-type', `${type}; charset=utf-8`);
          res.end(fs.readFileSync(path.join(media, file))); return;
        }
        if (req.method === 'GET' && url.pathname === '/api/health') {
          if (!authenticated) return denied();
          return send(res, 200, { service: 'justcode-control', pid: process.pid, version: 1, phone: door.name === 'phone', busy: service.busy() });
        }
        if (req.method === 'POST') {
          if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'JSON required.' });
          if (!trusted && req.headers.origin !== `http://${host}`) return send(res, 403, { error: 'Same-origin request required.' });
          const chunks: Buffer[] = []; let size = 0;
          for await (const chunk of req) { size += chunk.length; if (size > (!authenticated ? 1_000_000 : url.pathname === '/api/command' ? 36_000_000 : 2_000_000)) { send(res, 413, { error: 'Request too large.' }); return; } chunks.push(Buffer.from(chunk)); }
          let body: any; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'Invalid JSON.' }); }
          if (url.pathname === '/api/bootstrap') {
            const token = typeof body?.token === 'string' ? body.token : '';
            const expiry = door.links.get(token) ?? 0;
            if (expiry < Date.now()) return send(res, 401, { error: door.name === 'phone' ? 'This phone link expired. Show a new QR code on your computer.' : 'Sign-in link expired.', command: openCommand() });
            door.links.delete(token); const session = secret();
            const until = door.name === 'phone' ? phone!.until : Date.now() + 12 * 3_600_000;
            door.sessions.set(session, until);
            res.setHeader('set-cookie', `${door.cookie}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.max(1, Math.floor((until - Date.now()) / 1000))}`);
            return send(res, 200, { ok: true });
          }
          if (!authenticated) return denied();
          if (url.pathname === '/api/link' && trusted) return send(res, 200, { url: link() });
          if (url.pathname === '/api/stop' && trusted) { send(res, 200, { ok: true }); setImmediate(() => onShutdown?.()); return; }
          if (url.pathname === '/api/pick-folder') {
            if (door.name !== 'local') return send(res, 403, { error: 'Choose folders on the computer.' });
            return send(res, 200, { root: await pickFolder() ?? null });
          }
          if (url.pathname === '/api/phone') {
            if (door.name !== 'local') return send(res, 403, { error: 'Phone access can only be changed on the computer.' });
            if (body?.action === 'on') { await phoneOn(); return send(res, 200, phoneStatus(true)); }
            if (body?.action === 'off') { await phoneOff(); return send(res, 200, phoneStatus()); }
            if (body?.action === 'link') return send(res, 200, phoneStatus(!!phone));
            return send(res, 200, phoneStatus());
          }
          if (url.pathname === '/api/command') {
            if (door.name === 'phone' && (computerOnly.has(String(body?.type)) || (body?.type === 'project.permission' && body?.payload?.mode === 'auto'))) return send(res, 403, { error: 'Do this on the computer.' });
            return send(res, 200, await service.command(body));
          }
        }
        if (!authenticated) return denied();
        if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, service.snapshot());
        if (req.method === 'GET' && url.pathname === '/api/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
          res.write(`id: ${service.store.data.revision}\ndata: ${JSON.stringify(service.snapshot())}\n\n`);
          door.clients.add(res); req.on('close', () => door.clients.delete(res)); res.on('error', () => door.clients.delete(res)); return;
        }
        return send(res, 404, { error: 'Not found.' });
      } catch (e: any) { if (!res.headersSent) send(res, 400, { error: String(e.message) }); else res.end(); }
    };
  }
  const server = http.createServer(handler(local));
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); actualPort = (server.address() as import('net').AddressInfo).port; resolve(); }); });
  return { port: actualPort, link, stop: async () => {
    if (stopping) return; stopping = true; clearInterval(heartbeat); clearTimeout(pending);
    service.store.events.off('change', changed); await phoneOff();
    for (const res of local.clients) res.end(); local.clients.clear();
    await service.close(); await new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); });
  } };
}
