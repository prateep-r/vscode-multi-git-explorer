import * as path from 'path';
import * as vscode from 'vscode';
import type { GitError, GitOptions } from './core/git';
import { repoRelative } from './core/paths';
import { existsAt, INDEX, listFileCommits, listRefs, type Refs } from './core/revisions';
import type { RepoStore } from './store';
import { headUri } from './views/headContent';
import type { ExplorerNode } from './views/repoExplorer';
import { gitPath } from './workspace';

/** What the file is compared with: `ref` for git, `label` for the user, and the file's name there if it was another. */
interface Target {
  ref: string;
  label: string;
  path?: string;
}

type Pick = vscode.QuickPickItem & { target?: Target | 'history' | 'typed' };

/**
 * Compare with...: shows a file beside itself as it is in a branch, a tag, a
 * commit or the index. git runs only when the user asks, to list what there
 * is to pick from and to read the one file.
 */
export async function compareWithRevision(store: RepoStore, node: ExplorerNode): Promise<void> {
  const name = path.basename(node.uri.fsPath);
  const repo = store.repoContaining(node.uri.fsPath);
  if (!repo) {
    void vscode.window.showInformationMessage(`${name} isn't in a git repo.`);
    return;
  }
  const options = { gitPath: gitPath() };
  const relPath = repoRelative(repo.root, node.uri.fsPath);
  let refs: Refs;
  try {
    refs = await listRefs(repo.root, options);
  } catch (error) {
    // runGit fails only with a GitError.
    void vscode.window.showErrorMessage(`Couldn't list the branches of ${repo.name}: ${(error as GitError).message}`);
    return;
  }

  const picked = await vscode.window.showQuickPick(revisionPicks(refs), {
    title: `Compare ${name} with…`,
    placeHolder: 'Pick what to compare with, or type to search',
    matchOnDescription: true,
  });
  let target: Target | undefined;
  if (picked?.target === 'history') target = await pickCommit(repo.root, relPath, name, options);
  else if (picked?.target === 'typed') target = await typeCommit(name);
  else target = picked?.target;
  if (!target) return;

  const inTarget = target.path ?? relPath;
  if (!(await existsAt(repo.root, target.ref, inTarget, options))) {
    void vscode.window.showInformationMessage(`${name} isn't in ${target.label}.`);
    return;
  }
  const left = headUri(node.uri, repo.root, inTarget, target.ref);
  await vscode.commands.executeCommand('vscode.diff', left, node.uri, `${name} (${target.label} ↔ Working Tree)`);
}

function revisionPicks(refs: Refs): Pick[] {
  const separator = (label: string): Pick => ({ label, kind: vscode.QuickPickItemKind.Separator });
  const group = (label: string, icon: string, list: Refs['local'], current?: string): Pick[] =>
    list.length === 0
      ? []
      : [
          separator(label),
          ...list.map(ref => ({
            label: `$(${icon}) ${ref.name}`,
            description: ref.name === current ? `current · ${ref.when}` : ref.when,
            target: { ref: ref.name, label: ref.name },
          })),
        ];
  return [
    { label: '$(git-commit) HEAD', description: 'the last commit', target: { ref: 'HEAD', label: 'HEAD' } },
    ...(refs.upstream
      ? [{ label: `$(cloud) ${refs.upstream}`, description: `what ${refs.current} follows, as last fetched`, target: { ref: refs.upstream, label: refs.upstream } }]
      : []),
    { label: '$(diff-added) Staged', description: 'what git add recorded', target: { ref: INDEX, label: 'Staged' } },
    { label: '$(history) An earlier version of this file…', description: 'pick from the commits that changed it', target: 'history' },
    { label: '$(edit) A commit…', description: 'type its hash', target: 'typed' },
    ...group('branches', 'git-branch', refs.local, refs.current),
    ...group('remote branches', 'cloud', refs.remote),
    ...group('tags', 'tag', refs.tags),
  ];
}

async function pickCommit(root: string, relPath: string, name: string, options: GitOptions): Promise<Target | undefined> {
  const commits = await listFileCommits(root, relPath, 50, options);
  if (commits.length === 0) {
    void vscode.window.showInformationMessage(`${name} is in no commit yet.`);
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    commits.map(c => ({
      label: `$(git-commit) ${c.subject}`,
      description: `${c.short} · ${c.author} · ${c.when}`,
      target: { ref: c.hash, label: c.short, path: c.path },
    })),
    { title: `Compare ${name} with an earlier version`, placeHolder: 'Pick a commit, or type to search', matchOnDescription: true },
  );
  return picked?.target;
}

async function typeCommit(name: string): Promise<Target | undefined> {
  const typed = (
    await vscode.window.showInputBox({
      title: `Compare ${name} with a commit`,
      prompt: 'A commit hash, or anything git takes for one, such as main~2',
    })
  )?.trim();
  return typed ? { ref: typed, label: typed } : undefined;
}
