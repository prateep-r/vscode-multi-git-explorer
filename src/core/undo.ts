/** The file operations of the file tree that can be undone, as in the built-in Explorer. */
export type FileOpKind = 'create' | 'delete' | 'rename' | 'move' | 'paste' | 'import';

/**
 * Whether undoing asks first, as the built-in Explorer decides with
 * `explorer.confirmUndo` (VS Code 1.145, fileActions.ts): creating always
 * asks, renames and moves only when "verbose", pastes and imports unless
 * "light", and deletes never.
 */
export function confirmsUndo(kind: FileOpKind, level: unknown): boolean {
  switch (kind) {
    case 'create':
      return true;
    case 'rename':
    case 'move':
      return level === 'verbose';
    case 'paste':
    case 'import':
      return level !== 'light';
    case 'delete':
      return false;
  }
}

/** The name an operation goes by in the undo question, worded as the built-in Explorer words it. */
export function undoLabel(kind: FileOpKind, names: readonly string[], newName?: string): string {
  const many = names.length > 1;
  switch (kind) {
    case 'create':
      return `Create ${names[0]}`;
    case 'delete':
      return many ? `Delete ${names.length} files` : `Delete ${names[0]}`;
    case 'rename':
      return `Rename ${names[0]} to ${newName}`;
    case 'move':
      return many ? `Move ${names.length} files` : `Move ${names[0]}`;
    case 'paste':
      return many ? `Paste ${names.length} files` : `Paste ${names[0]}`;
    case 'import':
      return many ? `Import ${names.length} resources` : `Import ${names[0]}`;
  }
}

/** The most operations kept for undoing; older ones are forgotten. */
export const MAX_UNDO_OPS = 50;
/** The most memory, in bytes, that the kept operations may hold, such as the contents of deleted files. */
export const MAX_UNDO_BYTES = 100_000_000;

/**
 * Done and undone operations: undoing moves one from done to undone, redoing
 * back. A new operation clears undone. The oldest are forgotten once there
 * are more than `maxOps`, or they hold more than `maxBytes` together, so a
 * long session doesn't keep every file it ever deleted in memory.
 */
export class UndoStack<T> {
  private done: T[] = [];
  private undone: T[] = [];
  private readonly bytes = new Map<T, number>();

  constructor(
    private readonly maxOps = MAX_UNDO_OPS,
    private readonly maxBytes = MAX_UNDO_BYTES,
  ) {}

  /** Records an operation that holds `bytes` of memory for undoing it. */
  record(op: T, bytes = 0): void {
    this.done.push(op);
    for (const dropped of this.undone) this.bytes.delete(dropped);
    this.undone = [];
    this.bytes.set(op, bytes);
    let held = 0;
    for (const size of this.bytes.values()) held += size;
    while (this.done.length > this.maxOps || (held > this.maxBytes && this.done.length > 0)) {
      const oldest = this.done.shift()!;
      held -= this.bytes.get(oldest)!;
      this.bytes.delete(oldest);
    }
  }

  get canUndo(): boolean {
    return this.done.length > 0;
  }

  get canRedo(): boolean {
    return this.undone.length > 0;
  }

  /** The last done operation, taken off the stack. Put it back with `undone` or `cancelUndo`. */
  takeUndo(): T | undefined {
    return this.done.pop();
  }

  takeRedo(): T | undefined {
    return this.undone.pop();
  }

  undoneOp(op: T): void {
    this.undone.push(op);
  }

  redoneOp(op: T): void {
    this.done.push(op);
  }

  /** Drops an operation that was taken off and couldn't be undone or redone, with the memory it held. */
  forget(op: T): void {
    this.bytes.delete(op);
  }

  /** Puts back an operation the user chose not to undo. */
  cancelUndo(op: T): void {
    this.done.push(op);
  }
}
