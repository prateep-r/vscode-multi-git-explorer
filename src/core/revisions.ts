import { runGit, type GitOptions } from './git';

/** Stands for the index, what `git add` recorded, where a branch, tag or commit is given: `:path` names a file in it. */
export const INDEX = '';

export interface Ref {
  /** As git takes it, like "main", "origin/main" or "v1.2.0". */
  name: string;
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
  /** The branch the current one follows, like "origin/main". */
  upstream?: string;
}

const REF_FORMAT = '%(refname)%00%(creatordate:relative)%00%(HEAD)%00%(upstream:short)';

/** Parses `git for-each-ref --sort=-creatordate --format=<REF_FORMAT>` for heads, remotes and tags. */
export function parseRevisionRefs(output: string): Refs {
  const refs: Refs = { local: [], remote: [], tags: [] };
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [ref, when, head, upstream] = line.split('\0');
    if (ref.startsWith('refs/heads/')) {
      const name = ref.slice('refs/heads/'.length);
      refs.local.push({ name, when });
      if (head === '*') {
        refs.current = name;
        refs.upstream = upstream || undefined;
      }
    } else if (ref.startsWith('refs/tags/')) {
      refs.tags.push({ name: ref.slice('refs/tags/'.length), when });
    } else if (!ref.endsWith('/HEAD')) {
      refs.remote.push({ name: ref.slice('refs/remotes/'.length), when });
    }
  }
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
  /** What the file was called in that commit, which differs from its name now before a rename. */
  path: string;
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
    commits.push({ hash, short, subject, author, when, path: names.find(Boolean) ?? relPath });
  }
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
    await runGit(root, ['cat-file', '-e', `${ref}:${relPath}`], options);
    return true;
  } catch {
    return false;
  }
}
