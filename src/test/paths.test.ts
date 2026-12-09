import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'path';
import { firstPartBelow, isAtOrInside, isInside, literalGlob, nameLookup, repoRelative, forgetRemoved, underOpenedFolder } from '../core/paths';

test('isInside and isAtOrInside compare whole folder names', () => {
  assert.equal(isInside('/a/b/c', '/a/b'), true);
  assert.equal(isInside('/a/b', '/a/b'), false);
  assert.equal(isInside('/a/bc', '/a/b'), false, 'a longer name is not inside');
  assert.equal(isInside('/a', '/a/b'), false);
  assert.equal(isAtOrInside('/a/b', '/a/b'), true);
  assert.equal(isAtOrInside('/a/b/c', '/a/b'), true);
});

test('the root folder contains everything', () => {
  assert.equal(isInside('/srv', '/'), true);
  assert.equal(firstPartBelow('/srv/app', '/'), 'srv');
});

test('repoRelative gives git-style paths', () => {
  assert.equal(repoRelative('/w/repo', '/w/repo/src/a.ts'), 'src/a.ts');
  assert.equal(repoRelative('/w/repo', '/w/repo'), '');
  assert.equal(firstPartBelow('/w/repo/src/a.ts', '/w'), 'repo');
});

test('literalGlob keeps glob characters in folder names literal', () => {
  assert.equal(literalGlob('app/[id]/page'), 'app/[[]id]/page');
  assert.equal(literalGlob('a*b?c{d}'), 'a[*]b[?]c[{]d[}]');
  assert.equal(literalGlob('src/utils'), 'src/utils');
});

test('underOpenedFolder gives a real path as it reads under the folder that was opened', () => {
  const folders = [[path.join(path.sep, 'private', 'var', 'ws'), path.join(path.sep, 'var', 'ws')]] as const;
  const inGit = path.join('repo', '.git', 'worktrees', 'wt');
  assert.equal(underOpenedFolder(path.join(path.sep, 'private', 'var', 'ws', inGit), folders), path.join(path.sep, 'var', 'ws', inGit));
  assert.equal(underOpenedFolder(path.join(path.sep, 'private', 'var', 'ws'), folders), path.join(path.sep, 'var', 'ws'));
  assert.equal(underOpenedFolder(path.join(path.sep, 'var', 'ws', inGit), folders), path.join(path.sep, 'var', 'ws', inGit), 'already so');
  assert.equal(underOpenedFolder(path.join(path.sep, 'elsewhere', inGit), folders), path.join(path.sep, 'elsewhere', inGit));
  assert.equal(underOpenedFolder(path.join(path.sep, 'x'), []), path.join(path.sep, 'x'));
});

test('forgetRemoved drops the removed paths and what was inside them, from maps and sets alike', () => {
  const at = (...parts: string[]) => path.join(path.sep, 'ws', ...parts);
  const removed = new Set([at('dist'), at('src', 'old.ts')]);
  const map = new Map([at('dist'), at('dist', 'a', 'b.js'), at('distant'), at('src'), at('src', 'old.ts'), at('src', 'new.ts')].map(p => [p, 1]));
  forgetRemoved(map, removed);
  assert.deepEqual([...map.keys()], [at('distant'), at('src'), at('src', 'new.ts')]);
  const set = new Set([at('dist', 'x'), at('kept')]);
  forgetRemoved(set, removed);
  assert.deepEqual([...set], [at('kept')]);
});

test('nameLookup finds a name whatever its case where the disk does', () => {
  const caseless = nameLookup(['README.md', 'src'], true);
  assert.ok(caseless('Readme.md') && caseless('src') && !caseless('lib'));
  const exact = nameLookup(['README.md', 'src'], false);
  assert.ok(exact('README.md') && !exact('Readme.md'));
});
