import * as g from './git';
import * as C from './checks';
import { readState, stateCommands } from './state';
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
    const tasks = this.store.data.tasks.filter(t => !t.archived && !t.chat && !t.init && (t.sprintId ?? LOOSE) === key);
    const open = key === LOOSE ? this.store.queue.some(id => !this.store.task(id)?.sprintId) || tasks.some(t => t.fromQueue && t.status !== 'done')
      : tasks.some(t => t.status !== 'done');
    if (open) return;
    this.endRunning.add(key);
    this.endPending.delete(key);
    try { await this.endFeature(key, tasks.filter(t => t.status === 'done')); }
    catch (e: any) { this.d.notify('error', `Feature end: ${e.message}`); }
    finally { this.endRunning.delete(key); }
  },

  async endFeature(this: Runner, key: string, done: { title: string; startHead?: string; startedAt?: number }[]) {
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
      await this.askLine(`The feature "${name}" is built. Its ${fails.map(f => f.name).join(' and ')} failed:\n\n` +
        fails.map(f => `$ ${f.cmd}\n${f.tail.slice(-3000)}`).join('\n\n') + '\n\nFix what makes them fail (only that), then end your turn.');
      fails = await failing();
    }
    if (fails.length) notes.push(`${fails.map(f => f.name).join(' and ')} still failing`);
    else if (checks.length) notes.push(`${checks.map(c => c.name).join(' and ')} pass`);
    if (this.d.settings().review.auto && base) {
      this.setPhase(FEATURE_END, `Reviewing ${name}…`);
      const ask = `Review the whole feature "${name}": \`git diff ${base}..HEAD\` plus uncommitted changes. Report only real breakage: failing tests, errors, crashes, ` +
        'broken flows, security holes. Not style or naming. End with a block ```review\npass``` or ```review\nfail\n- issue\n```.';
      let review = verdict(await this.askLine(ask));
      if (review === 'fail') {
        await this.askLine('Fix the issues from your review (only those), then review again and end with the same ```review block.');
        review = verdict(this.lastEndTurn);
      }
      notes.push(review === 'fail' ? 'review found issues' : 'review pass');
    }
    this.setPhase(FEATURE_END, `Updating the project state…`);
    await this.askLine(`The feature "${name}" is done${notes.length ? ` (${notes.join(', ')})` : ''}. Update .justcode/state.md to describe the project now, in its headings. Then end your turn.`);
    // What the fixes changed (not what was already uncommitted before the feature end) is committed on its own.
    const changed = (await g.dirtyFiles(this.root).catch(() => [] as string[])).filter(f => !dirtyBefore.has(f) && !f.startsWith('.justcode/'));
    if (changed.length) await g.commitFiles(this.root, `chore: ${name} feature end fixes`, changed, this.secretScan()).catch(e => notes.push(`not committed: ${e.message}`));
    this.setPhase(FEATURE_END);
    const ok = !notes.some(n => /failing|issues|not committed/.test(n));
    if (sprint) this.store.updateSprint(key, { endState: ok ? 'pass' : 'fail', endNote: notes.join(', ') || undefined, endedAt: Date.now() });
    this.d.notify(ok ? 'info' : 'warn', `Feature "${name}" done${notes.length ? `: ${notes.join(', ')}` : ''}.`, undefined, true);
  },

  // One message to the project session for the feature end; resolves with its turn.
  askLine(this: Runner, text: string): Promise<TurnEnd> {
    return new Promise(res => {
      this.endWaits.push(t => { this.lastEndTurn = t; res(t); });
      this.line.send({ kind: 'task', id: FEATURE_END }, `[TASK ${FEATURE_END}]\n${text}`);
    });
  },
};

const verdict = (t?: TurnEnd) => /```review\s*\n?\s*fail/i.test(t?.text ?? '') ? 'fail' : 'pass';
