import * as path from 'path';
import * as vscode from 'vscode';
import type { GitError, GitOptions } from './core/git';
import { repoRelative } from './core/paths';
import { existsAt, INDEX, isUnmerged, listFileCommits, listRefs, type Refs } from './core/revisions';
import type { RepoStore } from './store';
import { headUri } from './views/headContent';
import { gitPath } from './workspace';

/** What the file is compared with: `ref` for git, `label` for the user, and the names the file may have there if known. */
interface Target {
  ref: string;
  label: string;
  paths?: string[];
}

type Pick = vscode.QuickPickItem & { target?: Target | 'history' | 'typed' };

/**
 * Compare with...: shows a file beside itself as it is in a branch, a tag, a
 * commit or the index. git runs only when the user asks, to list what there
 * is to pick from and to read the one file.
 */
export async function compareWithRevision(store: RepoStore, file: vscode.Uri): Promise<void> {
  const name = path.basename(file.fsPath);
  const repo = store.repoContaining(file.fsPath);
  if (!repo) {
    void vscode.window.showInformationMessage(`${name} isn't in a git repo.`);
    return;
  }
  const options = { gitPath: gitPath() };
  const relPath = repoRelative(repo.root, file.fsPath);
  // A file renamed since the last commit has its old name in the commits, and its new one in the index.
  const renamedFrom = repo.changes?.get(relPath)?.origPath;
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
  if (picked?.target === 'history') target = await pickCommit(repo.root, relPath, renamedFrom, name, options);
  else if (picked?.target === 'typed') target = await typeCommit(name);
  else target = picked?.target;
  if (!target) return;

  const names = target.paths ?? (renamedFrom ? [relPath, renamedFrom] : [relPath]);
  let inTarget: string | undefined;
  for (const candidate of names) {
    if (await existsAt(repo.root, target.ref, candidate, options)) {
      inTarget = candidate;
      break;
    }
  }
  if (!inTarget) {
    const conflict = target.ref === INDEX && (await isUnmerged(repo.root, relPath, options));
    void vscode.window.showInformationMessage(
      conflict ? `${name} is in a conflict, so nothing is staged for it yet.` : `${name} isn't in ${target.label}.`,
    );
    return;
  }
  const left = headUri(file, repo.root, inTarget, target.ref);
  await vscode.commands.executeCommand('vscode.diff', left, file, `${name} (${target.label} ↔ Working Tree)`);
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
            target: { ref: ref.full, label: ref.name },
          })),
        ];
  return [
    { label: '$(git-commit) HEAD', description: 'the last commit', target: { ref: 'HEAD', label: 'HEAD' } },
    ...(refs.upstream
      ? [{ label: `$(cloud) ${refs.upstream.name}`, description: `what ${refs.current} follows, as last fetched`, target: { ref: refs.upstream.full, label: refs.upstream.name } }]
      : []),
    { label: '$(diff-added) Staged', description: 'what git add recorded', target: { ref: INDEX, label: 'Staged' } },
    { label: '$(history) An earlier version of this file…', description: 'pick from the commits that changed it', target: 'history' },
    { label: '$(edit) A commit…', description: 'type its hash', target: 'typed' },
    ...group('branches', 'git-branch', refs.local, refs.current),
    ...group('remote branches', 'cloud', refs.remote),
    ...group('tags', 'tag', refs.tags),
  ];
}

async function pickCommit(
  root: string,
  relPath: string,
  renamedFrom: string | undefined,
  name: string,
  options: GitOptions,
): Promise<Target | undefined> {
  let commits = await listFileCommits(root, relPath, 50, options);
  // No commit has the new name of a file renamed since the last one.
  if (commits.length === 0 && renamedFrom) commits = await listFileCommits(root, renamedFrom, 50, options);
  if (commits.length === 0) {
    void vscode.window.showInformationMessage(`${name} is in no commit yet.`);
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    commits.map(c => ({
      label: `$(git-commit) ${c.subject}`,
      description: `${c.short} · ${c.author} · ${c.when}`,
      target: { ref: c.hash, label: c.short, paths: c.paths },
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
