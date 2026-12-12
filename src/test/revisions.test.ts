import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import * as path from 'path';
import { existsAt, INDEX, isUnmerged, listFileCommits, listRefs, parseFileLog, parseRevisionRefs } from '../core/revisions';
import { git, makeRepo, makeTempDir, write } from './helpers';

let tmp: ReturnType<typeof makeTempDir>;
before(() => (tmp = makeTempDir()));
after(() => tmp.cleanup());

test('parseRevisionRefs sorts refs into branches, remote branches and tags, and finds what the current branch follows', () => {
  const lines = [
    ['refs/heads/feat/sso', '2 hours ago', '*', 'origin/feat/sso', 'refs/remotes/origin/feat/sso'],
    ['refs/heads/main', '3 days ago', ' ', 'origin/main', 'refs/remotes/origin/main'],
    ['refs/remotes/origin/HEAD', '3 days ago', ' ', '', ''],
    ['refs/remotes/origin/feat/sso', '2 hours ago', ' ', '', ''],
    ['refs/remotes/origin/fix/HEAD', '3 days ago', ' ', '', ''],
    ['refs/remotes/origin/main', '3 days ago', ' ', '', ''],
    ['refs/tags/v1.0.0', '2 weeks ago', ' ', '', ''],
  ];
  assert.deepEqual(parseRevisionRefs(lines.map(l => l.join('\0')).join('\n') + '\n'), {
    local: [
      { name: 'feat/sso', full: 'refs/heads/feat/sso', when: '2 hours ago' },
      { name: 'main', full: 'refs/heads/main', when: '3 days ago' },
    ],
    remote: [
      { name: 'origin/feat/sso', full: 'refs/remotes/origin/feat/sso', when: '2 hours ago' },
      // Only a remote's own HEAD is left out, not a branch that ends the same.
      { name: 'origin/fix/HEAD', full: 'refs/remotes/origin/fix/HEAD', when: '3 days ago' },
      { name: 'origin/main', full: 'refs/remotes/origin/main', when: '3 days ago' },
    ],
    tags: [{ name: 'v1.0.0', full: 'refs/tags/v1.0.0', when: '2 weeks ago' }],
    current: 'feat/sso',
    upstream: { name: 'origin/feat/sso', full: 'refs/remotes/origin/feat/sso' },
  });
  const alone = parseRevisionRefs(['refs/heads/main', 'now', '*', '', ''].join('\0'));
  assert.equal(alone.current, 'main');
  assert.equal(alone.upstream, undefined, 'a branch that follows none');
  const pruned = parseRevisionRefs(['refs/heads/main', 'now', '*', 'origin/main', 'refs/remotes/origin/main'].join('\0'));
  assert.equal(pruned.upstream, undefined, 'the branch it follows is gone');
  assert.deepEqual(parseRevisionRefs(''), { local: [], remote: [], tags: [] });
});

test('parseFileLog reads each commit with what the file was called in it', () => {
  const log = '\x01aaaa\0aa\0Rename it\0Ann\x002 days ago\n\nnew.ts\n\x01bbbb\0bb\0Add it\0Bob\x003 days ago\n\nold.ts\n\x01cccc\0cc\0Merge\0Cy\x004 days ago\n';
  assert.deepEqual(parseFileLog(log, 'new.ts'), [
    { hash: 'aaaa', short: 'aa', subject: 'Rename it', author: 'Ann', when: '2 days ago', paths: ['new.ts'] },
    { hash: 'bbbb', short: 'bb', subject: 'Add it', author: 'Bob', when: '3 days ago', paths: ['old.ts'] },
    // git names no file for a merge: it's what the commit after it calls the file.
    { hash: 'cccc', short: 'cc', subject: 'Merge', author: 'Cy', when: '4 days ago', paths: ['old.ts'] },
  ]);
  const merges = ['\x01m1\0m\0Merge\0A\0now\n', '\x01c1\0c\0Rename\0A\0now\n\nnew.ts\n', '\x01m2\0m\0Merge\0A\0now\n', '\x01c2\0c\0Add\0A\0now\n\nold.ts\n'];
  assert.deepEqual(parseFileLog(merges.join(''), 'newest.ts').map(c => c.paths), [['newest.ts', 'new.ts'], ['new.ts'], ['new.ts', 'old.ts'], ['old.ts']]);
  assert.deepEqual(parseFileLog(merges[0], 'only.ts')[0].paths, ['only.ts']);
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
  assert.deepEqual(commits.map(c => [c.subject, ...c.paths]), [['Rename it', 'ชื่อใหม่.txt'], ['Add it', 'old name.txt']]);
  assert.equal(commits[0].author, 'Test');
  assert.equal((await listFileCommits(repo, 'ชื่อใหม่.txt', 1)).length, 1, 'no more than asked for');
  assert.deepEqual(await listFileCommits(repo, 'never-added.txt'), []);
  assert.deepEqual(await listFileCommits(path.join(tmp.dir, 'not-a-repo'), 'a.txt'), [], 'git failing gives none');

  assert.equal(await existsAt(repo, 'HEAD', 'ชื่อใหม่.txt'), true);
  assert.equal(await existsAt(repo, 'v1', 'ชื่อใหม่.txt'), false, 'it had another name then');
  assert.equal(await existsAt(repo, commits[1].hash, commits[1].paths[0]), true);
  assert.equal(await existsAt(repo, 'no-such-branch', 'README.md'), false);
  assert.equal(await existsAt(repo, '--help', 'README.md'), false, 'never an option');
  write(path.join(repo, 'new.txt'));
  assert.equal(await existsAt(repo, INDEX, 'new.txt'), false);
  git(repo, 'add', 'new.txt');
  assert.equal(await existsAt(repo, INDEX, 'new.txt'), true, 'staged');

  // A branch and a tag of one name: each is read by its full name.
  git(repo, 'tag', 'topic', 'v1');
  const again = await listRefs(repo);
  const full = (list: typeof again.local) => list.find(r => r.name === 'topic')!.full;
  assert.equal(await existsAt(repo, full(again.local), 'ชื่อใหม่.txt'), true);
  assert.equal(await existsAt(repo, full(again.tags), 'ชื่อใหม่.txt'), false);

  // A folder that has the file's name in another commit isn't the file.
  write(path.join(repo, 'docs', 'a.txt'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'Add docs');
  assert.equal(await existsAt(repo, 'HEAD', 'docs'), false);
  assert.equal(await existsAt(repo, 'HEAD', 'docs/a.txt'), true);

  // A file in a conflict has nothing staged.
  assert.equal(await isUnmerged(repo, 'new.txt'), false);
  git(repo, 'checkout', '-q', '-b', 'other', 'HEAD~1');
  write(path.join(repo, 'new.txt'), 'theirs\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'Add another new');
  assert.throws(() => git(repo, 'merge', '-q', 'main'));
  assert.deepEqual([await existsAt(repo, INDEX, 'new.txt'), await isUnmerged(repo, 'new.txt')], [false, true]);
  assert.equal(await isUnmerged(path.join(tmp.dir, 'not-a-repo'), 'new.txt'), false, 'git failing gives no');
});
