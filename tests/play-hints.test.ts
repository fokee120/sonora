import assert from 'node:assert/strict';
import test from 'node:test';
import { HintRationer, HINTS_PER_MINUTE } from '../src/lib/playHints.js';

test('hint rationer allows the per-minute budget, then makes hints wait', () => {
  let now = 1_000_000;
  const rationer = new HintRationer(3, () => now);
  assert.equal(rationer.waitMs(), 0);
  rationer.spend();
  rationer.spend();
  assert.equal(rationer.waitMs(), 0);
  rationer.spend();
  // Budget spent: next hint waits for the oldest spend to age out.
  assert.equal(rationer.waitMs(), 60_000);
  now += 30_000;
  assert.equal(rationer.waitMs(), 30_000);
  now += 30_001;
  assert.equal(rationer.waitMs(), 0);
});

test('hint rationer window slides per spend, not in fixed buckets', () => {
  let now = 0;
  const rationer = new HintRationer(2, () => now);
  rationer.spend(); // t=0
  now = 50_000;
  rationer.spend(); // t=50s
  assert.equal(rationer.waitMs(), 10_000);
  now = 60_001; // first spend aged out, one slot back
  assert.equal(rationer.waitMs(), 0);
  rationer.spend(); // t=60.001s, budget full again
  assert.equal(rationer.waitMs(), 49_999);
});

test('default hint budget stays Spotless-rationed', () => {
  assert.ok(HINTS_PER_MINUTE >= 3 && HINTS_PER_MINUTE <= 8);
});
