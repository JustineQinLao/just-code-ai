import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes, timingSafeEqual } from 'crypto';
import { ControlService } from './control-service';

const secret = () => randomBytes(32).toString('hex');
const equal = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export interface ControlServer { port: number; link(): string; stop(): Promise<void> }
export async function startControlServer(service: ControlService, port: number, media: string, bearer: string, onShutdown?: () => void): Promise<ControlServer> {
  const sessions = new Map<string, number>(), links = new Map<string, number>();
  const clients = new Set<http.ServerResponse>();
  let actualPort = port, stopping = false;
  const link = () => { const token = secret(); links.set(token, Date.now() + 60_000); return `http://127.0.0.1:${actualPort}/#connect=${token}`; };
  const send = (res: http.ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(data));
  };
  let pending: NodeJS.Timeout | undefined;
  const changed = () => {
    if (pending || stopping || !clients.size) return;
    pending = setTimeout(() => {
      pending = undefined;
      const packet = `id: ${service.store.data.revision}\ndata: ${JSON.stringify(service.snapshot())}\n\n`;
      for (const res of clients) { if (res.writableLength > 4_000_000) { clients.delete(res); res.end(); continue; } res.write(packet); }
    }, 120);
  };
  service.store.events.on('change', changed);
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const [token, expiry] of sessions) if (expiry < now) sessions.delete(token);
    for (const [token, expiry] of links) if (expiry < now) links.delete(token);
    for (const res of clients) res.write(': keepalive\n\n');
  }, 15_000);
  const files: Record<string, [string, string]> = {
    '/': ['control.html', 'text/html'], '/control.js': ['control.js', 'text/javascript'],
    '/control.css': ['control.css', 'text/css'], '/icon.svg': ['icon.svg', 'image/svg+xml'],
  };
  const server = http.createServer(async (req, res) => {
    const host = req.headers.host;
    const allowedHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];
    if (!host || !allowedHosts.includes(host) || (req.headers.origin && req.headers.origin !== `http://${host}`)) { res.writeHead(403); res.end(); return; }
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const url = new URL(req.url ?? '/', `http://${host}`);
    const trusted = typeof req.headers.authorization === 'string' && equal(req.headers.authorization, `Bearer ${bearer}`);
    const cookie = /(?:^|;\s*)jc_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
    const authenticated = trusted || !!cookie && (sessions.get(cookie) ?? 0) > Date.now();
    try {
      if (req.method === 'GET' && files[url.pathname]) {
        const [file, type] = files[url.pathname]; res.setHeader('content-type', `${type}; charset=utf-8`);
        res.end(fs.readFileSync(path.join(media, file))); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        if (!authenticated) return send(res, 401, { error: 'Connect through a new local sign-in link.' });
        return send(res, 200, { service: 'justcode-control', pid: process.pid, version: 1 });
      }
      if (req.method === 'POST') {
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'JSON required.' });
        if (!trusted && req.headers.origin !== `http://${host}`) return send(res, 403, { error: 'Same-origin request required.' });
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > 1_000_000) { send(res, 413, { error: 'Request too large.' }); return; } chunks.push(Buffer.from(chunk)); }
        let body: any; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'Invalid JSON.' }); }
        if (url.pathname === '/api/bootstrap') {
          const token = typeof body?.token === 'string' ? body.token : '';
          if ((links.get(token) ?? 0) < Date.now()) return send(res, 401, { error: 'Sign-in link expired. Run just-code-ai open again.' });
          links.delete(token); const session = secret(); sessions.set(session, Date.now() + 12 * 60 * 60_000);
          res.setHeader('set-cookie', `jc_session=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`);
          return send(res, 200, { ok: true });
        }
        if (!authenticated) return send(res, 401, { error: 'Run just-code-ai open to sign in.' });
        if (url.pathname === '/api/link' && trusted) return send(res, 200, { url: link() });
        if (url.pathname === '/api/stop' && trusted) { send(res, 200, { ok: true }); setImmediate(() => onShutdown?.()); return; }
        if (url.pathname === '/api/command') return send(res, 200, await service.command(body));
      }
      if (!authenticated) return send(res, 401, { error: 'Run just-code-ai open to sign in.' });
      if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, service.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive' });
        // Always send a complete current snapshot. The durable event sequence lets
        // clients derive return briefings without relying on an ephemeral SSE buffer.
        res.write(`id: ${service.store.data.revision}\ndata: ${JSON.stringify(service.snapshot())}\n\n`);
        clients.add(res); req.on('close', () => clients.delete(res)); res.on('error', () => clients.delete(res)); return;
      }
      return send(res, 404, { error: 'Not found.' });
    } catch (e: any) { if (!res.headersSent) send(res, 400, { error: String(e.message) }); else res.end(); }
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); actualPort = (server.address() as import('net').AddressInfo).port; resolve(); }); });
  return { port: actualPort, link, stop: async () => {
    if (stopping) return; stopping = true; clearInterval(heartbeat); clearTimeout(pending);
    service.store.events.off('change', changed); for (const res of clients) res.end(); clients.clear();
    await service.close(); await new Promise<void>(r => { server.close(() => r()); server.closeAllConnections(); });
  } };
}
