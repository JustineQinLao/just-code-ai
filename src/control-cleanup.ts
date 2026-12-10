import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import * as g from './git';

// Removing the old editor board's files from a project's .justcode folder. What the control center uses stays:
// its skill plugin, sprint folders, the quick-job copy, and the board's runner.lock (Devin may still hold it).
// Branches: the old board's jc/<task> branches go when already merged; unmerged ones only when asked.
const KEEP = new Set(['center-plugin', 'sprints', 'work', 'runner.lock']);
const CENTER_BRANCH = /^jc\/(?:control|job)-/;

const du = (p: string) => new Promise<number>(ok => execFile('du', ['-sk', p], { timeout: 20_000 }, (e, out) => ok(e ? 0 : Number(String(out).split(/\s/)[0]) * 1024 || 0)));

async function oldBranches(root: string) {
  const list = async (...args: string[]) => (await g.git(root, ['branch', '--list', 'jc/*', '--format=%(refname:short)', ...args]).catch(() => '')).split('\n').filter(b => b && !CENTER_BRANCH.test(b));
  const current = await g.currentBranch(root).catch(() => '');
  const all = (await list()).filter(b => b !== current), merged = new Set(await list('--merged', 'HEAD'));
  return { merged: all.filter(b => merged.has(b)), unmerged: all.filter(b => !merged.has(b)) };
}

export async function cleanupPreview(root: string) {
  const dir = path.join(root, '.justcode');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => !KEEP.has(n)) : [];
  const files = await Promise.all(names.map(async name => ({ name, size: await du(path.join(dir, name)) })));
  // The editor board keeps runner.lock while a project is open there, and recreates its files as it runs.
  let boardOpen = false;
  try { const pid = Number(fs.readFileSync(path.join(dir, 'runner.lock'), 'utf8').trim()); if (pid && pid !== process.pid) { process.kill(pid, 0); boardOpen = true; } } catch (e: any) { boardOpen = e?.code === 'EPERM'; }
  return { files, ...(await oldBranches(root)), boardOpen };
}

export async function cleanup(root: string, unmerged: boolean) {
  const dir = path.join(root, '.justcode'), wts = path.join(dir, 'worktrees');
  // Git's own record of the old task folders goes first, so the branches they hold can be deleted.
  const listed = (await g.git(root, ['worktree', 'list', '--porcelain']).catch(() => '')).split('\n').filter(l => l.startsWith('worktree ')).map(l => l.slice(9));
  const real = (p: string) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  for (const wt of listed) if (real(path.dirname(wt)) === real(wts)) await g.git(root, ['worktree', 'remove', '--force', wt]).catch(() => '');
  await g.git(root, ['worktree', 'prune']).catch(() => '');
  const { files } = await cleanupPreview(root);
  for (const f of files) fs.rmSync(path.join(dir, f.name), { recursive: true, force: true });
  const b = await oldBranches(root), removed: string[] = [];
  for (const name of [...b.merged, ...(unmerged ? b.unmerged : [])]) if (await g.git(root, ['branch', '-D', name]).then(() => true, () => false)) removed.push(name);
  return { files: files.map(f => f.name), branches: removed };
}
