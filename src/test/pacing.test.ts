import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdaptiveLimit, ChangePacer, clampSetting, viewSignature, type PacingOptions } from '../core/pacing';

const OPTIONS: PacingOptions = { debounceMs: 400, maxWaitMs: 2_000, busyFactor: 4, maxGapMs: 30_000, retryMs: 30_000, maxRetryMs: 600_000 };

test('a check waits for changes to stop, but not forever when they keep coming', () => {
  const pacer = new ChangePacer(OPTIONS);
  assert.equal(pacer.delay('repo', 1_000), 400, 'quiet for a moment after the first change');
  assert.equal(pacer.delay('repo', 1_300), 400, 'and after the next');
  assert.equal(pacer.delay('repo', 2_900), 100, 'at most 2 seconds after the first');
  assert.equal(pacer.delay('repo', 3_500), 0, 'overdue');
  pacer.started('repo');
  assert.equal(pacer.delay('repo', 3_600), 400, 'the next change starts a new wait');
  assert.equal(pacer.delay('other', 3_600), 400, 'each repo waits by itself');
});

test('a slow repo is left alone for a while after each check, a fast one is not', () => {
  const pacer = new ChangePacer(OPTIONS);
  pacer.finished('fast', 10_000, 50, false);
  assert.equal(pacer.delay('fast', 10_000), 400, 'a gap shorter than the wait for quiet changes nothing');
  pacer.finished('slow', 10_000, 5_000, false);
  assert.equal(pacer.delay('slow', 10_100), 19_900, 'four times as long as the check took');
  pacer.finished('huge', 10_000, 14_000, false);
  assert.equal(pacer.delay('huge', 10_000), 30_000, 'but no longer than half a minute');
  assert.equal(pacer.isResting('slow', 10_100), false, 'only a timeout rests a repo');
});

test('a repo whose check timed out rests, longer each time, until a check works', () => {
  const pacer = new ChangePacer(OPTIONS);
  assert.equal(pacer.isResting('repo', 0), false, 'never checked');
  assert.equal(pacer.finished('repo', 100_000, 15_000, true), 1, 'the first timeout in a row');
  assert.equal(pacer.isResting('repo', 129_999), true);
  assert.equal(pacer.isResting('repo', 130_000), false, 'half a minute later');
  assert.equal(pacer.delay('repo', 100_000), 30_000, 'changes wait for it too');
  pacer.started('repo');
  pacer.finished('repo', 200_000, 15_000, true);
  assert.equal(pacer.delay('repo', 200_000), 60_000, 'twice as long the second time');
  for (let i = 0; i < 10; i++) pacer.finished('repo', 300_000, 15_000, true);
  pacer.started('repo');
  assert.equal(pacer.delay('repo', 300_000), 600_000, 'at most ten minutes');
  pacer.finished('repo', 400_000, 100, false);
  assert.equal(pacer.isResting('repo', 400_000), false, 'a check that works ends it');
  pacer.finished('repo', 500_000, 15_000, true);
  assert.equal(pacer.isResting('repo', 529_999), true, 'and the count starts over');
  assert.equal(pacer.isResting('repo', 530_000), false);
  pacer.finished('gone', 500_000, 15_000, true);
  pacer.forget('gone');
  assert.equal(pacer.isResting('gone', 500_000), false);
});

test('the default pacing is used when none is given', () => {
  assert.equal(new ChangePacer().delay('repo', 0), 400);
});

test('fewer git processes run at once after a timeout, and more again as checks work', () => {
  const limit = new AdaptiveLimit(6, 3);
  assert.equal(limit.limit, 6);
  assert.equal(limit.succeeded(), 6, 'never above the user\'s limit');
  assert.equal(limit.timedOut(), 3);
  assert.equal(limit.timedOut(), 1);
  assert.equal(limit.timedOut(), 1, 'never below one');
  assert.deepEqual([limit.succeeded(), limit.succeeded(), limit.succeeded()], [1, 1, 2], 'one more after three that worked');
  limit.succeeded();
  limit.succeeded();
  assert.equal(limit.timedOut(), 1, 'a timeout starts the count over');
  assert.deepEqual([limit.succeeded(), limit.succeeded(), limit.succeeded()], [1, 1, 2]);
  limit.setMax(4);
  assert.equal(limit.limit, 4, 'a new limit from the user takes over');
  assert.equal(new AdaptiveLimit(2).timedOut(), 1);
});

test('number settings are kept in range, as VS Code doesn\'t hold them to their schema', () => {
  assert.equal(clampSetting(0, 1, 32, 6), 1);
  assert.equal(clampSetting(100, 1, 32, 6), 32);
  assert.equal(clampSetting(8, 1, 32, 6), 8);
  assert.equal(clampSetting('8', 1, 32, 6), 6, 'not a number');
  assert.equal(clampSetting(undefined, 1, 32, 6), 6);
  assert.equal(clampSetting(Number.NaN, 1, 32, 6), 6);
  assert.equal(clampSetting(100_000, 0, 1440, 5), 1440, 'a background refresh timer that would overflow');
});

test('a repo\'s signature changes with what its rows show, and with nothing else', () => {
  const view = { kind: 'dirty', badge: '1', description: '⎇ main · ●1', contextValue: 'repo dirty remote' };
  const file = { path: 'a.ts', letter: 'M', staged: false, unstaged: true };
  const base = viewSignature(view, undefined, 1_000, 'origin/main', 'abc', [file]);
  assert.equal(viewSignature({ ...view }, undefined, 1_000, 'origin/main', 'abc', [{ ...file }]), base, 'the same again');
  const others = [
    viewSignature({ ...view, description: '⎇ dev · ●1' }, undefined, 1_000, 'origin/main', 'abc', [file]),
    viewSignature({ ...view, badge: undefined }, undefined, 1_000, 'origin/main', 'abc', [file]),
    viewSignature(view, 'git status timed out', 1_000, 'origin/main', 'abc', [file]),
    viewSignature(view, undefined, 2_000, 'origin/main', 'abc', [file]),
    viewSignature(view, undefined, undefined, undefined, 'abc', [file]),
    viewSignature(view, undefined, 1_000, 'origin/main', 'abc', [{ ...file, staged: true }]),
    viewSignature(view, undefined, 1_000, 'origin/main', 'abc', [{ ...file, unstaged: false }]),
    viewSignature(view, undefined, 1_000, 'origin/main', 'abc', [{ ...file, origPath: 'b.ts' }]),
    viewSignature(view, undefined, 1_000, 'origin/main', 'abc', []),
    viewSignature(view, undefined, 1_000, 'origin/main', 'def', [file]),
    viewSignature(view, undefined, 1_000, 'origin/main', undefined, [file]),
  ];
  assert.equal(new Set([base, ...others]).size, others.length + 1);
});
