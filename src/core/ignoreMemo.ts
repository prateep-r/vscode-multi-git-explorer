/**
 * Remembers which of a repo's files git ignores, as `git check-ignore` said,
 * so a change to one, such as a log or a build's output, doesn't set off a
 * status check that would find nothing. Only the exact paths asked about are
 * remembered: a folder being ignored says nothing of a file in it that was
 * added to git anyway. Forgets everything once it holds `max` paths.
 */
export class IgnoreMemo {
  private readonly known = new Map<string, boolean>();

  constructor(private readonly max = 5_000) {}

  /** Whether git ignores the path, or undefined when it hasn't been asked about. */
  get(fsPath: string): boolean | undefined {
    return this.known.get(fsPath);
  }

  /** The paths not asked about yet. */
  unknown(paths: Iterable<string>): string[] {
    return [...paths].filter(p => !this.known.has(p));
  }

  /** Records git's answer for the paths asked about. */
  learn(asked: readonly string[], ignored: ReadonlySet<string>): void {
    if (this.known.size + asked.length > this.max) this.known.clear();
    for (const p of asked) this.known.set(p, ignored.has(p));
  }
}
