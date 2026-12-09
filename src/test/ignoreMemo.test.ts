import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IgnoreMemo } from '../core/ignoreMemo';

test('remembers what git said of the paths asked about, and nothing of the rest', () => {
  const memo = new IgnoreMemo();
  assert.deepEqual(memo.unknown(['/r/app.log', '/r/src/a.ts']), ['/r/app.log', '/r/src/a.ts']);
  memo.learn(['/r/app.log', '/r/src/a.ts'], new Set(['/r/app.log']));
  assert.equal(memo.get('/r/app.log'), true);
  assert.equal(memo.get('/r/src/a.ts'), false);
  assert.equal(memo.get('/r/src/b.ts'), undefined, 'never asked');
  assert.deepEqual(memo.unknown(new Set(['/r/app.log', '/r/src/b.ts'])), ['/r/src/b.ts']);
});

test('forgets everything rather than grow past its limit', () => {
  const memo = new IgnoreMemo(3);
  memo.learn(['/r/a', '/r/b'], new Set(['/r/a']));
  memo.learn(['/r/c'], new Set());
  assert.equal(memo.get('/r/a'), true, 'three fit');
  memo.learn(['/r/d'], new Set(['/r/d']));
  assert.equal(memo.get('/r/a'), undefined);
  assert.equal(memo.get('/r/d'), true);
});
