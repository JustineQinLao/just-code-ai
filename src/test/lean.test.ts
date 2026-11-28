import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { Store } from '../store';
import { Runner } from '../runner';
import { Limits } from '../limits';
import { Session } from '../session';

// Tests for the lean rework (one project session, one review per feature, fewer settings).
export const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jc-lean-'));
export const repo = () => {
  const root = tmp();
  const sh = (...a: string[]) => execFileSync('git', a, { cwd: root });
  sh('init', '-q', '-b', 'main'); sh('config', 'user.email', 't@t'); sh('config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.txt'), 'x'); sh('add', '-A'); sh('commit', '-qm', 'init');
  return { root, sh };
};
export const runner = (store: Store, notes: string[] = [], settings: Record<string, unknown> = {}): any => new Runner(store, {
  bin: () => 'claude', env: () => ({ PATH: process.env.PATH! }),
  settings: () => ({ maxParallel: 1, worktreeCopy: [], codeMap: false, review: { auto: false }, ...settings }) as any,
  limits: new Limits(), notify: (_l: string, text: string) => { notes.push(text); }, choose: async () => 'x', cli: '' });

// Records every Session the code under test starts (its options and first message) instead of running Claude.
export function captureSessions() {
  const started: { o: any; first?: string; s: any }[] = [];
  const orig = Session.prototype.start;
  (Session.prototype as any).start = async function (this: any, first?: string) { started.push({ o: this.o, first, s: this }); };
  return { started, restore: () => { Session.prototype.start = orig; } };
}

test('the planner session is read-only with the planner effort', async () => {
  const { root } = repo();
  const r = runner(new Store(root), [], { plannerModel: 'sonnet', plannerEffort: 'low' });
  const cap = captureSessions();
  try {
    await r.startPlanner('plan x', []);
    const o = cap.started[0].o;
    assert.equal(o.readOnly, true);
    assert.equal(o.effort, 'low');
  } finally { cap.restore(); r.planner?.kill(); r.dispose(); }
});

test('one model setting drives tasks, planner and review', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));
  const conf = [pkg.contributes.configuration].flat().reduce((o: any, c: any) => ({ ...o, ...c.properties }), {});
  assert.equal(conf['justCode.model']?.default, 'sonnet');
  for (const k of ['taskModel', 'plannerModel', 'reviewModel', 'reviewLightModel']) assert.equal(conf[`justCode.${k}`], undefined, k);
  const dialogs = fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'dialogs.js'), 'utf8');
  assert.doesNotMatch(dialogs, /field\('(taskModel|plannerModel|reviewModel|reviewLightModel)'/);
});
