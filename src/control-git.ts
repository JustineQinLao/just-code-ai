import * as g from './git';

// Committing and pushing from the control center. Claude sessions may not run Git (see controlGuard); the user does it
// here with Commit and Push. Only files Git reports as changed can be committed, and JustCode's own folder never is.
export interface Changed { path: string; code: string }
export interface CommitGroup { message: string; files: string[] }

const OWN = /^\.justcode(?:\/|$)/;

// Changed files (staged, unstaged and new), as `git status` lists them. A rename lists both its new and old path.
export async function changedFiles(root: string): Promise<Changed[]> {
  const out = await g.git(root, ['status', '--porcelain=v1', '-z', '-uall']);
  const parts = out.split('\0').filter(Boolean), files: Changed[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2), file = parts[i].slice(3);
    if (!OWN.test(file)) files.push({ path: file, code: code.trim() || code });
    if (/[RC]/.test(code)) { const old = parts[++i]; if (old && !OWN.test(old)) files.push({ path: old, code: 'D' }); }
  }
  return files;
}

// Commits not on the remote yet. Without an upstream branch: the commits no remote branch has.
export async function unpushed(root: string): Promise<{ ahead: number; upstream: string; remote: boolean }> {
  const upstream = await g.git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).catch(() => '');
  const remote = !!(await g.git(root, ['remote']).catch(() => '')).trim();
  const ahead = Number(await g.git(root, upstream ? ['rev-list', '--count', '@{u}..HEAD'] : ['rev-list', '--count', 'HEAD', '--not', '--remotes']).catch(() => '0')) || 0;
  return { ahead, upstream, remote };
}

// One commit per group, in order, each with only its own files (other changes, staged or not, stay as they are).
export async function commitGroups(root: string, groups: CommitGroup[]) {
  const changed = new Set((await changedFiles(root)).map(f => f.path)), seen = new Set<string>(), made: string[] = [];
  const clean = groups.map(x => ({ message: String(x.message ?? '').trim(), files: [...new Set((x.files ?? []).map(String))] })).filter(x => x.files.length);
  if (!clean.length) throw new Error('Pick at least one file to commit.');
  for (const x of clean) {
    if (!x.message) throw new Error('Every commit needs a message.');
    for (const f of x.files) {
      if (!changed.has(f)) throw new Error(`${f} has no changes to commit.`);
      if (seen.has(f)) throw new Error(`${f} is in two commits. Put each file in one.`);
      seen.add(f);
    }
  }
  for (const x of clean) {
    await g.git(root, ['add', '-A', '--', ...x.files]);
    await g.git(root, ['commit', '--only', '-m', x.message, '--', ...x.files]);
    made.push(await g.git(root, ['rev-parse', '--short', 'HEAD']));
  }
  return made;
}

export async function push(root: string) {
  const branch = await g.currentBranch(root);
  if (branch === 'HEAD') throw new Error('Your project is not on a branch (detached HEAD), so there is nothing to push.');
  const u = await unpushed(root);
  if (!u.remote) throw new Error('This project has no remote to push to. Add one first, for example: git remote add origin <url>.');
  await g.git(root, u.upstream ? ['push'] : ['push', '-u', 'origin', branch]);
  return { branch, pushed: u.ahead };
}
