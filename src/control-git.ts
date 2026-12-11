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

// What Claude needs to write commit messages: the changes in short (stat and a capped diff, new files' first lines)
// and the project's recent commit subjects, so messages follow its style.
export async function commitContext(root: string, files: Changed[], cap = 14_000) {
  const subjects = await g.git(root, ['log', '--format=%s', '-12']).catch(() => '');
  const stat = await g.git(root, ['diff', 'HEAD', '--stat']).catch(() => '');
  let diff = await g.git(root, ['diff', 'HEAD', '--unified=1']).catch(() => '');
  const fs = await import('fs'), path = await import('path');
  for (const f of files.filter(x => x.code === '??').slice(0, 20)) {
    try { diff += `\n+++ new file ${f.path}\n` + fs.readFileSync(path.join(root, f.path), 'utf8').split('\n').slice(0, 30).join('\n'); } catch { /* unreadable */ }
  }
  return { subjects, stat, diff: diff.length > cap ? diff.slice(0, cap) + '\n[cut]' : diff };
}
// Claude's answer: a JSON array of { message, files }. Only changed files are kept, each in one commit; files Claude
// left out go into the last commit, so nothing changed is silently dropped.
export function parseSuggestion(text: string, files: Changed[]): CommitGroup[] {
  const raw = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? text.slice(text.indexOf('['), text.lastIndexOf(']') + 1);
  let v: any; try { v = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(v)) return [];
  const known = new Set(files.map(f => f.path)), used = new Set<string>();
  const out = v.filter(x => x && typeof x.message === 'string' && x.message.trim() && Array.isArray(x.files)).slice(0, 6)
    .map(x => ({ message: String(x.message).trim().slice(0, 2000), files: (x.files as unknown[]).map(String).filter(f => known.has(f) && !used.has(f) && used.add(f)) }))
    .filter(x => x.files.length);
  const rest = files.map(f => f.path).filter(f => !used.has(f));
  if (out.length && rest.length) out[out.length - 1].files.push(...rest);
  return out;
}
