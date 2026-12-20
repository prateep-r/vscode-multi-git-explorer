import assert from 'node:assert/strict';
import { test } from 'node:test';
import { healthLine, logTime } from '../core/health';

test('the log shows local time to the second', () => {
  assert.equal(logTime(new Date(2026, 11, 5, 9, 3, 7)), '2026-12-05 09:03:07');
});

test('the health line says what ran since the last one', () => {
  const line = healthLine({
    elapsedMs: 312_400,
    lateMs: 12_400,
    repos: 170,
    gitStarted: 181,
    gitTimedOut: 13,
    gitSlowestMs: 15_004.2,
    gitRunning: 6,
    queued: 40,
    waiting: 3,
    fileEvents: 9_120,
    heapBytes: 256 * 1024 * 1024,
    rssBytes: 1_300 * 1024 * 1024,
  });
  assert.equal(
    line,
    'Health: last 312 s (timer 12400 ms late): 170 repos, git started 181, timed out 13, slowest 15004 ms, running 6; ' +
      'checks queued 40, repos waiting 3; file events 9120; host heap 256 MB, rss 1300 MB',
  );
});
