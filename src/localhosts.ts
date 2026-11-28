import * as fs from 'fs';
import * as path from 'path';

// Hostnames that are this machine for the project: the app's own links (.justcode/app.json) and every name that
// /etc/hosts points at loopback. A curl to them is the dev site Claude is testing, not a network call out.
const cache = new Map<string, { at: number; hosts: string[] }>();

export function localHosts(root: string, hostsFile = '/etc/hosts'): string[] {
  const key = `${root}\n${hostsFile}`, hit = cache.get(key);
  if (hit && hit.at > Date.now() - 60_000) return hit.hosts;
  const out = new Set<string>();
  try {
    const app = JSON.parse(fs.readFileSync(path.join(root, '.justcode', 'app.json'), 'utf8'));
    for (const l of app.links ?? []) try { out.add(new URL(l.url).hostname.toLowerCase()); } catch { /* not a URL */ }
  } catch { /* no app yet */ }
  try {
    for (const line of fs.readFileSync(hostsFile, 'utf8').split('\n')) {
      const [addr, ...names] = line.replace(/#.*/, '').trim().split(/\s+/);
      if (addr === '127.0.0.1' || addr === '::1') for (const n of names) if (n) out.add(n.toLowerCase());
    }
  } catch { /* no hosts file */ }
  const hosts = [...out];
  cache.set(key, { at: Date.now(), hosts });
  return hosts;
}

// Is this host the local machine: loopback, *.localhost, or one of `local` (or a subdomain of one)?
export function isLocalHost(host: string, local: string[] = []) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost')) return true;
  return local.some(l => h === l || h.endsWith(`.${l}`));
}
