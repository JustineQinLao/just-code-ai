import * as fs from 'fs';
import * as path from 'path';
import type { Task, Sprint } from './store';

// .justcode/state.md: the project's cheat sheet. A fresh project session starts from it instead of rereading the
// code, and the tracking page shows it. JustCode builds the first one with no Claude call; Claude rewrites it at
// the end of each feature.

export const stateFile = (root: string) => path.join(root, '.justcode', 'state.md');

const read = (f: string) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

export function buildState(root: string, board: { tasks: Task[]; sprints: Sprint[] }): string {
  const project = read(path.join(root, '.justcode', 'project.md'));
  const lines = project.split('\n');
  const what = lines.filter((l, i) => !(i === 0 && l.startsWith('#'))).filter(l => l.trim()).slice(0, 15).join('\n') || '(not described yet)';
  // The first `command` in project.md that names the word (`npm test`, `npm run build`, `docker compose up` for start).
  const cmd = (word: string) => {
    const re = new RegExp(`\`([^\`]*\\b${word === 'start' ? '(start|up|serve|dev)' : word}\\b[^\`]*)\``, 'i');
    for (const l of lines) { const m = re.exec(l); if (m) return m[1]; }
  };
  let app = '';
  try { app = JSON.parse(read(path.join(root, '.justcode', 'app.json')) || '{}').kind ?? ''; } catch { /* none */ }
  const commands = ['test', 'build', 'start'].map(k => `- ${k}: ${cmd(k) ?? '(unknown)'}`);
  if (app) commands.push(`- app: ${app}`);
  let places: string[] = [];
  try {
    places = fs.readdirSync(root, { withFileTypes: true })
      .filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map(e => `- ${e.name}/`).slice(0, 12);
  } catch { /* unreadable */ }
  const live = board.tasks.filter(t => !t.archived && !t.chat && !t.init);
  const sprint = board.sprints.find(s => s.active && !s.closed);
  const done = live.filter(t => t.status === 'done').sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)).slice(0, 10).map(t => `- ${t.title}`);
  const next = live.filter(t => t.status === 'todo').slice(0, 10).map(t => `- ${t.title}`);
  const problems = live.filter(t => t.error).slice(0, 5).map(t => `- ${t.title}: ${t.error!.split('\n')[0].slice(0, 160)}`);
  const list = (l: string[]) => l.length ? l.join('\n') : '(none)';
  return ['# Project state', '', '## What this is', what, '', '## Commands', ...commands, '', '## Key places', list(places), '',
    '## Current milestone', sprint ? `${sprint.name}${sprint.goal ? `: ${sprint.goal}` : ''}` : '(none)', '',
    '## Done recently', list(done), '', '## Next', list(next), '', '## Known problems', list(problems), ''].join('\n');
}

export function readState(root: string): string | undefined {
  const s = read(stateFile(root));
  return s ? s.slice(0, 12_000) : undefined;
}

export function ensureState(root: string, board: { tasks: Task[]; sprints: Sprint[] }): string {
  const cur = readState(root);
  if (cur) return cur;
  const md = buildState(root, board);
  try { fs.mkdirSync(path.dirname(stateFile(root)), { recursive: true }); fs.writeFileSync(stateFile(root), md); } catch { /* read-only: still used */ }
  return md;
}

export function stateCommands(md: string): { test?: string; build?: string; start?: string } {
  const sec = /## Commands\n([\s\S]*?)(?:\n## |$)/.exec(md)?.[1] ?? '';
  const out: { test?: string; build?: string; start?: string } = {};
  for (const m of sec.matchAll(/^- (test|build|start): (.+)$/gm)) {
    const v = m[2].trim();
    if (v && v !== '(unknown)') out[m[1] as 'test'] = v;
  }
  return out;
}

// The sections JustCode can know from the board, rewritten with no Claude call (Direct mode: nothing else runs).
// What this is, Commands, Key places and anything Claude or you wrote stay as they are.
const BOARD_SECTIONS = ['Current milestone', 'Done recently', 'Next', 'Known problems'];
export function refreshState(root: string, board: { tasks: Task[]; sprints: Sprint[] }) {
  let cur = '';
  try { cur = fs.readFileSync(stateFile(root), 'utf8'); } catch { /* none yet */ }
  if (!cur.trim()) { ensureState(root, board); return; }
  const fresh = buildState(root, board);
  // A section runs from its heading (also a reworded one: "## Done recently (last 10)") to the next "## ".
  const find = (md: string, h: string) => new RegExp(`^## ${h}\\b[^\\n]*\\r?\\n[\\s\\S]*?(?=^## |(?![\\s\\S]))`, 'm').exec(md)?.[0];
  let out = cur.replace(/\r\n/g, '\n').trimEnd() + '\n';
  for (const h of BOARD_SECTIONS) {
    const now = find(fresh, h)!.trimEnd() + '\n\n';
    const was = find(out, h);
    out = was ? out.replace(was, () => now) : `${out.trimEnd()}\n\n${now}`;
  }
  try { fs.writeFileSync(stateFile(root), out.trimEnd() + '\n'); } catch { /* read-only */ }
}
