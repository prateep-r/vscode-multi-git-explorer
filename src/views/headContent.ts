import * as vscode from 'vscode';
import { runGit } from '../core/git';
import { gitPath } from '../workspace';

/** Read-only documents holding a file as it is in HEAD, or in another commit or the index, for the left side of diffs. */
export const HEAD_SCHEME = 'multi-git-explorer-head';
/** How long a repo's git files stay quiet before the open documents are read again: one command writes several. */
export const REREAD_DELAY_MS = 250;

interface Source {
  root: string;
  path: string | null;
  ref: string;
}

/**
 * A URI for `relPath` at HEAD in the repo at `root`, or at `ref`: a branch,
 * a tag, a commit, or '' for the index. It keeps the real file's path so the
 * diff editor shows the right name and language. With no `relPath` the
 * document is empty, for files that are new or deleted.
 */
export function headUri(fileUri: vscode.Uri, root: string, relPath: string | undefined, ref = 'HEAD'): vscode.Uri {
  return fileUri.with({ scheme: HEAD_SCHEME, query: JSON.stringify({ root, path: relPath ?? null, ref } satisfies Source) });
}

/**
 * Reads the documents from git, and again when the repo's commits, branches
 * or index change while they are open, so a diff with HEAD, a branch or
 * what's staged doesn't go stale. A full commit hash always names the same
 * content, so those aren't read again.
 */
export class HeadContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;
  private readonly changedRoots = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly subscription: vscode.Disposable | undefined;

  constructor(onDidChangeGit?: vscode.Event<string>) {
    this.subscription = onDidChangeGit?.(root => {
      this.changedRoots.add(root);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.reread(), REREAD_DELAY_MS);
    });
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { root, path, ref } = JSON.parse(uri.query) as Source;
    if (!path) return '';
    try {
      return await runGit(root, ['show', `${ref}:${path}`], { gitPath: gitPath() });
    } catch {
      return '';
    }
  }

  private reread(): void {
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme !== HEAD_SCHEME) continue;
      const { root, path, ref } = JSON.parse(document.uri.query) as Source;
      if (path && this.changedRoots.has(root) && !/^[0-9a-f]{40,}$/.test(ref)) this._onDidChange.fire(document.uri);
    }
    this.changedRoots.clear();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.subscription?.dispose();
    this._onDidChange.dispose();
  }
}
