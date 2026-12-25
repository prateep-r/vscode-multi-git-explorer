// Integration tests of the repo store: repos appearing and going away,
// failed checks, window focus, and its settings.
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DEFAULT_PACING } from '../core/pacing';
import { Priority } from '../core/queue';
import { LARGE_WORKSPACE_REPOS, RepoStore, STARTUP_PAUSE_MS, type RepoEntry } from '../store';
import { RepoDecorationProvider } from '../views/decorations';
import { toViewUri } from '../views/viewUri';
import { at, stub, test, waitFor } from './harness';

export function registerStoreTests(): void {
  test('repos made or removed on disk, such as by git clone, are found without Refresh', async ({ store }) => {
    const cloned = at('docs', 'cloned');
    rmSync(cloned, { recursive: true, force: true });
    try {
      mkdirSync(cloned);
      execFileSync('git', ['init', '-q'], { cwd: cloned });
      await waitFor('the new repo', () => store.get(cloned));
      rmSync(at('docs', 'cloned', '.git'), { recursive: true });
      await waitFor('the repo to go when .git does', () => !store.get(cloned));
      execFileSync('git', ['init', '-q'], { cwd: cloned });
      await waitFor('the repo again', () => store.get(cloned));
      rmSync(cloned, { recursive: true });
      await waitFor('the repo to go with its folder', () => !store.get(cloned));
    } finally {
      rmSync(cloned, { recursive: true, force: true });
    }
  });

  test('a failed check shows git\'s error until the next check works', async ({ store }) => {
    const root = at('services', 'search');
    const config = vscode.workspace.getConfiguration('git');
    await config.update('path', '/nonexistent/git', vscode.ConfigurationTarget.Global);
    try {
      store.refresh(root);
      await waitFor('the error', () => store.get(root)?.error);
    } finally {
      await config.update('path', undefined, vscode.ConfigurationTarget.Global);
    }
    store.refresh(root);
    await waitFor('the error to clear', () => store.get(root)?.error === undefined && store.get(root)?.status);
    store.refresh(at('not', 'a', 'repo'));
  });

  test('looking for changes re-checks only repos whose .git changed, that failed, or that the active editor is in', async ({ store }) => {
    await waitFor('all status checks', () => store.progress().done === store.all().length && store.all().length > 0);
    const queue = (store as unknown as { queue: { onIdle(): Promise<void> } }).queue;
    await queue.onIdle();
    const inner = store as unknown as { check(entry: RepoEntry): Promise<void> };
    const check = inner.check;
    const checked: string[] = [];
    const restore = stub(inner, 'check', (entry: RepoEntry) => {
      checked.push(entry.root);
      return check.call(store, entry);
    });
    const [changed, failed] = [at('services', 'notification'), at('frontend', 'web-app')];
    try {
      await store.refreshChanged();
      await queue.onIdle();
      assert.deepEqual(checked, [], 'nothing changed');

      store.get(changed)!.fingerprint = 'stale';
      store.get(failed)!.error = 'git status timed out';
      await vscode.window.showTextDocument(vscode.Uri.file(at('services', 'search', 'README.md')));
      await store.refreshChanged();
      await queue.onIdle();
      assert.deepEqual(checked.sort(), [failed, changed, at('services', 'search')].sort());
      assert.equal(store.get(failed)!.error, undefined);
    } finally {
      restore();
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });

  test('a repo asked for while its check runs, as by a row drawn meanwhile, isn\'t checked again', async ({ store }) => {
    const entry = await waitFor('search to be checked', () => store.get(at('services', 'search'))?.status && store.get(at('services', 'search')));
    const queue = (store as unknown as { queue: { onIdle(): Promise<void> } }).queue;
    await queue.onIdle();
    const inner = store as unknown as { check(entry: RepoEntry): Promise<void> };
    const check = inner.check;
    let checks = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const restore = stub(inner, 'check', async (e: RepoEntry) => {
      if (e === entry) {
        checks++;
        await gate;
      }
      return check.call(store, e);
    });
    try {
      store.refresh(entry.root, Priority.User);
      await waitFor('the check to start', () => checks === 1);
      store.requestStatus(entry, Priority.Visible);
      release();
      await queue.onIdle();
      assert.equal(checks, 1);
    } finally {
      restore();
    }
  });

  test('the log says, with the time, what ran in the background', async () => {
    const lines: string[] = [];
    const fresh = new RepoStore({ appendLine: (l: string) => void lines.push(l) } as unknown as vscode.OutputChannel, { healthMs: 50 });
    try {
      await fresh.discover();
      const health = await waitFor('a health line', () => lines.find(l => l.includes('Health:')));
      assert.match(health, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d Health: last \d+ s \(timer \d+ ms late\): \d+ repos, git started \d+, timed out 0, /);
      assert.match(lines[0], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d Found \d+ repos/);
    } finally {
      fresh.dispose();
    }
    const written = lines.length;
    await new Promise(r => setTimeout(r, 200));
    assert.equal(lines.length, written, 'nothing more once disposed');
  });

  test('in a large workspace, the first search checks the repos on screen at once, and the rest after a pause, one at a time', async () => {
    const lines: string[] = [];
    // The rest are 5 ms apart here, in place of 250 ms.
    const fresh = new RepoStore({ appendLine: (l: string) => void lines.push(l) } as unknown as vscode.OutputChannel, { startupGapMs: 5 });
    const added = at('docs', 'added-later');
    rmSync(added, { recursive: true, force: true });
    try {
      await fresh.discover();
      assert.ok(fresh.isLarge(), `the sample has more than ${LARGE_WORKSPACE_REPOS} repos`);
      // A repo that goes away during the pause isn't checked when it ends.
      const gone = fresh.all()[1];
      (fresh as unknown as { repos: Map<string, RepoEntry> }).repos.delete(gone.root);
      const repos = fresh.all();
      assert.ok(repos.length > 0 && repos.every(r => !r.requested), 'none checked yet');
      // Coming back to the window during the pause leaves them to the coming check.
      await fresh.refreshChanged();
      assert.ok(repos.every(r => !r.requested), 'still none');
      // Drawing a repo's row asks for its decoration, which has it checked.
      const decorations = new RepoDecorationProvider(fresh);
      decorations.provideFileDecoration(toViewUri(repos[0].root));
      decorations.dispose();
      await waitFor('the repo on screen', () => repos[0].status);
      assert.ok(repos.slice(1).every(r => !r.status), 'the rest wait');
      await waitFor('the first of the rest', () => repos.slice(1).some(r => r.requested));
      const asked = repos.filter(r => r.requested).length;
      assert.ok(asked < repos.length / 2, `one at a time, not all at once: ${asked} of ${repos.length}`);
      await waitFor('the rest', () => fresh.progress().done === repos.length);
      assert.ok(!gone.requested, 'not the one that went away');

      mkdirSync(added);
      execFileSync('git', ['init', '-q'], { cwd: added });
      await fresh.discover();
      assert.ok(fresh.get(added)?.requested, 'repos found later are checked at once');
    } finally {
      fresh.dispose();
      rmSync(added, { recursive: true, force: true });
    }
    // A workspace of up to LARGE_WORKSPACE_REPOS repos checks them all at once, as before.
    const small = new RepoStore({ appendLine: () => undefined } as unknown as vscode.OutputChannel);
    const restore = stub(small, 'isLarge', () => false);
    try {
      await small.discover();
      assert.ok(small.all().length > 0 && small.all().every(r => r.requested));
    } finally {
      restore();
      small.dispose();
    }
    // Disposed during the pause, it checks nothing.
    const early = new RepoStore({ appendLine: () => undefined } as unknown as vscode.OutputChannel);
    await early.discover();
    early.dispose();
    await new Promise(r => setTimeout(r, STARTUP_PAUSE_MS + 500));
    assert.ok(early.all().every(r => !r.requested));
  });

  test('focus and the background tick re-check every repo as before, and in a large workspace only the changed ones, with the others in turn', async ({ store }) => {
    await waitFor('the repos', () => store.isLarge());
    const calls: string[] = [];
    const inner = store as unknown as { onWindowState(state: { focused: boolean }): void; onBackgroundTick(everyMs: number): void; lastFocusRefresh: number };
    const restore = [
      stub(store, 'refreshAll', () => void calls.push('all')),
      stub(store, 'refreshChanged', async () => void calls.push('changed')),
      stub(store, 'refresh', () => void calls.push('turn')),
    ];
    const focus = () => {
      inner.lastFocusRefresh = 0;
      inner.onWindowState({ focused: true });
    };
    try {
      restore.push(stub(store, 'isLarge', () => false));
      focus();
      inner.onBackgroundTick(300_000);
      assert.deepEqual(calls.splice(0), ['all', 'all'], 'a workspace of up to 100 repos');
      restore.pop()!();

      assert.ok(store.isLarge(), 'the 300-repo sample');
      focus();
      // Of the 30 minutes in which every repo has its turn, a tick of a millisecond is one repo's.
      inner.onBackgroundTick(1);
      assert.deepEqual(calls.splice(0), ['changed', 'changed', 'turn']);
    } finally {
      restore.reverse().forEach(r => r());
    }
  });

  test('the repos of a large workspace are checked in turn, one at a time, and never all at once', async () => {
    // Every repo has its turn each 400 ms here, in place of each 30 minutes.
    const fresh = new RepoStore({ appendLine: () => undefined } as unknown as vscode.OutputChannel, { fullRefreshMs: 400 });
    const inner = fresh as unknown as {
      sweep(everyMs: number): void;
      sortedRoots: string[];
      pacer: { isResting(root: string, now: number): boolean };
    };
    const turns: { root: string; priority: number; announce: boolean; at: number }[] = [];
    const restore = [stub(fresh, 'refresh', (root, priority, announce) => void turns.push({ root, priority: priority!, announce: announce!, at: Date.now() }))];
    try {
      await fresh.discover();
      turns.length = 0;
      const roots = inner.sortedRoots;
      assert.ok(roots.length > 100);

      // A tick every 4 ms is a hundredth of the time, so a hundredth of the repos, a tick apart at the least.
      const share = Math.ceil(roots.length / 100);
      inner.sweep(4);
      assert.equal(turns.length, 1, 'one at once, the rest later');
      await waitFor('the first turns', () => turns.length === share);
      assert.deepEqual(turns.map(t => t.root), roots.slice(0, share));
      assert.ok(turns.every(t => t.priority === Priority.Background && !t.announce), 'as the other checks the store starts by itself');

      // The next tick goes on where the last stopped, and leaves a repo that's resting after a timeout.
      const resting = roots[share + 1];
      restore.push(stub(inner.pacer, 'isResting', root => root === resting));
      turns.length = 0;
      inner.sweep(4);
      await waitFor('the next turns', () => turns.length === share - 1);
      await new Promise(r => setTimeout(r, 50));
      assert.deepEqual(turns.map(t => t.root), roots.slice(share, share * 2).filter(root => root !== resting));
      restore.pop()!();

      // A tick as long as the whole time, or longer, gives every repo its turn, spread over the tick.
      turns.length = 0;
      inner.sweep(800);
      await waitFor('a few turns', () => turns.length >= 3);
      assert.ok(turns.length < roots.length / 2, 'not all at once');
      assert.ok(turns[2].at - turns[0].at >= 3, 'with time between them');
      // A new tick takes over from the last one, and going away stops it.
      inner.sweep(800);
      fresh.dispose();
      const stopped = turns.length;
      await new Promise(r => setTimeout(r, 50));
      assert.equal(turns.length, stopped);

      // With no repos left, a turn checks nothing.
      inner.sortedRoots = [];
      turns.length = 0;
      inner.sweep(4);
      assert.deepEqual(turns.map(t => t.root), [undefined]);
    } finally {
      restore.reverse().forEach(r => r());
      fresh.dispose();
    }
  });

  test('a check of a submodule re-checks the repo it is in, whose status shows it', async ({ store }) => {
    const parent = at('docs', 'with-sub');
    rmSync(parent, { recursive: true, force: true });
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'ignore' });
    try {
      mkdirSync(parent);
      git(parent, 'init', '-q');
      git(parent, 'submodule', 'add', '-q', at('services', 'search'), 'search');
      const sub = path.join(parent, 'search');
      await store.discover();
      await waitFor('both repos', () => store.get(parent) && store.get(sub)?.isSubmodule);
      const queue = (store as unknown as { queue: { onIdle(): Promise<void> } }).queue;
      // Let the checks set off by the watcher, for the files git just wrote, run first.
      await new Promise(r => setTimeout(r, 1500));
      await queue.onIdle();
      const inner = store as unknown as { check(entry: RepoEntry): Promise<void> };
      const check = inner.check;
      const checked: string[] = [];
      const restore = stub(inner, 'check', (entry: RepoEntry) => {
        checked.push(entry.root);
        return check.call(store, entry);
      });
      try {
        store.refresh(sub);
        await queue.onIdle();
        await new Promise(r => setTimeout(r, 200));
        await queue.onIdle();
        assert.deepEqual(checked, [sub, parent]);
        checked.length = 0;
        store.refresh(parent);
        await queue.onIdle();
        assert.deepEqual(checked, [parent], 'not the other way round');
      } finally {
        restore();
      }
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test('a check that finds a repo as it was draws nothing again, unless the check was asked for', async ({ store }) => {
    const root = at('services', 'search');
    await waitFor('search to be checked', () => store.get(root)?.status);
    const queue = (store as unknown as { queue: { onIdle(): Promise<void> } }).queue;
    await queue.onIdle();
    const told: string[] = [];
    const sub = store.onDidChangeRepos(roots => void told.push(...roots));
    try {
      // As the store checks by itself: after a file changed, on focus and in the background.
      store.refresh(root, Priority.User, false);
      await queue.onIdle();
      await new Promise(r => setTimeout(r, 300));
      assert.ok(!told.includes(root), 'nothing changed, so nothing to draw');
      store.refresh(root);
      await waitFor('the check that was asked for', () => told.includes(root));
      told.length = 0;
      // Refresh in the view's title bar asks for every repo.
      store.refreshAll(Priority.User);
      await waitFor('every repo', () => told.includes(root));
    } finally {
      sub.dispose();
      await queue.onIdle();
    }
  });

  test('a search that finds the same repos draws nothing again, unless the search was asked for', async ({ store }) => {
    await store.discover();
    let told = 0;
    const sub = store.onDidDiscover(() => void told++);
    try {
      await store.discover();
      assert.equal(told, 0, 'as when a file is made in a folder outside any repo');
      await store.discover(true);
      assert.equal(told, 1, 'as for Refresh, or a setting that changes what the rows say');
    } finally {
      sub.dispose();
    }
  });

  test('a new file where repos are searched for starts no search, as only a folder can hold a repo', async ({ store }) => {
    const inner = store as unknown as { discover(announce?: boolean): Promise<void>; scheduleDiscover(created?: string): void };
    const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
    const file = at('docs', 'made-by-test.txt');
    const folder = at('docs', 'made-by-test');
    await store.discover();
    await pause(1000);
    let searches = 0;
    const discover = inner.discover;
    const restore = stub(inner, 'discover', (announce?: boolean) => {
      searches++;
      return discover.call(store, announce);
    });
    try {
      writeFileSync(file, 'one\n');
      // Gone again before the search is due.
      inner.scheduleDiscover(at('docs', 'never-there'));
      await pause(1500);
      assert.equal(searches, 0, 'a file, as a build writes by the thousand in a workspace folder that\'s a repo');
      mkdirSync(folder);
      await waitFor('a search for a new folder', () => searches === 1);
      await pause(1000);
      // Too many to look at each: just search.
      for (let i = 0; i <= 100; i++) inner.scheduleDiscover(at('docs', `made-by-test-${i}.txt`));
      await waitFor('a search after many new files', () => searches === 2);
    } finally {
      restore();
      rmSync(file, { force: true });
      rmSync(folder, { recursive: true, force: true });
      await pause(1000);
    }
  });

  test('repos whose check timed out rest before the next, and fewer are checked at once meanwhile', async () => {
    const pacing = { ...DEFAULT_PACING, debounceMs: 20, maxWaitMs: 50, retryMs: 400, maxRetryMs: 400 };
    // No git status finishes in a millisecond, so every check times out.
    const fresh = new RepoStore({ appendLine: () => undefined } as unknown as vscode.OutputChannel, { statusTimeoutMs: 1, pacing });
    const inner = fresh as unknown as {
      check(entry: RepoEntry): Promise<void>;
      scheduleRefresh(root: string): void;
      queue: { concurrency: number; onIdle(): Promise<void> };
      pacer: { finished(key: string, now: number, durationMs: number, timedOut: boolean): void; forget(key: string): void };
    };
    const [active, other] = [at('services', 'search'), at('services', 'notification')];
    let restore = () => {};
    try {
      await fresh.discover();
      const allowed = inner.queue.concurrency;
      fresh.refresh(active);
      await waitFor('the first timeout', () => fresh.get(active)?.error);
      assert.match(fresh.get(active)!.error!, /timed out/);
      const halved = Math.max(1, Math.floor(allowed / 2));
      assert.equal(inner.queue.concurrency, halved, 'half as many at once');
      await inner.check(fresh.get(active)!);
      assert.equal(inner.queue.concurrency, halved, 'a repo that times out again counts once');
      // A repo that went away while git ran isn't remembered.
      await inner.check({ ...fresh.get(active)!, root: at('services', 'gone-meanwhile') });
      assert.equal(inner.queue.concurrency, halved);
      fresh.refresh(other);
      await waitFor('the second timeout', () => fresh.get(other)?.error);

      const checked: string[] = [];
      restore = stub(inner, 'check', async (entry: RepoEntry) => void checked.push(entry.root));
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(active, 'README.md')));
      fresh.refreshAll();
      await fresh.refreshChanged();
      await inner.queue.onIdle();
      assert.ok(checked.length > 0, 'the others are checked');
      assert.ok(!checked.includes(active) && !checked.includes(other), 'the two that timed out are left alone');
      fresh.refreshAll(Priority.User);
      await inner.queue.onIdle();
      assert.ok(checked.includes(active) && checked.includes(other), 'unless the user asks');

      // A file changes, and before its check starts another one times out: the check waits out the rest.
      checked.length = 0;
      inner.pacer.forget(active);
      const started = Date.now();
      inner.scheduleRefresh(active);
      inner.pacer.finished(active, Date.now(), 1, true);
      await waitFor('the check after the rest', () => checked.includes(active));
      assert.ok(Date.now() - started >= 350, 'not before the repo has rested');
    } finally {
      fresh.dispose();
      restore();
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }
  });

  test('changes to files git ignores, such as logs and a build\'s output, don\'t have the repo checked', async ({ store }) => {
    const root = at('services', 'notification');
    await waitFor('the repo to be checked', () => store.get(root)?.status);
    const inner = store as unknown as {
      check(entry: RepoEntry): Promise<void>;
      scheduleRefresh(root: string, fsPath?: string): void;
      queue: { onIdle(): Promise<void> };
      debounce: Map<string, unknown>;
      ignoreMemos: Map<string, { get(fsPath: string): boolean | undefined }>;
    };
    const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
    const exclude = path.join(root, '.git', 'info', 'exclude');
    const before = readFileSync(exclude, 'utf8');
    const made = ['a.testlog', 'b.testlog', 'shown-by-test.txt', 'ignore-test'].map(name => path.join(root, name));
    const check = inner.check;
    let checks = 0;
    let restore = () => {};
    const config = vscode.workspace.getConfiguration('git');
    try {
      writeFileSync(exclude, `${before}\n*.testlog\nignore-test/\n`);
      // Let the check that change sets off run first.
      await pause(1500);
      await inner.queue.onIdle();
      restore = stub(inner, 'check', (entry: RepoEntry) => {
        if (entry.root === root) checks++;
        return check.call(store, entry);
      });

      writeFileSync(made[0], 'one\n');
      await pause(1500);
      assert.equal(checks, 0, 'git is asked whether it ignores the file, and it does');
      writeFileSync(made[0], 'two\n');
      mkdirSync(made[3]);
      writeFileSync(path.join(made[3], '.gitignore'), '');
      await pause(1500);
      assert.equal(checks, 0, 'remembered, and so is a new folder it ignores');

      writeFileSync(made[2], 'one\n');
      await waitFor('a check for a file git shows', () => checks === 1);
      await inner.queue.onIdle();
      writeFileSync(made[2], 'two\n');
      await waitFor('and for its next change', () => checks === 2);
      await inner.queue.onIdle();

      // Too many files to ask about: just check.
      for (let i = 0; i <= 200; i++) inner.scheduleRefresh(root, path.join(root, `n${i}.testlog`));
      await waitFor('a check after many changes', () => checks === 3);
      await inner.queue.onIdle();

      // A build writes more files than that to a folder git ignores: checked once, and git says the folder is ignored.
      inner.ignoreMemos.delete(root);
      for (let i = 0; i <= 200; i++) inner.scheduleRefresh(root, path.join(made[3], 'deep', `built${i}.js`));
      await waitFor('a check for the first of them', () => checks === 4);
      await waitFor('the folder to be known', () => inner.ignoreMemos.get(root)?.get(path.join(made[3], 'later.js')));
      await inner.queue.onIdle();
      for (let i = 0; i < 500; i++) inner.scheduleRefresh(root, path.join(made[3], 'deep', 'er', `more${i}.js`));
      assert.equal(inner.debounce.has(root), false, 'the rest wait for nothing');
      await pause(1500);
      assert.equal(checks, 4, 'and start no git');

      // When git can't be asked, the repo is checked, which shows why.
      await config.update('path', '/nonexistent/git', vscode.ConfigurationTarget.Global);
      writeFileSync(made[1], '');
      await waitFor('the error', () => store.get(root)?.error);
      const failed = checks;
      for (let i = 0; i <= 200; i++) inner.scheduleRefresh(root, path.join(root, `m${i}.testlog`));
      await waitFor('a check after many changes, though git can\'t say which it ignores', () => checks > failed);
      await inner.queue.onIdle();
    } finally {
      await config.update('path', undefined, vscode.ConfigurationTarget.Global);
      restore();
      for (const file of made) rmSync(file, { recursive: true, force: true });
      writeFileSync(exclude, before);
      store.refresh(root);
      await waitFor('the repo as it was', () => store.get(root)?.error === undefined && store.get(root)?.status?.changedFiles === 0);
    }
  });

  test('a commit in a linked worktree, kept inside another repo\'s .git, updates the worktree', async ({ store }) => {
    const main = at('services', 'notification');
    const linked = at('docs', 'linked-wt');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'ignore' });
    rmSync(linked, { recursive: true, force: true });
    try {
      git(main, 'worktree', 'add', '-q', '-b', 'linked-wt', linked);
      // A search asked for while one runs is followed by another, which sees what the first may have missed.
      await Promise.all([store.discover(), store.discover()]);
      await waitFor('the worktree', () => store.get(linked)?.status);
      assert.ok(store.get(linked)!.cheap?.gitDir?.includes(path.join('.git', 'worktrees')));
      // Searching again keeps what's known of it.
      (store as unknown as { reindex(): void }).reindex();

      // Staging and committing write only to its git directory, which is in the main repo's.
      writeFileSync(path.join(linked, 'made-in-worktree.txt'), '');
      await waitFor('the new file', () => store.get(linked)?.status?.untracked === 1);
      git(linked, 'add', 'made-in-worktree.txt');
      await waitFor('the staged file', () => store.get(linked)?.status?.staged === 1);
      git(linked, 'commit', '-q', '-m', 'In the worktree');
      await waitFor('the commit', () => store.get(linked)?.status?.changedFiles === 0);

      // It has the main repo's branches and tags: one written there tells what's open of the worktree to read again.
      const written: string[] = [];
      const listening = store.onDidChangeGit(root => written.push(root));
      try {
        git(main, 'tag', 'seen-in-worktree');
        await waitFor('the tag', () => written.includes(linked));
      } finally {
        listening.dispose();
        git(main, 'tag', '-d', 'seen-in-worktree');
      }

      // It reads the main repo's info/exclude: a file it stops ignoring shows without being touched.
      const exclude = path.join(main, '.git', 'info', 'exclude');
      const before = readFileSync(exclude, 'utf8');
      try {
        writeFileSync(exclude, `${before}\n*.skipped\n`);
        writeFileSync(path.join(linked, 'a.skipped'), '');
        await new Promise(resolve => setTimeout(resolve, 1_500));
        assert.equal(store.get(linked)!.status!.untracked, 0, 'ignored');
        writeFileSync(exclude, before);
        await waitFor('the file no longer ignored', () => store.get(linked)?.status?.untracked === 1);
      } finally {
        writeFileSync(exclude, before);
      }
    } finally {
      execFileSync('git', ['worktree', 'remove', '--force', linked], { cwd: main, stdio: 'ignore' });
      execFileSync('git', ['branch', '-q', '-D', 'linked-wt'], { cwd: main, stdio: 'ignore' });
      await store.discover();
      await waitFor('the worktree to go', () => !store.get(linked));
    }
  });

  test('coming back to the window looks for changes, at most every 10 seconds, per refreshOnFocus', async ({ store }) => {
    await waitFor('the repos', () => store.isLarge());
    let refreshed = 0;
    const restore = stub(store, 'refreshChanged', async () => void refreshed++);
    const windowState = (focused: boolean) => (store as unknown as { onWindowState(state: { focused: boolean }): void }).onWindowState({ focused });
    const focus = () => windowState(true);
    const config = vscode.workspace.getConfiguration('multiGitExplorer');
    try {
      (store as unknown as { lastFocusRefresh: number }).lastFocusRefresh = 0;
      windowState(false);
      assert.equal(refreshed, 0, 'leaving the window looks for nothing');
      focus();
      focus();
      assert.equal(refreshed, 1, 'not again within 10 seconds');
      (store as unknown as { lastFocusRefresh: number }).lastFocusRefresh = 0;
      await config.update('refreshOnFocus', false, vscode.ConfigurationTarget.Global);
      focus();
      assert.equal(refreshed, 1, 'off');
    } finally {
      await config.update('refreshOnFocus', undefined, vscode.ConfigurationTarget.Global);
      restore();
    }
  });

  test('settings take effect at once: concurrency, untracked files and background refresh', async ({ store }) => {
    let refreshed = 0;
    const restore = stub(store, 'refreshAll', () => void refreshed++);
    const config = vscode.workspace.getConfiguration('multiGitExplorer');
    const queue = (store as unknown as { queue: { concurrency: number } }).queue;
    const timer = () => (store as unknown as { backgroundTimer?: NodeJS.Timeout }).backgroundTimer;
    try {
      await config.update('maxConcurrency', 2, vscode.ConfigurationTarget.Global);
      assert.equal(queue.concurrency, 2);
      await config.update('countUntracked', false, vscode.ConfigurationTarget.Global);
      assert.equal(refreshed, 1, 'every repo is checked again');
      await config.update('backgroundRefreshMinutes', 0, vscode.ConfigurationTarget.Global);
      const off = timer();
      await config.update('backgroundRefreshMinutes', 1, vscode.ConfigurationTarget.Global);
      assert.notEqual(timer(), off, 'a new timer');
    } finally {
      for (const key of ['maxConcurrency', 'countUntracked', 'backgroundRefreshMinutes']) {
        await config.update(key, undefined, vscode.ConfigurationTarget.Global);
      }
      restore();
    }
  });
}
