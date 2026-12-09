import * as fs from 'fs';
import * as path from 'path';
import * as C from './checks';

// How to start a project for "Run app". A plan is one way to start it (Docker Compose, or each part on its own);
// a part is one command in one folder. Ports are where the app is expected to answer, so a link shows even
// when the app prints none (Docker, Django).
export interface RunPart { label: string; cmd: string; cwd: string; ports: number[] }
export interface RunPlan { id: string; label: string; parts: RunPart[]; needs?: string }

// Run app never changes the project: it only uses ways of starting it that its own files already define.

const read = (f: string) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const has = (dir: string, f: string) => fs.existsSync(path.join(dir, f));
const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'vendor', 'venv', '.venv', 'target', 'docs', 'test', 'tests', 'e2e', 'scripts', 'public', 'static', 'media']);

// .env values for ${VAR} and ${VAR:-default} in compose files. Values are used only to find port numbers.
function envOf(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of read(path.join(root, '.env')).split('\n')) { const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*"?([^"#\n]*)"?/.exec(line); if (m) out[m[1]] = m[2].trim(); }
  return out;
}
const expand = (s: string, env: Record<string, string>) => s.replace(/\$\{(\w+)(?::?-([^}]*))?\}|\$(\w+)/g, (_, a, def, b) => env[a ?? b] ?? process.env[a ?? b] ?? def ?? '');

export function composePorts(text: string, env: Record<string, string> = {}): { service: string; port: number }[] {
  const out: { service: string; port: number }[] = []; let service = '', inPorts = false;
  for (const raw of text.split('\n')) {
    const svc = /^  ([\w.-]+):\s*$/.exec(raw); if (svc) { service = svc[1]; inPorts = false; continue; }
    if (/^\S/.test(raw)) { service = /^services:/.test(raw) ? '' : service; inPorts = false; continue; }
    if (/^\s+ports:\s*$/.test(raw)) { inPorts = true; continue; }
    if (inPorts) {
      const m = /^\s+-\s*["']?([^"'\s]+)["']?/.exec(raw);
      if (!m) { if (/^\s+\w+:/.test(raw)) inPorts = false; continue; }
      const bits = expand(m[1], env).split(':'), host = Number(bits.length >= 2 ? bits[bits.length - 2] : bits[0]);
      if (Number.isInteger(host) && host > 0) out.push({ service, port: host });
    }
  }
  return out;
}

function python(dir: string, root: string) {
  for (const d of [dir, root]) for (const v of ['.venv', 'venv', 'env']) { const p = path.join(d, v, 'bin', 'python'); if (fs.existsSync(p)) return JSON.stringify(p); }
  return 'python3';
}

// One part per folder: the first way of starting it that the folder's own files show.
function partFor(dir: string, root: string): RunPart | undefined {
  const rel = path.relative(root, dir) || '.', label = rel === '.' ? path.basename(root) : rel;
  const pkg = (() => { try { return JSON.parse(read(path.join(dir, 'package.json'))); } catch { return undefined; } })();
  const script = pkg && ['dev', 'start', 'serve'].find(n => typeof pkg.scripts?.[n] === 'string');
  if (script) {
    const pm = C.packageManager(dir), body = String(pkg.scripts[script]);
    const port = Number(/--port[= ](\d+)|-p (\d+)|PORT=(\d+)/.exec(body)?.slice(1).find(Boolean)) || (/\bng\s+serve/.test(body) ? 4200 : /\bvite\b/.test(body) ? 5173 : /\bnext\b/.test(body) ? 3000 : /\bastro\b/.test(body) ? 4321 : 0);
    return { label, cmd: pm === 'yarn' ? `yarn ${script}` : `${pm} run ${script}`, cwd: dir, ports: port ? [port] : [] };
  }
  if (has(dir, 'manage.py')) return { label, cmd: `${python(dir, root)} manage.py runserver`, cwd: dir, ports: [8000] };
  if (has(dir, 'artisan')) return { label, cmd: 'php artisan serve', cwd: dir, ports: [8000] };
  if (has(dir, 'bin/rails')) return { label, cmd: 'bin/rails server', cwd: dir, ports: [3000] };
  for (const f of ['main.py', 'app.py', 'server.py', 'app/main.py']) {
    const src = read(path.join(dir, f)); if (!src) continue;
    const mod = f.replace(/\.py$/, '').replace(/\//g, '.');
    if (/\bFastAPI\s*\(/.test(src)) return { label, cmd: `${python(dir, root)} -m uvicorn ${mod}:app --reload`, cwd: dir, ports: [8000] };
    if (/\bFlask\s*\(/.test(src)) return { label, cmd: `${python(dir, root)} -m flask --app ${mod} run`, cwd: dir, ports: [5000] };
  }
  const deno = read(path.join(dir, 'deno.json')); if (/"dev"\s*:/.test(deno)) return { label, cmd: 'deno task dev', cwd: dir, ports: [8000] };
  if (has(dir, 'go.mod') && (has(dir, 'main.go') || has(dir, 'cmd'))) return { label, cmd: has(dir, 'main.go') ? 'go run .' : 'go run ./cmd/...', cwd: dir, ports: [8080] };
  if (has(dir, 'Cargo.toml') && has(dir, 'src/main.rs')) return { label, cmd: 'cargo run', cwd: dir, ports: [8080] };
  const target = /^(dev|run|start|serve):/m.exec(read(path.join(dir, 'Makefile')))?.[1]; if (target) return { label, cmd: `make ${target}`, cwd: dir, ports: [] };
  if (has(dir, 'index.html') && rel === '.') return { label, cmd: 'python3 -m http.server 8000', cwd: dir, ports: [8000] };
  return undefined;
}

export function runPlans(root: string): RunPlan[] {
  const plans: RunPlan[] = [], env = envOf(root);
  const compose = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'].find(f => has(root, f));
  if (compose) {
    const ports = composePorts(read(path.join(root, compose)), env);
    plans.push({ id: 'compose', label: 'Docker Compose', needs: 'docker', parts: [{ label: 'docker compose', cmd: `docker compose -f ${compose} up --build`, cwd: root, ports: [...new Set(ports.map(p => p.port))] }] });
  } else if (has(root, 'Dockerfile')) {
    const port = Number(/^\s*EXPOSE\s+(\d+)/mi.exec(read(path.join(root, 'Dockerfile')))?.[1]) || 0, tag = `jc-${path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    plans.push({ id: 'docker', label: 'Docker', needs: 'docker', parts: [{ label: 'docker', cmd: `docker build -t ${tag} . && docker run --rm ${port ? `-p ${port}:${port} ` : ''}${tag}`, cwd: root, ports: port ? [port] : [] }] });
  }
  const top = partFor(root, root);
  if (top) plans.push({ id: 'local', label: 'On this computer', parts: [top] });
  else {
    let dirs: string[] = [];
    try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)).map(e => path.join(root, e.name)); } catch { /* unreadable */ }
    for (const group of ['apps', 'packages', 'services']) if (has(root, group)) try { dirs.push(...fs.readdirSync(path.join(root, group), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(root, group, e.name))); } catch { /* none */ }
    const parts = dirs.map(d => partFor(d, root)).filter((x): x is RunPart => !!x).slice(0, 4);
    if (parts.length) plans.push({ id: 'local', label: compose || has(root, 'Dockerfile') ? 'Without Docker' : 'On this computer', parts });
  }
  return plans;
}
