import * as fs from 'fs';
import * as path from 'path';

// Claude sessions (chats and sprints) may not start or stop apps and processes: that is Run app's job, and from the safe copy it would
// run without the real settings or hit other projects (another project's containers holding a port).
// A one-off command inside a container (tests, migrations check, a shell command) is not starting the app: `exec`, and
// `run --rm`, are allowed unless detached (-d), which leaves something running.
const CLI = String.raw`\b(?:docker(?:-compose)?|podman)\b(?:\s+compose)?(?:\s+-[^\s]+(?:\s+[^-\s][^\s]*)?)*\s+`;
export const PROCESS = new RegExp(CLI + String.raw`(?:up|start|stop|restart|down|kill|rm|rmi|prune|pause|unpause|create)\b|` + CLI + String.raw`(?:exec|run)\b(?=[^;&|]*\s(?:-d|--detach)\b)|` + CLI + String.raw`run\b(?![^;&|]*\s--rm\b)|` + /\b(?:pkill|killall)\b|(?:^|[;&|]\s*|\bxargs\s+)kill\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview)\b|\bng\s+serve\b|\bmanage\.py\s+runserver\b|\buvicorn\b|\bflask\s+run\b|\brails\s+s(?:erver)?\b|\bartisan\s+serve\b|\bbrew\s+services\b|\blaunchctl\b|\bsystemctl\b/.source);
export const PROCESS_REFUSAL = 'Starting or stopping apps, servers, containers or processes is done with Run app in JustCode, from the real project folder. Tell the user to press Run app.';

// Local settings Git leaves out (.env files) are linked from the real project into the safe copy, so tests and builds
// use the user's existing settings: one file, always current, no second copy of secrets. Git ignores them, so they
// never become part of a change; edits through the link are refused by the guard (the target is outside the copy).
const SETTINGS = /^\.env(?:\..+)?$/;
const SETTINGS_SKIP = new Set(['node_modules', '.git', '.justcode', 'dist', 'build', 'vendor', 'venv', '.venv', 'target']);
export function linkSettings(root: string, wt: string) {
  const walk = (rel: string, depth: number) => {
    let entries: fs.Dirent[]; try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) { if (depth < 3 && !SETTINGS_SKIP.has(e.name)) walk(r, depth + 1); continue; }
      if (!e.isFile() || !SETTINGS.test(e.name) || /\.(example|sample|template|dist)$/.test(e.name)) continue;
      const dest = path.join(wt, r), src = path.join(root, r);
      let link: string | undefined; try { link = fs.readlinkSync(dest); } catch { /* not a link */ }
      if (link === src) continue;
      // A tracked file is already in the safe copy at its committed version; only fill in what Git left out.
      if (!link && fs.existsSync(dest)) continue;
      try { fs.mkdirSync(path.dirname(dest), { recursive: true }); if (link) fs.unlinkSync(dest); fs.symlinkSync(src, dest); } catch { /* skip */ }
    }
  };
  walk('', 0);
}
