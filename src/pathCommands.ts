import * as path from 'path';
import * as vscode from 'vscode';
import { compareWithRevision } from './compareWith';
import { runGit } from './core/git';
import { literalGlob, repoRelative } from './core/paths';
import { resolveRemoteTarget, type RemoteTarget } from './core/remoteLink';
import { guessHostKind, parseRemote, webUrl } from './core/remoteUrl';
import type { RepoEntry, RepoStore } from './store';
import { activeFile } from './views/autoReveal';
import type { ExplorerNode, RepoExplorerProvider } from './views/repoExplorer';
import { folderOf, gitPath, isKeyboard, isMultiRoot, isWorkspaceFolder, onDisk, pickRows } from './workspace';

/**
 * Commands of the built-in Explorer's right-click menu that don't change
 * files: reveal, open, search, copy paths, compare, timeline, and links to
 * the repo's website.
 */
export function registerPathCommands(
  store: RepoStore,
  explorer: RepoExplorerProvider,
  tree: vscode.TreeView<ExplorerNode>,
): vscode.Disposable[] {
  /**
   * Registers a command on the rows it was invoked on. With `onDiskOnly`,
   * rows of deleted files are left out, since there is no file to act on;
   * keyboard shortcuts can reach them although the menu hides the command.
   * Keyboard shortcuts act on the focused row, or the selection it is part of.
   */
  const command = (id: string, fn: (nodes: ExplorerNode[]) => unknown, onDiskOnly = true) =>
    vscode.commands.registerCommand(id, async (clicked?: ExplorerNode | { keyboard: true }, selected?: ExplorerNode[]) => {
      const picked = isKeyboard(clicked)
        ? await explorer.keyboardRows()
        : pickRows(clicked, selected ?? tree.selection, n => n.uri.fsPath);
      const nodes = onDiskOnly ? picked.filter(onDisk) : picked;
      return nodes.length ? fn(nodes) : undefined;
    });

  let compareWith: vscode.Uri | undefined;
  const updateSelection = () => {
    const twoFiles = tree.selection.length === 2 && tree.selection.every(n => !n.isDir && onDisk(n));
    void vscode.commands.executeCommand('setContext', 'multiGitExplorer.twoFilesSelected', twoFiles);
  };

  const revealInOS = (nodes: ExplorerNode[]) =>
    Promise.all(nodes.map(n => vscode.commands.executeCommand('revealFileInOS', n.uri)));

  return [
    tree.onDidChangeSelection(updateSelection),

    // One command per title, since the built-in Explorer names this differently on each system.
    command('multiGitExplorer.revealInFinder', revealInOS),
    command('multiGitExplorer.revealInFileExplorer', revealInOS),
    command('multiGitExplorer.openContainingFolder', revealInOS),

    command('multiGitExplorer.openInTerminal', nodes => {
      for (const dir of new Set(nodes.map(n => folderOf(n).fsPath))) {
        vscode.window.createTerminal({ name: path.basename(dir), cwd: dir }).show();
      }
    }),

    command('multiGitExplorer.findInFolder', nodes =>
      vscode.commands.executeCommand('workbench.action.findInFiles', {
        filesToInclude: [...new Set(nodes.map(n => searchPath(folderOf(n))))].join(', '),
        triggerSearch: true,
      }),
    ),

    command('multiGitExplorer.openToSide', async nodes => {
      for (const n of nodes.filter(n => !n.isDir)) {
        await vscode.commands.executeCommand('vscode.open', n.uri, { viewColumn: vscode.ViewColumn.Beside, preview: false });
      }
    }),

    command('multiGitExplorer.revealInExplorer', nodes => vscode.commands.executeCommand('revealInExplorer', nodes[0].uri)),

    // From an editor tab's right-click menu, like Reveal in Explorer View; from the Command Palette, the active file.
    vscode.commands.registerCommand('multiGitExplorer.revealInFiles', async (uri?: unknown) => {
      const file = uri instanceof vscode.Uri ? uri : activeFile();
      if (file?.scheme !== 'file') return;
      const isDir = await vscode.workspace.fs.stat(file).then(
        s => (s.type & vscode.FileType.Directory) !== 0,
        () => false,
      );
      await vscode.commands.executeCommand('multiGitExplorer.explorer.focus');
      await explorer.reveal(file, isDir, true);
    }),

    command('multiGitExplorer.copyPath', nodes => copy(nodes.map(n => fullPath(n.uri)), 'path', PATH_LINES), false),

    command('multiGitExplorer.copyRelativePath', nodes => copy(nodes.map(n => relativePath(n.uri)), 'relative path', PATH_LINES), false),

    command(
      'multiGitExplorer.copyRemoteUrl',
      async nodes => {
        const urls = await remoteUrls(store, nodes);
        if (urls.length) await copy(urls, 'link');
      },
      false,
    ),

    command(
      'multiGitExplorer.openOnRemote',
      async nodes => {
        for (const url of await remoteUrls(store, nodes)) await vscode.env.openExternal(vscode.Uri.parse(url, true));
      },
      false,
    ),

    // Space: opens the files, keeping focus in the tree. On a folder it expands
    // or collapses it, which is what Space does in a tree.
    vscode.commands.registerCommand('multiGitExplorer.openPreserveFocus', async () => {
      const focused = await explorer.focusedRow();
      if (!focused || focused.isDir) return vscode.commands.executeCommand('list.toggleExpand');
      for (const n of (await explorer.keyboardRows(focused)).filter(n => !n.isDir)) {
        await openRow(n, { preserveFocus: true });
      }
      return undefined;
    }),

    // Enter (Cmd+Down on macOS): opens the files pinned and moves focus to the
    // editor. On a folder it does what Enter does in a tree.
    vscode.commands.registerCommand('multiGitExplorer.openAndPassFocus', async () => {
      const focused = await explorer.focusedRow();
      if (!focused || focused.isDir) return vscode.commands.executeCommand('list.select');
      for (const n of (await explorer.keyboardRows(focused)).filter(n => !n.isDir)) {
        await openRow(n, { preserveFocus: false, preview: false });
      }
      return undefined;
    }),

    // Its menu item is on files, so the clicked row, or one in the selection with it, is a file.
    command('multiGitExplorer.openWith', nodes => vscode.commands.executeCommand('explorer.openWith', nodes.find(n => !n.isDir)!.uri)),

    vscode.commands.registerCommand('multiGitExplorer.addRootFolder', () =>
      vscode.commands.executeCommand('workbench.action.addRootFolder'),
    ),

    // Its menu item is on workspace folder rows, so there are workspace folders.
    command('multiGitExplorer.removeRootFolder', nodes => {
      const remove = new Set(nodes.map(n => n.uri.fsPath));
      const folders = vscode.workspace.workspaceFolders!;
      const kept = folders.filter(f => !remove.has(f.uri.fsPath));
      // One call, since VS Code doesn't take another update until the first is applied.
      vscode.workspace.updateWorkspaceFolders(0, folders.length, ...kept.map(f => ({ uri: f.uri, name: f.name })));
    }),

    // Its menu item is on files, as for Open With.
    command('multiGitExplorer.openTimeline', async nodes => {
      const file = nodes.find(n => !n.isDir)!;
      // The Timeline view follows the active editor, so open the file first.
      await vscode.commands.executeCommand('vscode.open', file.uri, { preview: true, preserveFocus: true });
      await vscode.commands.executeCommand('files.openTimeline');
    }),

    command('multiGitExplorer.selectForCompare', nodes => {
      compareWith = nodes[0].uri;
      void vscode.commands.executeCommand('setContext', 'multiGitExplorer.compareSelected', true);
    }),

    // Its menu item shows only once a file was selected for compare.
    command('multiGitExplorer.compareWithSelected', nodes => compare(compareWith!, nodes[0].uri)),

    // Its menu item is on files, as for Open With.
    command('multiGitExplorer.compareWithRevision', nodes => compareWithRevision(store, nodes.find(n => !n.isDir)!.uri)),

    // From an editor tab's right-click menu; from the Command Palette, the active file.
    vscode.commands.registerCommand('multiGitExplorer.compareFileWithRevision', async (uri?: unknown) => {
      const file = uri instanceof vscode.Uri ? uri : activeFile();
      if (file?.scheme === 'file') await compareWithRevision(store, file);
    }),

    command('multiGitExplorer.compareSelected', nodes => {
      const files = nodes.filter(n => !n.isDir);
      return files.length === 2 ? compare(files[0].uri, files[1].uri) : undefined;
    }),
  ];
}

/** Opens a row as clicking it does: the diff for a changed file, otherwise the file. */
function openRow(node: ExplorerNode, options: vscode.TextDocumentShowOptions): Thenable<unknown> {
  return node.change
    ? vscode.commands.executeCommand('multiGitExplorer.openChange', node, options)
    : vscode.commands.executeCommand('vscode.open', node.uri, options);
}

function compare(left: vscode.Uri, right: vscode.Uri): Thenable<unknown> {
  const title = `${path.basename(left.fsPath)} ↔ ${path.basename(right.fsPath)}`;
  return vscode.commands.executeCommand('vscode.diff', left, right, title);
}

/** Copies lines to the clipboard; `what` is singular and gets an "s" for several. */
/** Several copied paths go one per line, with Windows' line ending there, as in the built-in Explorer. */
/* c8 ignore next -- the other systems' line ending; the tests run on one system at a time */
const PATH_LINES = process.platform === 'win32' ? '\r\n' : '\n';

async function copy(lines: string[], what: string, lineEnd = '\n'): Promise<void> {
  await vscode.env.clipboard.writeText(lines.join(lineEnd));
  vscode.window.setStatusBarMessage(`Copied ${lines.length > 1 ? `${lines.length} ${what}s` : what}`, 2000);
}

/** A full path, with the separator `explorer.copyPathSeparator` asks for. */
function fullPath(uri: vscode.Uri): string {
  return uri.fsPath.split(path.sep).join(separator('copyPathSeparator'));
}

/** A path relative to its workspace folder, with the separator `explorer.copyRelativePathSeparator` asks for. */
function relativePath(uri: vscode.Uri): string {
  // A workspace folder itself has no path relative to it, so it's given by name.
  const rel = isWorkspaceFolder(uri.fsPath) ? path.basename(uri.fsPath) : vscode.workspace.asRelativePath(uri, isMultiRoot());
  return rel.split('/').join(separator('copyRelativePathSeparator'));
}

/** `/` or a backslash when the setting asks for one, otherwise the system's separator. */
function separator(setting: 'copyPathSeparator' | 'copyRelativePathSeparator'): string {
  const value = vscode.workspace.getConfiguration('explorer').get<string>(setting, 'auto');
  return value === '/' || value === '\\' ? value : path.sep;
}

/** A folder in the form the Search view's "files to include" expects, such as `./src/utils`. */
function searchPath(folder: vscode.Uri): string {
  // A workspace folder itself comes back as its full path, which the Search view takes too.
  const rel = vscode.workspace.asRelativePath(folder, isMultiRoot());
  return rel === folder.fsPath ? literalGlob(folder.fsPath) : `./${literalGlob(rel)}`;
}

/** Web links to rows on their repo's site, telling the user when one can't be made. */
async function remoteUrls(store: RepoStore, nodes: readonly ExplorerNode[]): Promise<string[]> {
  const urls: string[] = [];
  const notes = new Set<string>();
  // Several rows of one repo share its remote, so ask git once per repo.
  const targets = new Map<string, Promise<RemoteTarget | undefined>>();
  for (const node of nodes) {
    const repo = store.repoContaining(node.uri.fsPath);
    if (!repo) {
      notes.add(`${path.basename(node.uri.fsPath)} is not in a git repository.`);
      continue;
    }
    if (!targets.has(repo.root)) targets.set(repo.root, remoteTarget(repo));
    const target = await targets.get(repo.root)!;
    const web = target && parseRemote(target.url);
    if (!target || !web) {
      notes.add(`${repo.name} has no remote on a website that a link can be made for.`);
      continue;
    }
    const hosts = vscode.workspace.getConfiguration('multiGitExplorer').get<Record<string, string>>('remoteHosts', {});
    const relPath = repoRelative(repo.root, node.uri.fsPath);
    urls.push(webUrl(web, guessHostKind(web, hosts), { relPath, isDir: node.isDir, ref: target.ref, isCommit: target.isCommit }));
    if (target.note) notes.add(target.note);
  }
  if (notes.size) void vscode.window.showInformationMessage([...notes].join(' '));
  return urls;
}

function remoteTarget(repo: RepoEntry): Promise<RemoteTarget | undefined> {
  const git = (args: string[]) => runGit(repo.root, args, { gitPath: gitPath() }).then(out => out.trim(), () => '');
  const branch = repo.status?.branch;
  const detached = branch ? branch.detached : !repo.cheap?.branch;
  return resolveRemoteTarget(git, {
    branch: detached ? undefined : (branch?.head ?? repo.cheap?.branch),
    oid: branch?.oid ?? repo.cheap?.detachedOid,
  });
}
