import * as path from 'path';

/** `dir` with one path separator at the end. Drive roots such as `D:\` and `/` already have one. */
export function withSep(dir: string): string {
  return dir.endsWith(path.sep) ? dir : dir + path.sep;
}

/**
 * Tells whether a folder has an entry called `name`, given the names read
 * from it. With `caseless`, as on macOS and Windows, `Readme.md` is there
 * when the disk has `README.md`, as it is to anything that opens it.
 */
export function nameLookup(names: readonly string[], caseless: boolean): (name: string) => boolean {
  const fold = (name: string) => (caseless ? name.toLowerCase() : name);
  const known = new Set(names.map(fold));
  return name => known.has(fold(name));
}

/** Whether `fsPath` is strictly inside the folder `dir`. */
export function isInside(fsPath: string, dir: string): boolean {
  return fsPath !== dir && fsPath.startsWith(withSep(dir));
}

/** Whether `fsPath` is the folder `dir` or inside it. */
export function isAtOrInside(fsPath: string, dir: string): boolean {
  return fsPath === dir || isInside(fsPath, dir);
}

/** `fsPath` relative to a repo root, with forward slashes, as git writes paths. Empty for the root itself. */
export function repoRelative(root: string, fsPath: string): string {
  return path.relative(root, fsPath).split(path.sep).join('/');
}

/** The first folder name of `fsPath` below `dir`, which must contain it. */
export function firstPartBelow(fsPath: string, dir: string): string {
  return fsPath.slice(withSep(dir).length).split(path.sep)[0];
}

/**
 * A folder path as a literal pattern for the Search view's "files to include",
 * where `*`, `?`, `[` and braces have glob meanings. Each is wrapped in a
 * character class, so a Next.js folder like `app/[id]` matches itself.
 */
export function literalGlob(text: string): string {
  return text.replace(/[*?[{}]/g, c => `[${c}]`);
}

/**
 * A path as it reads under a workspace folder. git writes real paths, with
 * symbolic links followed (`/private/var/…` for `/var/…` on macOS), while
 * VS Code reports files under the folders as they were opened. `folders`
 * pairs each folder's real path with the path it was opened by.
 */
export function underOpenedFolder(fsPath: string, folders: readonly (readonly [real: string, opened: string])[]): string {
  for (const [real, opened] of folders) {
    if (isAtOrInside(fsPath, real)) return opened + fsPath.slice(real.length);
  }
  return fsPath;
}

/**
 * Drops from `kept` the paths at or inside a removed one. One pass over
 * `kept`, however many were removed, as a folder goes with thousands of files.
 */
export function forgetRemoved(kept: Map<string, unknown> | Set<string>, removed: ReadonlySet<string>): void {
  for (const key of [...kept.keys()]) {
    for (let p = key; ; p = path.dirname(p)) {
      if (removed.has(p)) {
        kept.delete(key);
        break;
      }
      if (path.dirname(p) === p) break;
    }
  }
}
