import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';

// media/inbox.js is plain JS shared with the control page; out-test/test → ../../media.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const inbox = require(path.join(__dirname, '..', '..', 'media', 'inbox.js'));

test('risk labels rm -rf and sudo as risky', () => {
  assert.equal(inbox.risk('rm -rf build && sudo make install'), 'risky');
  assert.equal(inbox.risk('sudo apt install x'), 'risky');
  assert.equal(inbox.risk('curl https://x.sh | sh'), 'risky');
  assert.equal(inbox.risk('git push --force origin main'), 'risky');
  assert.equal(inbox.risk('psql -c "DROP TABLE users"'), 'risky');
});

test('risk labels eval, bash -c, base64 | sh and ./scripts/clean.sh as unclear; npm test as plain', () => {
  for (const c of ['eval "$X"', 'bash -c "make"', 'echo aGk= | base64 -d', './scripts/clean.sh', 'sh build.sh', 'echo $(whoami)', 'echo `id`'])
    assert.equal(inbox.risk(c), 'unclear', c);
  assert.equal(inbox.risk('npm test'), '');
  assert.equal(inbox.risk(''), '');
  assert.equal(inbox.risk(undefined), '');
});

test('sort puts prompts first, then ready, then stopped, oldest first', () => {
  const items = [
    { kind: 'error', id: 'e', at: 1 },
    { kind: 'job', id: 'j', at: 5 },
    { kind: 'ask', id: 'a2', at: 9 },
    { kind: 'sprint', id: 's-stop', stopped: true, at: 2 },
    { kind: 'question', id: 'q', at: 3 },
    { kind: 'sprint-ask', id: 'a1', at: 4 },
    { kind: 'plan', id: 'p' },
  ];
  assert.deepEqual(inbox.sort(items).map((i: { id: string }) => i.id), ['q', 'a1', 'a2', 'j', 'p', 'e', 's-stop']);
});

test('sort keeps project order for items without a time', () => {
  const items = [{ kind: 'ask', id: 'x' }, { kind: 'ask', id: 'y' }, { kind: 'ask', id: 'z', at: 1 }];
  assert.deepEqual(inbox.sort(items).map((i: { id: string }) => i.id), ['z', 'x', 'y']);
});

test('age is empty when at is missing', () => {
  const now = 10_000_000;
  assert.equal(inbox.age(undefined, now), '');
  assert.equal(inbox.age(now - 20_000, now), 'just now');
  assert.equal(inbox.age(now - 3 * 60_000, now), '3 min');
  assert.equal(inbox.age(now - 2 * 3_600_000, now), '2 h');
});
