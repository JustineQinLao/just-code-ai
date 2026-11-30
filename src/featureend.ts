import * as g from './git';
import * as C from './checks';
import { readState, stateCommands, refreshState } from './state';
import type { TurnEnd } from './session';
import type { Runner } from './runner';

// Runner methods: the end of a feature (a sprint, or Run all's tasks with no sprint). Instead of checks and a review
// after every task, the feature's tests run once (no Claude while they pass), one review looks at the whole feature,
// each with at most one fix round, and the project's .justcode/state.md is brought up to date. All in the project
// session, so it already knows the code. It runs only after a Run all you started, once per feature.

export const FEATURE_END = 'feature-end';
const LOOSE = '';   // Run all's tasks that belong to no sprint

export const featureEndMethods = {
  // Called when a Run all task finishes (and when tasks are archived): ends the feature once all of it is done.
  async maybeEndFeature(this: Runner, sprintId: string | undefined) {
    const key = sprintId ?? LOOSE;
    if (!this.endPending.has(key) || this.endRunning.has(key)) return;
    const since = key === LOOSE ? this.endSince.get(key) ?? 0 : 0;
    const tasks = this.store.data.tasks.filter(t => !t.archived && !t.chat && !t.init && (t.sprintId ?? LOOSE) === key && (key !== LOOSE || (t.doneAt ?? Infinity) >= since));
    const open = key === LOOSE ? this.store.queue.some(id => !this.store.task(id)?.sprintId) || tasks.some(t => t.fromQueue && t.status !== 'done')
      : tasks.some(t => t.status !== 'done');
    if (open) return;
    if (!tasks.some(t => t.status === 'done')) { this.endPending.delete(key); this.endSince.delete(key); return; }
    this.endRunning.add(key);
    this.endPending.delete(key);
    this.endSince.delete(key);
    const mode = this.d.settings().featureEnd ?? 'off';
    // Direct (the default): nothing more runs. JustCode only brings state.md's Done / Next up to date (no Claude).
    if (mode === 'off') { try { refreshState(this.root, this.store.data); } finally { this.endRunning.delete(key); } return; }
    try { await this.endFeature(key, tasks.filter(t => t.status === 'done'), mode); }
    catch (e: any) { this.d.notify('error', `Feature end: ${e.message}`); }
    finally { this.endRunning.delete(key); }
  },

  // ✓ Check feature (you pressed it): tests, one review, state.md, whatever the setting says.
  async checkFeature(this: Runner, sprintId: string | undefined) {
    const key = sprintId ?? LOOSE;
    if (this.endRunning.has(key)) return;
    const done = this.store.data.tasks.filter(t => !t.archived && !t.chat && !t.init && (t.sprintId ?? LOOSE) === key && t.status === 'done');
    if (!done.length) throw new Error('Nothing is done in this feature yet.');
    this.endRunning.add(key);
    try { await this.endFeature(key, done, 'review'); } finally { this.endRunning.delete(key); }
  },

  async endFeature(this: Runner, key: string, done: { title: string; startHead?: string; startedAt?: number }[], mode: 'tests' | 'review' = 'review') {
    const sprint = key ? this.store.sprint(key) : undefined, name = sprint?.name ?? 'Run all';
    if (sprint) this.store.updateSprint(key, { endState: 'running', endNote: undefined });
    const base = [...done].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)).find(t => t.startHead)?.startHead;
    const dirtyBefore = new Set(await g.dirtyFiles(this.root).catch(() => [] as string[]));
    const cmds = stateCommands(readState(this.root) ?? '');
    const checks: C.Check[] = (['test', 'build'] as const).filter(k => cmds[k]).map(k => ({ name: k, cmd: cmds[k]! }));
    const failing = async () => checks.length
      ? (await C.runChecks(checks, this.root, this.d.env(), Math.max(1, this.d.settings().checkTimeoutMinutes ?? 10) * 60_000)).results.filter(r => !r.ok) : [];
    const notes: string[] = [];
    this.setPhase(FEATURE_END, `Testing ${name}…`);
    let fails = await failing();
    if (fails.length) {
      if (!(await this.askLine(`The feature "${name}" is built. Its ${fails.map(f => f.name).join(' and ')} failed:\n\n` +
        fails.map(f => `$ ${f.cmd}\n${f.tail.slice(-3000)}`).join('\n\n') + '\n\nFix what makes them fail (only that), then end your turn.')).ok) return this.endStopped(key, name);
      fails = await failing();
    }
    if (fails.length) notes.push(`${fails.map(f => f.name).join(' and ')} still failing`);
    else if (checks.length) notes.push(`${checks.map(c => c.name).join(' and ')} pass`);
    if (mode === 'review' && base) {
      this.setPhase(FEATURE_END, `Reviewing ${name}…`);
      const ask = `Review the whole feature "${name}": \`git diff ${base}..HEAD\` plus uncommitted changes. Report only real breakage: failing tests, errors, crashes, ` +
        'broken flows, security holes. Not style or naming. End with a block ```review\npass``` or ```review\nfail\n- issue\n```.';
      const first = await this.askLine(ask);
      if (!first.ok && first.error && /closed/.test(first.error)) return this.endStopped(key, name);
      let review = verdict(first);
      if (review === 'fail') {
        const again = await this.askLine('Fix the issues from your review (only those), then review again and end with the same ```review block.');
        if (!again.ok && again.error && /closed/.test(again.error)) return this.endStopped(key, name);
        review = verdict(again);
      }
      notes.push(review === 'fail' ? 'review found issues' : review === 'error' ? 'review did not run' : 'review pass');
    }
    this.setPhase(FEATURE_END, `Updating the project state…`);
    const upd = await this.askLine(`The feature "${name}" is done${notes.length ? ` (${notes.join(', ')})` : ''}. Update .justcode/state.md to describe the project now, in its headings. Then end your turn.`);
    if (!upd.ok && upd.error && /closed/.test(upd.error)) return this.endStopped(key, name);
    // What the fixes changed (not what was already uncommitted before the feature end) is committed on its own.
    const changed = (await g.dirtyFiles(this.root).catch(() => [] as string[])).filter(f => !dirtyBefore.has(f) && !f.startsWith('.justcode/'));
    if (changed.length) await g.commitFiles(this.root, `chore: ${name} feature end fixes`, changed, this.secretScan()).catch(e => notes.push(`not committed: ${e.message}`));
    this.setPhase(FEATURE_END);
    const ok = !notes.some(n => /failing|issues|not committed|did not run/.test(n));
    if (sprint) this.store.updateSprint(key, { endState: ok ? 'pass' : 'fail', endNote: notes.join(', ') || undefined, endedAt: Date.now() });
    this.d.notify(ok ? 'info' : 'warn', `Feature "${name}" done${notes.length ? `: ${notes.join(', ')}` : ''}.`, undefined, true);
  },

  // The project session closed during the feature end: nothing more is sent; the feature says so.
  endStopped(this: Runner, key: string, name: string) {
    this.setPhase(FEATURE_END);
    if (key && this.store.sprint(key)) this.store.updateSprint(key, { endState: 'fail', endNote: 'stopped: the project session closed', endedAt: Date.now() });
    this.d.notify('warn', `Feature "${name}": its end step stopped because the project session closed.`, undefined, true);
  },

  // One message to the project session for the feature end; resolves with its turn.
  askLine(this: Runner, text: string): Promise<TurnEnd> {
    return new Promise(res => {
      this.endWaits.push(t => { this.lastEndTurn = t; res(t); });
      this.line.send({ kind: 'task', id: FEATURE_END }, `[TASK ${FEATURE_END}]\n${text}`);
    });
  },
};

const verdict = (t?: TurnEnd) => !t?.ok ? 'error' : /```review\s*\n?\s*fail/i.test(t.text) ? 'fail' : 'pass';
