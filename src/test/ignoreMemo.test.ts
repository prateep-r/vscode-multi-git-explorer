import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IgnoreMemo, foldersAbove } from '../core/ignoreMemo';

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

test('a folder git ignores answers for everything below it, a folder it doesn\'t for nothing', () => {
  const memo = new IgnoreMemo();
  memo.learn(['/r/out', '/r/src', '/r/src/a.ts'], new Set(['/r/out']));
  assert.equal(memo.get('/r/out/deep/er/x.txt'), true, 'however deep');
  assert.equal(memo.get('/r/out'), true);
  assert.equal(memo.get('/r/outer/x.txt'), undefined, 'a name that only starts the same');
  assert.equal(memo.get('/r/src/b.ts'), undefined, 'a file in a folder that isn\'t ignored may still be');
  assert.deepEqual(memo.unknown(['/r/out/new.txt', '/r/src/b.ts']), ['/r/src/b.ts']);
});

test('the folders above changed files are asked about with them, each once, up to the repo', () => {
  assert.deepEqual(foldersAbove('/r', ['/r/out/a/x.txt', '/r/out/a/y.txt', '/r/out/b.txt', '/r/top.txt']), ['/r/out/a', '/r/out']);
  assert.deepEqual(foldersAbove('/r', []), []);
});
