import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import * as path from 'path';
import { existsAt, INDEX, listFileCommits, listRefs, parseFileLog, parseRevisionRefs } from '../core/revisions';
import { git, makeRepo, makeTempDir, write } from './helpers';

let tmp: ReturnType<typeof makeTempDir>;
before(() => (tmp = makeTempDir()));
after(() => tmp.cleanup());

test('parseRevisionRefs sorts refs into branches, remote branches and tags, and finds what the current branch follows', () => {
  const lines = [
    ['refs/heads/feat/sso', '2 hours ago', '*', 'origin/feat/sso'],
    ['refs/heads/main', '3 days ago', ' ', 'origin/main'],
    ['refs/remotes/origin/HEAD', '3 days ago', ' ', ''],
    ['refs/remotes/origin/main', '3 days ago', ' ', ''],
    ['refs/tags/v1.0.0', '2 weeks ago', ' ', ''],
  ];
  assert.deepEqual(parseRevisionRefs(lines.map(l => l.join('\0')).join('\n') + '\n'), {
    local: [{ name: 'feat/sso', when: '2 hours ago' }, { name: 'main', when: '3 days ago' }],
    remote: [{ name: 'origin/main', when: '3 days ago' }],
    tags: [{ name: 'v1.0.0', when: '2 weeks ago' }],
    current: 'feat/sso',
    upstream: 'origin/feat/sso',
  });
  const alone = parseRevisionRefs(['refs/heads/main', 'now', '*', ''].join('\0'));
  assert.equal(alone.current, 'main');
  assert.equal(alone.upstream, undefined, 'a branch that follows none');
  assert.deepEqual(parseRevisionRefs(''), { local: [], remote: [], tags: [] });
});

test('parseFileLog reads each commit with what the file was called in it', () => {
  const log = '\x01aaaa\0aa\0Rename it\0Ann\x002 days ago\n\nnew.ts\n\x01bbbb\0bb\0Add it\0Bob\x003 days ago\n\nold.ts\n\x01cccc\0cc\0Merge\0Cy\x004 days ago\n';
  assert.deepEqual(parseFileLog(log, 'new.ts'), [
    { hash: 'aaaa', short: 'aa', subject: 'Rename it', author: 'Ann', when: '2 days ago', path: 'new.ts' },
    { hash: 'bbbb', short: 'bb', subject: 'Add it', author: 'Bob', when: '3 days ago', path: 'old.ts' },
    { hash: 'cccc', short: 'cc', subject: 'Merge', author: 'Cy', when: '4 days ago', path: 'new.ts' },
  ]);
  assert.deepEqual(parseFileLog('', 'new.ts'), []);
});

test('refs, a file\'s commits through a rename, and where the file is, in a real repo', async () => {
  const repo = makeRepo(path.join(tmp.dir, 'repo'));
  write(path.join(repo, 'old name.txt'), 'one\ntwo\nthree\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'Add it');
  git(repo, 'tag', 'v1');
  git(repo, 'mv', 'old name.txt', 'ชื่อใหม่.txt');
  git(repo, 'commit', '-q', '-m', 'Rename it');
  git(repo, 'branch', 'topic');

  const refs = await listRefs(repo);
  assert.deepEqual(refs.local.map(r => r.name).sort(), ['main', 'topic']);
  assert.deepEqual(refs.tags.map(r => r.name), ['v1']);
  assert.deepEqual([refs.current, refs.upstream, refs.remote.length], ['main', undefined, 0]);

  const commits = await listFileCommits(repo, 'ชื่อใหม่.txt');
  assert.deepEqual(commits.map(c => [c.subject, c.path]), [['Rename it', 'ชื่อใหม่.txt'], ['Add it', 'old name.txt']]);
  assert.equal(commits[0].author, 'Test');
  assert.equal((await listFileCommits(repo, 'ชื่อใหม่.txt', 1)).length, 1, 'no more than asked for');
  assert.deepEqual(await listFileCommits(repo, 'never-added.txt'), []);
  assert.deepEqual(await listFileCommits(path.join(tmp.dir, 'not-a-repo'), 'a.txt'), [], 'git failing gives none');

  assert.equal(await existsAt(repo, 'HEAD', 'ชื่อใหม่.txt'), true);
  assert.equal(await existsAt(repo, 'v1', 'ชื่อใหม่.txt'), false, 'it had another name then');
  assert.equal(await existsAt(repo, commits[1].hash, commits[1].path), true);
  assert.equal(await existsAt(repo, 'no-such-branch', 'README.md'), false);
  assert.equal(await existsAt(repo, '--help', 'README.md'), false, 'never an option');
  write(path.join(repo, 'new.txt'));
  assert.equal(await existsAt(repo, INDEX, 'new.txt'), false);
  git(repo, 'add', 'new.txt');
  assert.equal(await existsAt(repo, INDEX, 'new.txt'), true, 'staged');
});
