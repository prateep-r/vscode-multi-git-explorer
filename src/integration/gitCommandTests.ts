// Integration tests of the git commands on repo rows: finding the repo, fetch,
// pull and push, Switch Branch, View All Changes, and the filters. They change
// the sample repos (switching branches and pushing), so they run last.
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { Priority } from '../core/queue';
import type { RepoStore } from '../store';
import type { ExplorerNode } from '../views/repoExplorer';
import type { ReposNode } from '../views/reposView';
import { at, stub, test, waitFor } from './harness';

const git = (rel: string, ...args: string[]) => execFileSync('git', args, { cwd: at(rel), encoding: 'utf8' }).trim();
const run = (command: string, ...args: unknown[]) => vscode.commands.executeCommand(command, ...args);

type Answer = string | (() => string);
type Shown = { kind: string; text: string; buttons: string[] };

/** Messages shown while `fn` runs, answering each kind with the given button. */
async function messages(answers: { warning?: Answer; error?: Answer; info?: Answer }, fn: () => PromiseLike<unknown>): Promise<Shown[]> {
  const shown: Shown[] = [];
  const answer = (kind: 'warning' | 'error' | 'info') => (async (text: string, ...rest: unknown[]) => {
    const buttons = rest.filter((r): r is string => typeof r === 'string');
    shown.push({ kind, text, buttons });
    const given = answers[kind];
    const button = typeof given === 'function' ? given() : given;
    return button && buttons.includes(button) ? button : undefined;
  }) as never;
  const restore = [
    stub(vscode.window, 'showWarningMessage', answer('warning')),
    stub(vscode.window, 'showErrorMessage', answer('error')),
    stub(vscode.window, 'showInformationMessage', answer('info')),
  ];
  try {
    await fn();
    // Let follow-up dialogs, such as Show Details, open.
    await new Promise(r => setTimeout(r, 50));
  } finally {
    restore.forEach(r => r());
  }
  return shown;
}

/** Intercepts one VS Code command while `fn` runs, recording its arguments. */
async function intercept(id: string, fn: () => PromiseLike<unknown>): Promise<unknown[][]> {
  const calls: unknown[][] = [];
  const execute = vscode.commands.executeCommand;
  const restore = stub(vscode.commands, 'executeCommand', ((command: string, ...args: unknown[]) => {
    if (command !== id) return execute(command, ...args);
    calls.push(args);
    return Promise.resolve();
  }) as typeof vscode.commands.executeCommand);
  try {
    await fn();
  } finally {
    restore();
  }
  return calls;
}

/** Runs `fn` with `git.path` pointing nowhere, so every git command fails. */
async function withBrokenGit(fn: () => PromiseLike<unknown>): Promise<void> {
  const config = vscode.workspace.getConfiguration('git');
  await config.update('path', '/nonexistent/git', vscode.ConfigurationTarget.Global);
  try {
    await fn();
  } finally {
    await config.update('path', undefined, vscode.ConfigurationTarget.Global);
  }
}

async function settled(store: RepoStore, rel: string, check: (head: string | undefined) => boolean): Promise<void> {
  store.refresh(at(rel), Priority.User);
  await waitFor(`${rel} to update`, () => check(store.get(at(rel))?.status?.branch.head));
}

export function registerGitCommandTests(): void {
  test('repo commands find their repo from a URI, a file tree row, a Git Repositories row, or the active file', async ({ store }) => {
    const clipboard = await vscode.env.clipboard.readText();
    const copied = async (arg: unknown) => {
      await run('multiGitExplorer.copyBranch', arg);
      return vscode.env.clipboard.readText();
    };
    try {
      assert.equal(await copied(vscode.Uri.file(at('services/api-gateway'))), 'main');
      const row: ExplorerNode = { uri: vscode.Uri.file(at('services/auth-service/src')), isDir: true };
      assert.equal(await copied(row), 'feat/sso', 'a folder inside a repo');
      const reposRow: ReposNode = { type: 'repo', root: at('services/mobile-api') };
      assert.equal(await copied(reposRow), 'fix/login');
      await waitFor('design-system status', () => store.get(at('frontend/design-system'))?.status);
      assert.match(await copied(vscode.Uri.file(at('frontend/design-system'))), /^[0-9a-f]{7,}$/, 'a detached HEAD copies its commit');
      await vscode.window.showTextDocument(vscode.Uri.file(at('services/notification/keep.log')));
      assert.equal(await copied(undefined), 'main', 'the active file\'s repo');
      const shown = await messages({}, () => run('multiGitExplorer.copyBranch', vscode.Uri.file(at('docs'))));
      assert.deepEqual(shown.map(m => m.text), ['Multi-Git Explorer: this folder is not a git repository.']);
      const group: ReposNode = { type: 'group', key: 'clean' };
      assert.equal((await messages({}, () => run('multiGitExplorer.copyBranch', group))).length, 0, 'a group row means the active file');
    } finally {
      await vscode.env.clipboard.writeText(clipboard);
      await run('workbench.action.closeAllEditors');
    }
  });

  test('Open Terminal, Open in New Window, Scan This Folder and Refresh', async ({ store }) => {
    await run('multiGitExplorer.openTerminal', vscode.Uri.file(at('services/search')));
    const terminal = vscode.window.terminals.find(t => t.name === 'search');
    assert.ok(terminal, 'a terminal named after the repo');
    terminal.dispose();

    const opened = await intercept('vscode.openFolder', () => run('multiGitExplorer.openInNewWindow', vscode.Uri.file(at('services/search'))));
    assert.equal((opened[0][0] as vscode.Uri).fsPath, at('services/search'));
    assert.deepEqual(opened[0][1], { forceNewWindow: true });

    const deep = at('archive', '2023', 'q1', 'old-crm');
    await run('multiGitExplorer.scanFolder', { uri: vscode.Uri.file(path.dirname(deep)), isDir: true });
    await run('multiGitExplorer.scanFolder', vscode.Uri.file(path.dirname(deep)));
    assert.equal(await run('multiGitExplorer.scanFolder', { type: 'repo', root: deep }), undefined, 'a Git Repositories row has nothing to scan');
    assert.equal(await run('multiGitExplorer.scanFolder'), undefined);

    // Refresh finds the repos again; the one found by scanning past the depth limit stays.
    const before = store.all().length;
    await run('multiGitExplorer.refresh');
    assert.equal(store.all().length, before);
  });

  test('the Git Repositories filter and the file tree filter picker', async ({ explorer, reposView }) => {
    let restore = stub(vscode.window, 'showInputBox', (async () => 'auth') as typeof vscode.window.showInputBox);
    await run('multiGitExplorer.filter');
    restore();
    assert.equal(reposView.filter, 'auth');
    restore = stub(vscode.window, 'showInputBox', (async () => undefined) as typeof vscode.window.showInputBox);
    await run('multiGitExplorer.filter');
    restore();
    assert.equal(reposView.filter, 'auth', 'cancelling keeps the filter');
    await run('multiGitExplorer.clearFilter');
    assert.equal(reposView.filter, '');

    type Item = vscode.QuickPickItem & { filter: string };
    let offered: Item[] = [];
    const pick = (answer: (items: Item[]) => Item[] | undefined) =>
      stub(vscode.window, 'showQuickPick', (async (items: Item[]) => {
        offered = items;
        return answer(items);
      }) as never);
    try {
      restore = pick(items => items.filter(i => i.filter === 'unpushed'));
      await run('multiGitExplorer.filterExplorer');
      restore();
      assert.deepEqual(offered.filter(i => i.picked).map(i => i.filter), ['changes'], 'Changed files is offered first');
      assert.deepEqual(explorer.activeFilters, ['unpushed']);
      restore = pick(() => undefined);
      await run('multiGitExplorer.filterExplorer');
      restore();
      assert.deepEqual(offered.filter(i => i.picked).map(i => i.filter), ['unpushed'], 'the filters on are picked');
      assert.deepEqual(explorer.activeFilters, ['unpushed'], 'cancelling keeps them');
    } finally {
      explorer.setFilters([]);
    }
  });

  test('View All Changes opens every change in one editor, or says why it can\'t', async () => {
    const api = at('services/api-gateway');
    const gone = path.join(api, 'README.md');
    const readmeText = readFileSync(gone);
    rmSync(gone);
    try {
      const calls = await intercept('vscode.changes', () => run('multiGitExplorer.openChanges', vscode.Uri.file(api)));
      const [title, resources] = calls[0] as [string, [vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined][]];
      assert.equal(title, 'Changes: api-gateway');
      const readme = resources.find(r => r[0].fsPath === gone)!;
      assert.ok(readme[1] && !readme[2], 'a deleted file has only its old side');
      const added = resources.find(r => r[1] === undefined)!;
      assert.ok(added[2], 'a new file has only its new side');
      const unique = new Set(resources.map(r => r[0].toString()));
      assert.equal(unique.size, resources.length, 'each file once, even when staged and changed');
    } finally {
      writeFileSync(gone, readmeText);
    }

    let shown: Shown[] = await messages({}, () => run('multiGitExplorer.openChanges', vscode.Uri.file(at('frontend/web-app'))));
    assert.deepEqual(shown.map(m => m.text), ['web-app has no changes.']);

    for (const fake of [undefined, { isActive: false, activate: async () => undefined }, { isActive: true, exports: { getAPI: () => ({ getRepository: () => null, openRepository: async () => null }) } }]) {
      const restore = stub(vscode.extensions, 'getExtension', (() => fake) as never);
      try {
        shown = await messages({}, () => run('multiGitExplorer.openChanges', vscode.Uri.file(api)));
      } finally {
        restore();
      }
      assert.deepEqual(shown.map(m => m.text), ["Multi-Git Explorer: couldn't open api-gateway in VS Code's Git."]);
    }
    const scm = await intercept('workbench.view.scm', () => run('multiGitExplorer.openInScm', vscode.Uri.file(api)));
    assert.equal(scm.length, 1);
  });

  test('Fetch, Pull and Push run git with progress, and show git\'s error when it fails', async ({ store }) => {
    let shown: Shown[] = await messages({}, () => run('multiGitExplorer.fetch', vscode.Uri.file(at('services/notification'))));
    assert.equal(shown.length, 0, 'fetching from a reachable remote');

    shown = await messages({ error: 'Show Details' }, () => run('multiGitExplorer.pull', vscode.Uri.file(at('frontend/local-sandbox'))));
    assert.match(shown[0].text, /^Pulling local-sandbox failed: /);
    assert.deepEqual(shown[0].buttons, ['Show Details']);
    assert.ok(shown[1]?.text, 'Show Details shows git\'s output');

    await waitFor('local-sandbox status', () => store.get(at('frontend/local-sandbox'))?.status);
    shown = await messages({}, () => run('multiGitExplorer.push', vscode.Uri.file(at('frontend/local-sandbox'))));
    assert.deepEqual(shown.map(m => m.text), ['local-sandbox has no remote to push to.']);
    await waitFor('mobile-api status', () => store.get(at('services/mobile-api'))?.status);
    await withBrokenGit(async () => {
      shown = await messages({}, () => run('multiGitExplorer.push', vscode.Uri.file(at('services/mobile-api'))));
    });
    assert.deepEqual(shown.map(m => m.text), ['mobile-api has no remote to push to.'], 'remotes can\'t be listed');

    shown = await messages({}, () => run('multiGitExplorer.push', vscode.Uri.file(at('services/mobile-api'))));
    assert.equal(shown.length, 0);
    assert.equal(git('services/mobile-api', 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/fix/login', 'a first push sets the upstream');
    shown = await messages({}, () => run('multiGitExplorer.push', vscode.Uri.file(at('services/auth-service'))));
    assert.equal(shown.length, 0);
    assert.equal(git('services/auth-service', 'rev-list', '--count', '@{upstream}..HEAD'), '0', 'pushed');
  });

  test('Fetch All fetches every repo with a remote, and lists the ones that failed', async ({ store }) => {
    let shown: Shown[] = await messages({}, () => run('multiGitExplorer.fetchAll'));
    assert.equal(shown.length, 0);
    await withBrokenGit(async () => {
      shown = await messages({}, () => run('multiGitExplorer.fetchAll'));
    });
    assert.match(shown[0].text, /^Couldn't fetch \d+ repos: [^,]+, [^,]+, [^,]+, [^,]+, [^,]+, and \d+ more$/);

    const one = store.get(at('services/search'))!;
    let restore = stub(store, 'all', () => [one]);
    try {
      await withBrokenGit(async () => {
        shown = await messages({}, () => run('multiGitExplorer.fetchAll'));
      });
      assert.deepEqual(shown.map(m => m.text), ["Couldn't fetch 1 repo: search"]);
      const progress = vscode.window.withProgress;
      const cancelled = stub(vscode.window, 'withProgress', ((options, task) =>
        progress(options, (p, token) => task(p, { isCancellationRequested: true, onCancellationRequested: token.onCancellationRequested }))) as typeof vscode.window.withProgress);
      try {
        await withBrokenGit(async () => {
          shown = await messages({}, () => run('multiGitExplorer.fetchAll'));
        });
      } finally {
        cancelled();
      }
      assert.equal(shown.length, 0, 'nothing is fetched once cancelled');
    } finally {
      restore();
    }
    restore = stub(store, 'all', () => []);
    try {
      shown = await messages({}, () => run('multiGitExplorer.fetchAll'));
    } finally {
      restore();
    }
    assert.deepEqual(shown.map(m => m.text), ['Multi-Git Explorer: no repos with a remote to fetch.']);
  });

  test('Switch Branch creates, picks and stashes like Source Control does', async ({ store }) => {
    const repo = 'services/notification';
    const uri = vscode.Uri.file(at(repo));
    type Item = vscode.QuickPickItem & { action?: object };
    let pickerItems: Item[][] = [];
    let inputOptions: vscode.InputBoxOptions | undefined;
    /** Switch Branch with its pickers answered in turn, and the name typed. */
    const switchWith = async (picks: ((items: Item[]) => Item | undefined)[], name?: string, answers: { warning?: Answer } = {}) => {
      pickerItems = [];
      const restore = [
        stub(vscode.window, 'showQuickPick', (async (items: Item[]) => {
          pickerItems.push(items);
          return picks.shift()?.(items);
        }) as never),
        stub(vscode.window, 'showInputBox', (async (options: vscode.InputBoxOptions) => {
          inputOptions = options;
          return name;
        }) as never),
      ];
      try {
        return await messages(answers, () => run('multiGitExplorer.switchBranch', uri));
      } finally {
        restore.forEach(r => r());
      }
    };
    const labelled = (text: string) => (items: Item[]) => items.find(i => i.label.endsWith(` ${text}`) || i.label === text);

    let shown: Shown[] = await messages({}, () => run('multiGitExplorer.switchBranch', vscode.Uri.file(at('services/billing'))));
    assert.deepEqual(shown.map(m => m.text), ['Finish or abort the merge in billing before switching branches.']);
    await withBrokenGit(async () => {
      shown = await messages({}, () => run('multiGitExplorer.switchBranch', uri));
    });
    assert.match(shown[0].text, /^Couldn't list branches of notification: /);

    // A branch whose upstream was deleted, and a remote branch never checked out.
    git(repo, 'branch', 'old-topic');
    git(repo, 'push', '-q', '-u', 'origin', 'old-topic');
    git(repo, 'push', '-q', 'origin', '--delete', 'old-topic');
    git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/remote-only');
    git(repo, 'fetch', '-q', '--prune');

    await switchWith([() => undefined]);
    const labels = pickerItems[0].map(i => `${i.label} ${i.description ?? ''}`);
    assert.ok(labels.some(l => /^\$\(check\) main current/.test(l)), labels.join('\n'));
    assert.ok(labels.some(l => /old-topic upstream deleted/.test(l)));
    assert.ok(labels.some(l => /^\$\(cloud\) origin\/remote-only not checked out/.test(l)));
    await switchWith([labelled('main')]);
    assert.equal(git(repo, 'branch', '--show-current'), 'main', 'picking the current branch does nothing');

    await switchWith([labelled('Create new branch…')], '  ');
    assert.equal(git(repo, 'branch', '--show-current'), 'main', 'an empty name does nothing');
    const validate = inputOptions!.validateInput!;
    assert.equal(await validate(''), undefined);
    assert.equal(await validate('bad..name'), 'Not a valid branch name');
    assert.equal(await validate('main'), 'A branch with this name already exists');
    assert.equal(await validate('feat/new'), undefined);
    await switchWith([labelled('Create new branch…')], 'feat/new');
    await settled(store, repo, head => head === 'feat/new');

    await switchWith([labelled('Create new branch from…'), () => undefined]);
    assert.equal(git(repo, 'branch', '--show-current'), 'feat/new', 'no starting point picked');
    await switchWith([labelled('Create new branch from…'), items => items.find(i => i.label === 'main')], 'feat/from-main');
    assert.equal(inputOptions?.title, 'New branch in notification from main');
    await settled(store, repo, head => head === 'feat/from-main');

    // Changes that switching would overwrite: cancel, stash and switch, and a stash that fails.
    writeFileSync(at(repo, 'keep.log'), 'committed on feat/from-main\n');
    git(repo, 'commit', '-q', '-am', 'change keep.log');
    writeFileSync(at(repo, 'keep.log'), 'not committed\n');
    shown = await switchWith([labelled('main')], undefined, {});
    assert.match(shown[0].text, /would be overwritten by switching to main/);
    assert.equal(git(repo, 'branch', '--show-current'), 'feat/from-main', 'cancelled');
    const lock = at(repo, '.git', 'index.lock');
    const lockThenStash = () => {
      writeFileSync(lock, '');
      return 'Stash and Switch';
    };
    try {
      shown = await switchWith([labelled('main')], undefined, { warning: lockThenStash });
    } finally {
      rmSync(lock, { force: true });
    }
    assert.match(shown[1].text, /^Couldn't switch notification to main: /, 'the stash failed');
    shown = await switchWith([labelled('main')], undefined, { warning: 'Stash and Switch' });
    assert.deepEqual(shown.map(m => m.text).slice(1), ['Stashed your changes in notification and switched to main.']);
    assert.equal(git(repo, 'branch', '--show-current'), 'main');
    assert.ok(git(repo, 'stash', 'list').includes('Before switching to main'));

    shown = await switchWith([() => ({ label: 'origin/main', action: { remote: 'origin/main' } })]);
    assert.match(shown[0].text, /^Couldn't switch notification to origin\/main: /, 'a branch named main exists already');
    assert.deepEqual(shown[0].buttons, [], 'not from git itself, so no details');

    const sandbox = await (async () => {
      const restore = stub(vscode.window, 'showQuickPick', (async (items: Item[]) => {
        pickerItems = [items];
        return undefined;
      }) as never);
      try {
        await run('multiGitExplorer.switchBranch', vscode.Uri.file(at('frontend/local-sandbox')));
      } finally {
        restore();
      }
      return pickerItems[0];
    })();
    assert.ok(!sandbox.some(i => i.label === 'remote branches'), 'no remote branches, no heading for them');
    const restoreSearch = stub(vscode.window, 'showQuickPick', (async (items: Item[]) => void (pickerItems = [items])) as never);
    try {
      await run('multiGitExplorer.switchBranch', vscode.Uri.file(at('services/search')));
    } finally {
      restoreSearch();
    }
    assert.ok(pickerItems[0].some(i => /↓4 behind origin\/main/.test(i.description ?? '')), 'how far behind its upstream');
    assert.ok(existsSync(at(repo)));
  });

  test('Fetch All, Pull All, Push All and Refresh All run git in every repo of a folder or group', async ({ store, explorer, reposView }) => {
    const parent = at('bulk');
    const remotes = mkdtempSync(path.join(tmpdir(), 'multi-git-explorer-bulk-'));
    const sh = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    const commit = (cwd: string, file: string) => {
      writeFileSync(path.join(cwd, file), `${file} ${Math.random()}\n`);
      sh(cwd, 'add', file);
      sh(cwd, 'commit', '-q', '-m', file);
    };
    /** A clone in bulk/ of a remote of its own, and `other`, someone else's clone, to push from. */
    const clone = (name: string) => {
      const bare = path.join(remotes, `${name}.git`);
      const other = path.join(remotes, name);
      sh(remotes, 'init', '-q', '--bare', '-b', 'main', bare);
      mkdirSync(other);
      sh(other, 'init', '-q', '-b', 'main');
      commit(other, 'README.md');
      sh(other, 'remote', 'add', 'origin', bare);
      sh(other, 'push', '-q', '-u', 'origin', 'main');
      const dir = path.join(parent, name);
      mkdirSync(parent, { recursive: true });
      sh(remotes, 'clone', '-q', bare, dir);
      return { dir, other };
    };
    const bar: string[] = [];
    const restoreBar = stub(vscode.window, 'setStatusBarMessage', ((text: string) => {
      bar.push(text);
      return { dispose: () => undefined };
    }) as never);
    try {
      const behind = clone('behind');
      commit(behind.other, 'theirs.txt');
      sh(behind.other, 'push', '-q');
      const diverged = clone('diverged');
      commit(diverged.other, 'theirs.txt');
      sh(diverged.other, 'push', '-q');
      commit(diverged.dir, 'mine.txt');
      const ahead = clone('ahead');
      commit(ahead.dir, 'mine.txt');
      mkdirSync(path.join(ahead.dir, 'src'));
      const fresh = clone('fresh');
      sh(fresh.dir, 'switch', '-q', '-c', 'feature');
      const local = path.join(parent, 'local');
      mkdirSync(local);
      sh(local, 'init', '-q', '-b', 'main');
      commit(local, 'a.txt');
      const names = ['ahead', 'behind', 'diverged', 'fresh', 'local'];
      const entry = (name: string) => store.get(path.join(parent, name))!;
      await store.discover();
      for (const name of names) await waitFor(`${name} status`, () => store.get(path.join(parent, name))?.status);

      // Rows that hold repos, and the repos each stands for.
      const folder: ExplorerNode = { uri: vscode.Uri.file(parent), isDir: true };
      assert.equal(explorer.getTreeItem(folder).contextValue, 'folder repos');
      assert.deepEqual(explorer.reposShownUnder(parent).map(r => r.name), names);
      const inside: ExplorerNode = { uri: vscode.Uri.file(path.join(ahead.dir, 'src')), isDir: true };
      assert.doesNotMatch(String(explorer.getTreeItem(inside).contextValue), /\brepos\b/, 'a folder in a repo');
      assert.deepEqual(explorer.reposShownUnder(ahead.dir), [], 'a repo row');
      const group: ReposNode = { type: 'group', key: 'clean' };
      assert.equal(reposView.getTreeItem(group).contextValue, 'group repos');
      assert.equal(reposView.getChildren(group).length, reposView.reposInGroup('clean').length);
      assert.ok(reposView.reposInGroup('clean').every(r => r.view.group === 'clean'));

      // Fetch: every repo with a remote; all went well, so only the status bar says so.
      let shown = await messages({}, () => run('multiGitExplorer.fetchAllHere', folder));
      assert.deepEqual(shown, []);
      assert.equal(bar.pop(), '$(check) Fetched 4 repos.');
      assert.equal(sh(behind.dir, 'rev-list', '--count', 'HEAD..@{upstream}'), '1');

      // Pull: fast-forwards, and leaves a repo that would need a merge as it was.
      const divergedHead = sh(diverged.dir, 'rev-parse', 'HEAD');
      shown = await messages({ warning: 'Show Details' }, () => run('multiGitExplorer.pullAllHere', folder));
      assert.deepEqual(shown.map(m => m.text), ['Pulled 2 repos. Skipped 1 that would need a merge or has changes in the way: diverged.']);
      assert.deepEqual(shown[0].buttons, ['Show Details']);
      assert.equal(sh(behind.dir, 'rev-list', '--count', 'HEAD..@{upstream}'), '0', 'fast-forwarded');
      assert.equal(sh(diverged.dir, 'rev-parse', 'HEAD'), divergedHead, 'no merge');

      // Push asks first, naming at most 10 repos, and does nothing when dismissed.
      let restore = stub(explorer, 'reposShownUnder', () => Array(11).fill(entry('ahead')));
      try {
        shown = await messages({}, () => run('multiGitExplorer.pushAllHere', folder));
      } finally {
        restore();
      }
      assert.deepEqual(shown.map(m => m.text), ['Push 11 repos?']);
      assert.equal(sh(ahead.dir, 'rev-list', '--count', '@{upstream}..HEAD'), '1', 'not pushed');

      // A repo whose remotes can't be listed has nowhere to push.
      restore = stub(explorer, 'reposShownUnder', () => [entry('fresh')]);
      try {
        await withBrokenGit(async () => {
          shown = await messages({ warning: 'Push' }, () => run('multiGitExplorer.pushAllHere', folder));
        });
      } finally {
        restore();
      }
      assert.deepEqual(shown.map(m => m.text), ['Push 1 repo?', 'Pushed no repos. Failed 1: fresh.']);
      for (const name of names) store.refresh(path.join(parent, name), Priority.User);
      await waitFor('checks with git back', () => names.every(n => entry(n).status && entry(n).error === undefined));

      // A repo never checked, as off screen in a large workspace, is checked before choosing.
      entry('fresh').status = undefined;
      entry('fresh').view = { ...entry('fresh').view, contextValue: 'repo checking' };
      shown = await messages({ warning: 'Push' }, () => run('multiGitExplorer.pushAllHere', folder));
      assert.deepEqual(shown.map(m => m.text), [
        'Push 3 repos?',
        'Pushed 2 repos. Skipped 1 that the remote has newer commits for (pull them first): diverged.',
      ]);
      assert.equal(sh(fresh.dir, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feature', 'a first push sets the upstream');
      assert.equal(sh(ahead.dir, 'rev-list', '--count', '@{upstream}..HEAD'), '0', 'pushed');

      // Stopped before any repo ran.
      const progress = vscode.window.withProgress;
      restore = stub(vscode.window, 'withProgress', ((options, task) =>
        progress(options, (p, token) => task(p, { isCancellationRequested: true, onCancellationRequested: token.onCancellationRequested }))) as typeof vscode.window.withProgress);
      try {
        shown = await messages({}, () => run('multiGitExplorer.fetchAllHere', folder));
      } finally {
        restore();
      }
      assert.deepEqual(shown, [{ kind: 'warning', text: 'Stopped after 0 of 4 repos. Fetched no repos.', buttons: [] }]);

      // Refresh re-checks the repos, of a folder or a group, without asking or telling.
      await run('multiGitExplorer.refreshAllHere', folder);
      assert.equal(bar.pop(), 'Refreshing 5 repos');
      await run('multiGitExplorer.refreshAllHere', group);
      assert.match(bar.pop()!, /^Refreshing \d+ repos$/);

      shown = await messages({}, () => run('multiGitExplorer.pullAllHere'));
      assert.deepEqual(shown.map(m => m.text), ['Multi-Git Explorer: no repos here to pull.'], 'not from a row');
    } finally {
      restoreBar();
      rmSync(parent, { recursive: true, force: true });
      rmSync(remotes, { recursive: true, force: true });
      await store.discover();
    }
  });

  test('stopping a run stops git in the repos under way, which count as not done', async ({ store }) => {
    const parent = at('docs', 'stop-test');
    const slow = path.join(parent, 'slow');
    rmSync(parent, { recursive: true, force: true });
    mkdirSync(slow, { recursive: true });
    const sh = (...args: string[]) => execFileSync('git', args, { cwd: slow, stdio: 'ignore' });
    try {
      // A remote that answers nothing for 5 seconds, as a server that can't be reached.
      sh('init', '-q', '-b', 'main');
      sh('config', 'protocol.ext.allow', 'always');
      sh('remote', 'add', 'origin', 'ext::sleep 5');
      await store.discover();
      await waitFor('the repo', () => store.get(slow)?.cheap?.hasRemote);
      const progress = vscode.window.withProgress;
      const restore = stub(vscode.window, 'withProgress', ((options, task) =>
        progress(options, p => {
          const source = new vscode.CancellationTokenSource();
          setTimeout(() => source.cancel(), 300);
          return task(p, source.token);
        })) as typeof vscode.window.withProgress);
      const started = Date.now();
      let shown: Shown[];
      try {
        shown = await messages({}, () => run('multiGitExplorer.fetchAllHere', { uri: vscode.Uri.file(parent), isDir: true }));
      } finally {
        restore();
      }
      assert.deepEqual(shown.map(m => m.text), ['Stopped after 0 of 1 repos. Fetched no repos.']);
      assert.ok(Date.now() - started < 4_000, 'without waiting for git');
    } finally {
      rmSync(parent, { recursive: true, force: true });
      await store.discover();
    }
  });

  test('Compare with... shows a file as it is in a branch, a tag, a commit or the index', async ({ store }) => {
    const repo = 'services/api-gateway';
    const file: ExplorerNode = { uri: vscode.Uri.file(at(repo, 'README.md')), isDir: false };
    const added: ExplorerNode = { uri: vscode.Uri.file(at(repo, 'compare-new.txt')), isDir: false };
    type Item = vscode.QuickPickItem & { target?: unknown };
    let lists: Item[][] = [];
    /** Compare with..., its pickers answered in turn and `typed` given for the commit. */
    const compare = async (node: unknown, picks: ((items: Item[]) => Item | undefined)[], typed?: string, command = 'compareWithRevision') => {
      lists = [];
      const restore = [
        stub(vscode.window, 'showQuickPick', (async (items: Item[]) => {
          lists.push(items);
          return picks.shift()?.(items);
        }) as never),
        stub(vscode.window, 'showInputBox', (async () => typed) as never),
      ];
      let shown: Shown[] = [];
      try {
        const diffs = await intercept('vscode.diff', async () => {
          shown = await messages({}, () => run(`multiGitExplorer.${command}`, node));
        });
        return { titles: diffs.map(d => d[2] as string), left: diffs[0]?.[0] as vscode.Uri, right: diffs[0]?.[1] as vscode.Uri, shown: shown.map(m => m.text) };
      } finally {
        restore.forEach(r => r());
      }
    };
    const labelled = (text: string) => (items: Item[]) => items.find(i => i.label.endsWith(` ${text}`));
    const first = (items: Item[]) => items[0];
    const upstream = git(repo, 'rev-parse', '--abbrev-ref', '@{u}');
    const current = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');

    git(repo, 'tag', 'compare-test');
    writeFileSync(added.uri.fsPath, 'new\n');
    try {
      // Outside any repo, with git failing, and with nothing picked.
      assert.deepEqual(await compare({ uri: vscode.Uri.file(at('docs/README.md')), isDir: false }, []), {
        titles: [], left: undefined, right: undefined, shown: ['README.md isn\'t in a git repo.'],
      });
      await withBrokenGit(async () => {
        assert.match((await compare(file, [])).shown[0], /^Couldn't list the branches of api-gateway: /);
      });
      assert.deepEqual(await compare(file, []), { titles: [], left: undefined, right: undefined, shown: [] });

      // What there is to pick from.
      const labels = lists[0].map(i => i.label);
      assert.deepEqual(labels.slice(0, 5), [
        '$(git-commit) HEAD', `$(cloud) ${upstream}`, '$(diff-added) Staged', '$(history) An earlier version of this file…', '$(edit) A commit…',
      ]);
      for (const label of ['branches', 'remote branches', 'tags', `$(git-branch) ${current}`, '$(tag) compare-test']) assert.ok(labels.includes(label), label);
      assert.match(lists[0].find(i => i.label === `$(git-branch) ${current}`)!.description!, /^current · /);
      assert.doesNotMatch(lists[0].find(i => i.label === '$(tag) compare-test')!.description!, /current/);

      // HEAD: the file as committed on the left, the file itself on the right.
      const head = await compare(file, [labelled('HEAD')]);
      assert.deepEqual([head.titles, head.shown], [['README.md (HEAD ↔ Working Tree)'], []]);
      assert.equal(head.right.fsPath, file.uri.fsPath);
      assert.equal((await vscode.workspace.openTextDocument(head.left)).getText().trim(), git(repo, 'show', 'HEAD:README.md'));

      assert.deepEqual((await compare(file, [labelled(upstream)])).titles, [`README.md (${upstream} ↔ Working Tree)`]);
      assert.deepEqual((await compare(file, [labelled('compare-test')])).titles, ['README.md (compare-test ↔ Working Tree)']);
      const staged = await compare(file, [labelled('Staged')]);
      assert.deepEqual(staged.titles, ['README.md (Staged ↔ Working Tree)']);
      const stagedDocument = await vscode.workspace.openTextDocument(staged.left);
      assert.equal(stagedDocument.getText().trim(), git(repo, 'show', ':README.md'));

      // What's open follows the index: staging more shows on the left without opening it again.
      const readme = readFileSync(file.uri.fsPath, 'utf8');
      try {
        writeFileSync(file.uri.fsPath, `${readme}staged while open\n`);
        git(repo, 'add', 'README.md');
        await waitFor('the newly staged line', () => stagedDocument.getText().includes('staged while open'));
      } finally {
        git(repo, 'reset', '-q', 'HEAD', '--', 'README.md');
        writeFileSync(file.uri.fsPath, readme);
      }

      // An earlier commit of the file, picked from those that changed it.
      const earlier = await compare(file, [labelled('An earlier version of this file…'), first]);
      assert.match(earlier.titles[0], /^README\.md \([0-9a-f]{7,} ↔ Working Tree\)$/);
      assert.match(lists[1][0].description!, /^[0-9a-f]{7,} · .+ · .+ ago$/);
      assert.deepEqual((await compare(file, [labelled('An earlier version of this file…')])).titles, [], 'no commit picked');

      // A commit that's typed.
      assert.deepEqual((await compare(file, [labelled('A commit…')], ' HEAD ')).titles, ['README.md (HEAD ↔ Working Tree)']);
      assert.deepEqual(await compare(file, [labelled('A commit…')]), { titles: [], left: undefined, right: undefined, shown: [] });
      assert.deepEqual((await compare(file, [labelled('A commit…')], '  ')).titles, [], 'nothing typed');
      assert.deepEqual((await compare(file, [labelled('A commit…')], 'no-such-commit')).shown, ['README.md isn\'t in no-such-commit.']);

      // A file that's new is in none of them.
      assert.deepEqual((await compare(added, [labelled('HEAD')])).shown, ['compare-new.txt isn\'t in HEAD.']);
      assert.deepEqual((await compare(added, [labelled('Staged')])).shown, ['compare-new.txt isn\'t in Staged.']);
      // In a conflict the index has each side's file, and none as staged.
      const blob = git(repo, 'hash-object', '-w', 'compare-new.txt');
      execFileSync('git', ['update-index', '--index-info'], { cwd: at(repo), input: `100644 ${blob} 2\tcompare-new.txt\n` });
      try {
        assert.deepEqual((await compare(added, [labelled('Staged')])).shown, ['compare-new.txt is in a conflict, so nothing is staged for it yet.']);
      } finally {
        git(repo, 'rm', '-q', '--cached', 'compare-new.txt');
      }
      assert.deepEqual((await compare(added, [labelled('An earlier version of this file…')])).shown, ['compare-new.txt is in no commit yet.']);

      // A file renamed since the last commit: its old name in the commits, its new one in the index.
      const moved: ExplorerNode = { uri: vscode.Uri.file(at(repo, 'src', 'moved.ts')), isDir: false };
      git(repo, 'mv', 'src/index.ts', 'src/moved.ts');
      try {
        store.refresh(at(repo), Priority.User);
        await waitFor('the rename', () => store.get(at(repo))?.changes?.get('src/moved.ts')?.origPath === 'src/index.ts');
        const pathIn = (uri: vscode.Uri) => (JSON.parse(uri.query) as { path: string }).path;
        const renamed = await compare(moved, [labelled('HEAD')]);
        assert.deepEqual([renamed.titles, pathIn(renamed.left)], [['moved.ts (HEAD ↔ Working Tree)'], 'src/index.ts']);
        assert.equal(pathIn((await compare(moved, [labelled('Staged')])).left), 'src/moved.ts');
        assert.equal(pathIn((await compare(moved, [labelled('An earlier version of this file…'), first])).left), 'src/index.ts');
        assert.deepEqual((await compare(moved, [labelled('A commit…')], 'no-such-commit')).shown, ['moved.ts isn\'t in no-such-commit.']);
      } finally {
        git(repo, 'mv', 'src/moved.ts', 'src/index.ts');
        store.refresh(at(repo), Priority.User);
        await waitFor('the name it had', () => !store.get(at(repo))?.changes?.has('src/moved.ts'));
      }

      // From an editor tab's menu, with its file; from the Command Palette, with the active editor's.
      const tab = 'compareFileWithRevision';
      assert.deepEqual((await compare(file.uri, [labelled('HEAD')], undefined, tab)).titles, ['README.md (HEAD ↔ Working Tree)']);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
      assert.deepEqual([(await compare(undefined, [labelled('HEAD')], undefined, tab)).titles, lists.length], [[], 0], 'no editor open');
      assert.equal((await compare(vscode.Uri.parse('untitled:x'), [], undefined, tab)).shown.length + lists.length, 0, 'not a file on disk');
      await vscode.window.showTextDocument(file.uri);
      assert.deepEqual((await compare(undefined, [labelled('HEAD')], undefined, tab)).titles, ['README.md (HEAD ↔ Working Tree)']);
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');

      // A repo not checked yet has no changes to look the file up in.
      const entry = store.get(at(repo))!;
      const changes = entry.changes;
      entry.changes = undefined;
      try {
        assert.deepEqual((await compare(file, [labelled('HEAD')])).titles, ['README.md (HEAD ↔ Working Tree)']);
      } finally {
        entry.changes = changes;
      }

      // A repo with no remote and no tags lists only its branches.
      await compare({ uri: vscode.Uri.file(at('frontend/local-sandbox/README.md')), isDir: false }, []);
      const alone = lists[0].map(i => i.label);
      assert.ok(alone.includes('branches') && !alone.includes('remote branches') && !alone.includes('tags'));
      assert.ok(!alone.some(l => l.startsWith('$(cloud)')), 'no branch to follow');
    } finally {
      rmSync(added.uri.fsPath, { force: true });
      git(repo, 'tag', '-d', 'compare-test');
    }
  });
}
