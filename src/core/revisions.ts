import { runGit, type GitOptions } from './git';

/** Stands for the index, what `git add` recorded, where a branch, tag or commit is given: `:path` names a file in it. */
export const INDEX = '';

export interface Ref {
  /** As the user knows it, like "main", "origin/main" or "v1.2.0". */
  name: string;
  /** As git takes it without mistaking a branch for a tag of the same name, like "refs/heads/main". */
  full: string;
  /** When its commit, or an annotated tag, was made, like "3 days ago". */
  when: string;
}

/** What a file can be compared with, newest first. */
export interface Refs {
  local: Ref[];
  remote: Ref[];
  tags: Ref[];
  /** The branch checked out, if one is. */
  current?: string;
  /** The branch the current one follows, like "origin/main", if it's still there. */
  upstream?: { name: string; full: string };
}

const REF_FORMAT = '%(refname)%00%(creatordate:relative)%00%(HEAD)%00%(upstream:short)%00%(upstream)';

/** Parses `git for-each-ref --sort=-creatordate --format=<REF_FORMAT>` for heads, remotes and tags. */
export function parseRevisionRefs(output: string): Refs {
  const refs: Refs = { local: [], remote: [], tags: [] };
  const all = new Set<string>();
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [full, when, head, upstream, upstreamFull] = line.split('\0');
    all.add(full);
    if (full.startsWith('refs/heads/')) {
      const name = full.slice('refs/heads/'.length);
      refs.local.push({ name, full, when });
      if (head === '*') {
        refs.current = name;
        if (upstream) refs.upstream = { name: upstream, full: upstreamFull };
      }
    } else if (full.startsWith('refs/tags/')) {
      refs.tags.push({ name: full.slice('refs/tags/'.length), full, when });
      // A remote's HEAD only says which of its branches is the default one.
    } else if (!/^refs\/remotes\/[^/]+\/HEAD$/.test(full)) {
      refs.remote.push({ name: full.slice('refs/remotes/'.length), full, when });
    }
  }
  // git still names a branch as followed after it was deleted or pruned.
  if (refs.upstream && !all.has(refs.upstream.full)) refs.upstream = undefined;
  return refs;
}

export async function listRefs(root: string, options?: GitOptions): Promise<Refs> {
  const output = await runGit(
    root,
    ['for-each-ref', '--sort=-creatordate', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes', 'refs/tags'],
    options,
  );
  return parseRevisionRefs(output);
}

/** A commit that changed a file. */
export interface FileCommit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  when: string;
  /**
   * What the file was called in that commit, which differs from its name now
   * before a rename. git gives no name for a merge, so there it's what the
   * commits around it call the file, the likeliest first.
   */
  paths: string[];
}

// Each commit starts with a byte no subject holds, as the file's name follows on lines of its own.
const LOG_FORMAT = '%x01%H%x00%h%x00%s%x00%an%x00%cr';

/** Parses `git log --follow --name-only --format=<LOG_FORMAT>` of the file now called `relPath`. */
export function parseFileLog(output: string, relPath: string): FileCommit[] {
  const commits: FileCommit[] = [];
  for (const record of output.split('\x01')) {
    if (!record.trim()) continue;
    const [header, ...names] = record.split('\n');
    const [hash, short, subject, author, when] = header.split('\0');
    commits.push({ hash, short, subject, author, when, paths: names.filter(Boolean).slice(0, 1) });
  }
  const named = commits.map(c => c.paths[0] as string | undefined);
  commits.forEach((commit, i) => {
    if (commit.paths.length) return;
    // The name after a commit is the one in the next newer commit; before it, the one in the next older.
    const newer = named.slice(0, i).reverse().find(Boolean) ?? relPath;
    const older = named.slice(i + 1).find(Boolean) ?? newer;
    commit.paths = [...new Set([newer, older])];
  });
  return commits;
}

/**
 * The last `limit` commits that changed a file, newest first, through its
 * renames. None for a file never committed, or a repo without commits.
 */
export async function listFileCommits(root: string, relPath: string, limit = 50, options?: GitOptions): Promise<FileCommit[]> {
  try {
    const output = await runGit(
      root,
      // Names as they are, not quoted and escaped where they aren't ASCII.
      ['-c', 'core.quotePath=false', 'log', `-n${limit}`, '--follow', '--name-only', `--format=${LOG_FORMAT}`, '--', relPath],
      options,
    );
    return parseFileLog(output, relPath);
  } catch {
    return [];
  }
}

/**
 * Whether the file is in a branch, tag or commit, or in the index (`INDEX`).
 * Not for anything git would read as an option instead, as `ref` may be typed by the user.
 */
export async function existsAt(root: string, ref: string, relPath: string, options?: GitOptions): Promise<boolean> {
  if (ref.startsWith('-')) return false;
  try {
    // Not a folder or a submodule that had the file's name then.
    return (await runGit(root, ['cat-file', '-t', `${ref}:${relPath}`], options)).trim() === 'blob';
  } catch {
    return false;
  }
}

/** Whether the file is in a conflict: the index then holds each side's file, and none as staged. */
export async function isUnmerged(root: string, relPath: string, options?: GitOptions): Promise<boolean> {
  try {
    return (await runGit(root, ['ls-files', '--unmerged', '--', relPath], options)).trim() !== '';
  } catch {
    return false;
  }
}
