import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';

// Git projects on this computer, for one-click Add. Looks only in the usual code folders, a few levels deep,
// and never inside dependencies or hidden folders. Projects used with JustCode before (.justcode) come first.
const PLACES = ['Desktop', 'Documents', 'Developer', 'code', 'Code', 'Projects', 'projects', 'src', 'dev', 'repos', 'git', 'work', 'Sites'];
const SKIP = new Set(['node_modules', 'Library', 'vendor', 'dist', 'build', 'out', 'target', 'venv', '.venv', 'Pods']);
export function findProjects(home = os.homedir(), skip: Set<string> = new Set(), budgetMs = 1500, max = 150) {
  const found: { root: string; name: string; justcode: boolean; changed: number }[] = [];
  // Canonical paths: macOS and Windows ignore case, so "code" and "Code" can be the same folder.
  const canon = (p: string) => { try { return fs.realpathSync.native(p); } catch { return p; } };
  const seen = new Set<string>(), skipped = new Set([...skip].map(canon));
  const start = Date.now(), queue: [string, number][] = PLACES.map(p => [path.join(home, p), 0]);
  while (queue.length && found.length < max && Date.now() - start < budgetMs) {
    const [dir, depth] = queue.shift()!;
    const real = canon(dir); if (seen.has(real)) continue; seen.add(real);
    let entries: fs.Dirent[]; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    if (entries.some(e => e.name === '.git')) {
      if (!skipped.has(real)) { let changed = 0; try { changed = fs.statSync(path.join(dir, '.git')).mtimeMs; } catch { /* none */ } found.push({ root: real, name: path.basename(dir), justcode: entries.some(e => e.name === '.justcode'), changed }); }
      continue;
    }
    if (depth < 3) for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)) queue.push([path.join(dir, e.name), depth + 1]);
  }
  return found.sort((a, b) => Number(b.justcode) - Number(a.justcode) || b.changed - a.changed);
}

// The computer's own folder picker. Returns undefined when the user cancels.
export function pickFolder(prompt = 'Choose a project folder'): Promise<string | undefined> {
  const [cmd, args] = process.platform === 'darwin' ? ['osascript', ['-e', `POSIX path of (choose folder with prompt ${JSON.stringify(prompt)})`]]
    : process.platform === 'win32' ? ['powershell', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; if($d.ShowDialog() -eq "OK"){$d.SelectedPath}']]
    : ['zenity', ['--file-selection', '--directory', `--title=${prompt}`]];
  return new Promise((resolve, reject) => execFile(cmd as string, args as string[], { timeout: 10 * 60_000 }, (err, out) => {
    if (err) { if ((err as any).code === 'ENOENT') reject(new Error('No folder picker on this system. Paste the path instead.')); else resolve(undefined); return; }
    const p = out.trim().replace(/\/$/, ''); resolve(p || undefined);
  }));
}
