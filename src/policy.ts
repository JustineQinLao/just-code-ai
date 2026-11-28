import { isLocalHost } from './localhosts';
import * as fs from 'fs';
import * as nodePath from 'path';

// Permission rules in Claude Code's own syntax: "Edit", "Bash(npm run:*)" (prefix), "Bash(git status)" (exact),
// "WebFetch(domain:example.com)". JustCode keeps the rules you approve with "Always" per project, so every later task
// in that project gets them (Claude Code itself would save them in the task's own copy, which is deleted at merge).

export interface Rule { tool: string; content?: string }

export function parseRule(rule: string): Rule | undefined {
  const m = /^\s*([A-Za-z_][\w-]*)(?:\((.*)\))?\s*$/.exec(rule);
  if (!m) return;
  return { tool: m[1], content: m[2]?.trim() || undefined };
}

export const formatRule = (r: Rule) => r.content ? `${r.tool}(${r.content})` : r.tool;

// Shell operators that chain or redirect: a prefix rule never approves a compound command as a whole,
// the same as Claude Code (each part needs its own rule).
const COMPOUND = /&&|\|\||;|\||`|\$\(|>|<|\n/;

// Edit rules cover every file-changing tool, as in Claude Code.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// Does `rule` approve this tool call? Only the simple cases are decided here (everything else asks): Claude Code
// applies the same rules itself through allowedTools when a session starts; this covers rules added while it runs.
export function matches(rule: string, tool: string, input: Record<string, unknown>): boolean {
  const r = parseRule(rule);
  if (!r) return false;
  // "mcp__server" approves every tool of that MCP server (mcp__server__tool), as in Claude Code.
  const sameTool = r.tool === tool || (r.tool === 'Edit' && EDIT_TOOLS.has(tool)) || (!r.content && r.tool.startsWith('mcp__') && tool.startsWith(r.tool + '__'));
  if (!sameTool) return false;
  if (!r.content) return true;
  if (tool === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command.trim() : '';
    if (!cmd || COMPOUND.test(cmd)) return false;
    // "npm run:*" (legacy prefix) and "npm run *" (word wildcard) both match "npm run" and "npm run build".
    const pat = r.content.replace(/:\*$/, ' *');
    if (pat.endsWith(' *') && !pat.slice(0, -2).includes('*')) {
      const prefix = pat.slice(0, -2).trim();
      return cmd === prefix || cmd.startsWith(prefix + ' ');
    }
    return glob(pat, false).test(cmd);
  }
  if (r.content.startsWith('domain:')) {
    try { return new URL(String(input.url)).hostname === r.content.slice(7); } catch { return false; }
  }
  const file = typeof input.file_path === 'string' ? input.file_path : typeof input.path === 'string' ? input.path
    : typeof input.notebook_path === 'string' ? input.notebook_path : '';
  if (!file) return false;
  // "//abs/path/**" is absolute, "~/x" is under home, anything else is relative to the project (matched as a suffix).
  const home = process.env.HOME ?? '';
  let p = r.content;
  if (p.startsWith('//')) p = p.slice(1);
  else if (p.startsWith('~/') && home) p = home + p.slice(1);
  else p = '**/' + p.replace(/^\.?\/+/, '');
  return glob(p, true).test(file);
}

// Glob to regex: in paths, ** spans directories and * stays within one; in commands, * matches anything.
function glob(p: string, path: boolean) {
  const re = p.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*\*\/?|\*/g, m => m.startsWith('**') ? '(?:.*/)?' + (m === '**' ? '.*' : '') : path ? '[^/]*' : '.*');
  return new RegExp(`^${re}$`);
}

export const allowedBy = (rules: string[], tool: string, input: Record<string, unknown>) => rules.find(r => matches(r, tool, input));

// The suggestions Claude Code sends with a permission request, as JustCode offers them:
// rules to keep for the project, or a mode switch for this task only.
export interface Suggestion { type: string; rules?: { toolName: string; ruleContent?: string }[]; mode?: string; behavior?: string; destination?: string; directories?: string[] }

export function alwaysChoice(suggestions: Suggestion[] | undefined): { label: string; rules: string[]; mode?: string } | undefined {
  const rules = (suggestions ?? []).filter(s => s.type === 'addRules' && s.behavior !== 'deny')
    .flatMap(s => s.rules ?? []).map(r => formatRule({ tool: r.toolName, content: r.ruleContent }));
  if (rules.length) return { label: `Always allow ${rules.join(', ')}`.slice(0, 140), rules };
  const mode = suggestions?.find(s => s.type === 'setMode' && s.mode === 'acceptEdits');
  if (mode) return { label: 'Allow all edits in this task', rules: [], mode: 'acceptEdits' };
}

// The tool call's main argument, as Claude Code shows it: Bash(npm test), Read(src/a.ts).
export function toolArg(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  const v = o.command ?? o.file_path ?? o.notebook_path ?? o.pattern ?? o.url ?? o.description ?? o.prompt
    ?? Object.values(o).find(x => typeof x === 'string');
  return typeof v === 'string' ? v.split('\n')[0].slice(0, 300) : '';
}

/* ---------- the project's policy file: .justcode/policy.json ---------- */

// Rules a project sets for every JustCode session, enforced on every tool call (a PreToolUse hook), whatever the
// task's permission mode. Created with these defaults on first run; edit the file to change them.
export interface Policy {
  protectedPaths: string[];          // globs relative to the project: Edit/Write there is denied
  denyTools: string[];               // permission rules (Claude Code syntax) that are always denied
  forbidModes: string[];             // permission modes a task may not run in
  requireHumanReviewFor: string[];   // words: a change touching matching paths is never merged automatically
  maxCostUsd: { task: number; sprint: number; project: number };   // 0 = no budget
  allowedModels: string[];           // empty = any
  requireChecksPass: boolean;        // Merge/Finish refused while the project's checks fail
  secretScan: boolean;               // JustCode scans what it commits for keys and tokens
}

export const DEFAULT_POLICY: Policy = {
  protectedPaths: ['.github/workflows/**', 'infra/**', '**/*.pem', '**/.env*'],
  denyTools: ['Bash(curl *)', 'Bash(wget *)', 'WebFetch'],
  forbidModes: [],
  requireHumanReviewFor: ['auth', 'payment', 'migration', 'security'],
  maxCostUsd: { task: 5, sprint: 50, project: 500 },
  allowedModels: [],
  requireChecksPass: true,
  secretScan: true,
};

// The first default (2.0.0) forbade bypassPermissions, which silently overrode a mode the user picked on purpose. A
// policy.json still exactly as JustCode wrote it then is upgraded to the current defaults; an edited one is kept.
const FIRST_DEFAULT = { ...DEFAULT_POLICY, forbidModes: ['bypassPermissions'] };

export const policyFile = (root: string) => nodePath.join(root, '.justcode', 'policy.json');

// One budget, from ⚙ Settings. The rest of the file is kept as written.
export function setBudget(root: string, key: 'task' | 'sprint' | 'project', usd: number) {
  if (!['task', 'sprint', 'project'].includes(key) || !Number.isFinite(usd) || usd < 0) throw new Error('A budget is a number of dollars, 0 for no limit.');
  loadPolicy(root);  // writes the defaults when there is no file yet
  const raw = JSON.parse(fs.readFileSync(policyFile(root), 'utf8'));
  raw.maxCostUsd = { ...DEFAULT_POLICY.maxCostUsd, ...raw.maxCostUsd, [key]: usd };
  fs.writeFileSync(policyFile(root), JSON.stringify(raw, null, 2) + '\n');
}

const strings = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string') ? v as string[] : undefined;

// Reads the policy, writing the defaults when there is none. A field with the wrong type falls back to its default
// and is named in `errors` (the setup checklist shows them).
export function loadPolicy(root: string): { policy: Policy; errors: string[] } {
  const file = policyFile(root);
  let raw: any;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e: any) {
    if (e?.code === 'ENOENT') {
      try { fs.mkdirSync(nodePath.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(DEFAULT_POLICY, null, 2) + '\n'); } catch { /* read-only */ }
      return { policy: DEFAULT_POLICY, errors: [] };
    }
    return { policy: DEFAULT_POLICY, errors: [`policy.json is not valid JSON (${String(e?.message ?? e).slice(0, 120)}): the defaults apply`] };
  }
  if (JSON.stringify(raw) === JSON.stringify(FIRST_DEFAULT)) {
    try { fs.writeFileSync(file, JSON.stringify(DEFAULT_POLICY, null, 2) + '\n'); } catch { /* read-only */ }
    return { policy: DEFAULT_POLICY, errors: [] };
  }
  const errors: string[] = [], d = DEFAULT_POLICY;
  const list = (k: 'protectedPaths' | 'denyTools' | 'forbidModes' | 'requireHumanReviewFor' | 'allowedModels') => {
    if (raw?.[k] === undefined) return d[k];
    const v = strings(raw[k]); if (!v) errors.push(`${k} must be a list of strings`); return v ?? d[k];
  };
  const bool = (k: 'requireChecksPass' | 'secretScan') => {
    if (raw?.[k] === undefined) return d[k];
    if (typeof raw[k] !== 'boolean') { errors.push(`${k} must be true or false`); return d[k]; }
    return raw[k] as boolean;
  };
  const cost = { ...d.maxCostUsd };
  if (raw?.maxCostUsd !== undefined) for (const k of ['task', 'sprint', 'project'] as const) {
    const v = raw.maxCostUsd?.[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || v < 0) errors.push(`maxCostUsd.${k} must be a number ≥ 0`); else cost[k] = v;
  }
  return { policy: { protectedPaths: list('protectedPaths'), denyTools: list('denyTools'), forbidModes: list('forbidModes'),
    requireHumanReviewFor: list('requireHumanReviewFor'), maxCostUsd: cost, allowedModels: list('allowedModels'),
    requireChecksPass: bool('requireChecksPass'), secretScan: bool('secretScan') }, errors };
}

// A path glob against a project-relative path: ** spans folders, * stays within one.
export const pathMatches = (pattern: string, rel: string) => glob(pattern.replace(/^\.?\/+/, ''), true).test(rel);

// Why the policy forbids this tool call, or undefined. Shell commands are split at && || ; | so a denied command
// cannot hide behind another one.
export function violations(p: Policy, tool: string, input: Record<string, unknown>, cwd: string, localNames: string[] = []): string | undefined {
  for (const rule of p.denyTools) {
    const r = parseRule(rule);
    if (!r || r.tool !== tool) continue;
    if (tool === 'Bash' && r.content) {
      const cmd = typeof input.command === 'string' ? input.command : '';
      const parts = cmd.split(/&&|\|\||;|\||\n|\$\(|`/).map(s => s.trim().replace(/^\(+/, '')).filter(Boolean);
      // A download tool that only talks to this machine (a dev server Claude started) is not a network call out.
      // The project's own dev sites (app links, names /etc/hosts points at loopback) count as this machine too.
      const local = (part: string) => {
        if (!/^(curl|wget)\b/.test(part)) return false;
        const urls = (part.match(/https?:\/\/[^\s'"]+/g) ?? []).map(u => { try { return new URL(u).hostname; } catch { return '\u0000'; } });
        const bare = part.match(/(?<![\w.-])(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?/g) ?? [];
        if (!urls.length && !bare.length) return false;
        return urls.every(h => isLocalHost(h, localNames));
      };
      if (parts.some(part => matches(rule, 'Bash', { command: part }) && !local(part))) return `The project policy denies ${rule} (.justcode/policy.json, denyTools).`;
    } else if (matches(rule, tool, input)) return `The project policy denies ${rule} (.justcode/policy.json, denyTools).`;
  }
  if (EDIT_TOOLS.has(tool)) {
    const file = String(input.file_path ?? input.notebook_path ?? input.path ?? '');
    if (file) {
      const rel = nodePath.isAbsolute(file) ? nodePath.relative(cwd, file) : file;
      const norm = rel.split(nodePath.sep).join('/');
      const hit = !norm.startsWith('..') && p.protectedPaths.find(g => pathMatches(g, norm));
      if (hit) return `The project policy protects ${hit}: ${norm} may not be changed by a task (.justcode/policy.json, protectedPaths). Leave it as it is, or tell the user what should change there.`;
    }
  }
  return undefined;
}

// Containers a task may not stop: the user's own running app (and other projects') are not the task's to stop, and
// nothing starts them again. A task may stop what it started: its own compose stack (named with the task id, or the
// compose project of its task folder when it runs in one). Returns why, or undefined.
export function stopsOthersContainers(cmd: string, taskId: string, inTaskFolder: boolean): string | undefined {
  const parts = cmd.split(/&&|\|\||;|\||\n|\$\(|`/).map(s => s.trim().replace(/^\(+/, '')).filter(Boolean);
  for (const part of parts) {
    const own = part.includes(taskId);
    if (/^(sudo\s+)?docker\s+(container\s+)?(stop|kill|rm|restart|pause)\b/.test(part) && !own)
      return 'Do not stop, restart or remove containers: they belong to the user\'s running app or other projects, and nothing starts them again. ' +
        'Use free ports for anything you start (or the task\'s own docker compose -p stack), and stop only what you started.';
    const compose = /^(sudo\s+)?(docker\s+compose|docker-compose)\b(.*)$/.exec(part);
    if (compose && /\s(down|stop|kill|rm|restart|pause)\b/.test(compose[3])) {
      const named = /(?:\s-p\s+|\s--project-name[=\s]+)(\S+)/.exec(compose[3])?.[1];
      if (named ? !named.includes(taskId) : !inTaskFolder)
        return 'Do not stop or restart a Docker Compose stack you did not start: it is the user\'s running app. ' +
          'Start your own with docker compose -p <a name with the task id> on free ports, and stop only that one.';
    }
  }
  return undefined;
}

// design-capture and design-diff run in the foreground: a turn that ends while one runs in the background ends the
// task, and the capture dies with its session. Rerunning resumes, so a long design is several foreground runs.
export function backgroundDesignRun(input: Record<string, unknown>): string | undefined {
  if (input.run_in_background === true && typeof input.command === 'string' && /\bdesign-(capture|diff)\b/.test(input.command))
    return 'Run design-capture and design-diff in the foreground (no run_in_background), with timeout 600000. If it stops at the timeout, run the same command again: it resumes where it stopped. A capture left in the background dies when your turn ends.';
  return undefined;
}
