import * as path from 'path';

/**
 * Remembers which of a repo's files git ignores, as `git check-ignore` said,
 * so a change to one, such as a log or a build's output, doesn't set off a
 * status check that would find nothing. A path git ignores stands for all
 * below it: git names a folder only when nothing in it was added to git, and
 * then every file in it is ignored too. A path it doesn't ignore says
 * nothing of the paths below. Forgets everything once it holds `max` paths.
 */
export class IgnoreMemo {
  private readonly known = new Map<string, boolean>();

  constructor(private readonly max = 5_000) {}

  /** Whether git ignores the path, or undefined when neither it nor a folder above it has been asked about. */
  get(fsPath: string): boolean | undefined {
    for (let dir = path.dirname(fsPath); ; dir = path.dirname(dir)) {
      if (this.known.get(dir)) return true;
      if (path.dirname(dir) === dir) break;
    }
    return this.known.get(fsPath);
  }

  /** The paths not asked about yet. */
  unknown(paths: Iterable<string>): string[] {
    return [...paths].filter(p => this.get(p) === undefined);
  }

  /** Records git's answer for the paths asked about. */
  learn(asked: readonly string[], ignored: ReadonlySet<string>): void {
    if (this.known.size + asked.length > this.max) this.known.clear();
    for (const p of asked) this.known.set(p, ignored.has(p));
  }
}

/**
 * The folders between `root` and each of the paths, to ask git about with
 * them: a build writes thousands of files to a folder git ignores, and
 * knowing the folder answers for them all.
 */
export function foldersAbove(root: string, paths: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const fsPath of paths) {
    for (let dir = path.dirname(fsPath); dir.length > root.length && !folders.has(dir); dir = path.dirname(dir)) folders.add(dir);
  }
  return [...folders];
}
