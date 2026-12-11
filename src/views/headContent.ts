import * as vscode from 'vscode';
import { runGit } from '../core/git';
import { gitPath } from '../workspace';

/** Read-only documents holding a file as it is in HEAD, or in another commit or the index, for the left side of diffs. */
export const HEAD_SCHEME = 'multi-git-explorer-head';

/**
 * A URI for `relPath` at HEAD in the repo at `root`, or at `ref`: a branch,
 * a tag, a commit, or '' for the index. It keeps the real file's path so the
 * diff editor shows the right name and language. With no `relPath` the
 * document is empty, for files that are new or deleted.
 */
export function headUri(fileUri: vscode.Uri, root: string, relPath: string | undefined, ref = 'HEAD'): vscode.Uri {
  return fileUri.with({ scheme: HEAD_SCHEME, query: JSON.stringify({ root, path: relPath ?? null, ref }) });
}

export class HeadContentProvider implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { root, path, ref } = JSON.parse(uri.query) as { root: string; path: string | null; ref: string };
    if (!path) return '';
    try {
      return await runGit(root, ['show', `${ref}:${path}`], { gitPath: gitPath() });
    } catch {
      return '';
    }
  }
}
