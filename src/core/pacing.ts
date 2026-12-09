// How often git runs: when a repo is checked after its files change, how long
// a repo whose check timed out is left alone, and how many git processes run
// at once when git is slow. Nothing here starts git or a timer.

export interface PacingOptions {
  /** How long files must be quiet before the repo is checked. */
  debounceMs: number;
  /** The longest a check waits for quiet, so files that keep changing don't put it off forever. */
  maxWaitMs: number;
  /** The gap after a check, as a multiple of how long it took, so a slow repo isn't checked back to back. */
  busyFactor: number;
  /** The longest gap after a check that worked. */
  maxGapMs: number;
  /** The gap after a check that timed out; doubled for each one in a row. */
  retryMs: number;
  /** The longest gap after a check that timed out. */
  maxRetryMs: number;
}

export const DEFAULT_PACING: PacingOptions = {
  debounceMs: 400,
  maxWaitMs: 2_000,
  busyFactor: 4,
  maxGapMs: 30_000,
  retryMs: 30_000,
  maxRetryMs: 10 * 60_000,
};

interface Pace {
  /** When the first change since the last check was seen. */
  burstStart?: number;
  /** No check set off by a change starts before this. */
  notBefore: number;
  /** Checks that timed out in a row. */
  failures: number;
}

/**
 * Says when to check a repo whose files changed. A check waits for the
 * changes to stop, but only so long; then for a while after the last check,
 * longer the slower that was; and much longer after a check that timed out,
 * which would only time out again and keep the disk busy meanwhile.
 */
export class ChangePacer {
  private readonly paces = new Map<string, Pace>();

  constructor(private readonly options: PacingOptions = DEFAULT_PACING) {}

  private pace(key: string): Pace {
    let pace = this.paces.get(key);
    if (!pace) this.paces.set(key, (pace = { notBefore: 0, failures: 0 }));
    return pace;
  }

  /** A change was seen at `now`: how long from now to wait before checking. */
  delay(key: string, now: number): number {
    const pace = this.pace(key);
    pace.burstStart ??= now;
    const quiet = Math.min(now + this.options.debounceMs, pace.burstStart + this.options.maxWaitMs);
    return Math.max(quiet, pace.notBefore, now) - now;
  }

  /** The check the changes waited for is starting, so the next change begins a new wait. */
  started(key: string): void {
    this.pace(key).burstStart = undefined;
  }

  /** A check ended at `now` after `durationMs`. Returns how many have timed out in a row, this one included. */
  finished(key: string, now: number, durationMs: number, timedOut: boolean): number {
    const pace = this.pace(key);
    pace.failures = timedOut ? pace.failures + 1 : 0;
    const gap = timedOut
      ? Math.min(this.options.retryMs * 2 ** (pace.failures - 1), this.options.maxRetryMs)
      : Math.min(durationMs * this.options.busyFactor, this.options.maxGapMs);
    pace.notBefore = now + gap;
    return pace.failures;
  }

  /** Whether the last check timed out and it's too soon to try again, so only the user should ask for one. */
  isResting(key: string, now: number): boolean {
    const pace = this.paces.get(key);
    return pace !== undefined && pace.failures > 0 && now < pace.notBefore;
  }

  forget(key: string): void {
    this.paces.delete(key);
  }
}

/**
 * How many git processes run at once: the user's limit, halved each time a
 * check times out, since more processes only make a struggling disk slower,
 * and raised by one again after every `recoverAfter` checks that work.
 */
export class AdaptiveLimit {
  private current: number;
  private streak = 0;

  constructor(
    private max: number,
    private readonly recoverAfter = 20,
  ) {
    this.current = max;
  }

  get limit(): number {
    return this.current;
  }

  /** The user's limit changed, which starts over from it. */
  setMax(max: number): void {
    this.max = max;
    this.current = max;
    this.streak = 0;
  }

  timedOut(): number {
    this.streak = 0;
    this.current = Math.max(1, Math.floor(this.current / 2));
    return this.current;
  }

  succeeded(): number {
    if (this.current < this.max && ++this.streak >= this.recoverAfter) {
      this.current++;
      this.streak = 0;
    }
    return this.current;
  }
}

/** A number setting kept within `min` and `max`, or `fallback` when it isn't a number. Settings aren't checked against their schema. */
export function clampSetting(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/**
 * What a repo's rows show, as text to compare: when a check leaves it the
 * same, nothing needs drawing again. The tooltip's "Last fetch: 5 minutes
 * ago" is left out, as it changes by itself; the time of the fetch is in.
 * So is the commit checked out, which the row of the repo a submodule is in
 * tells apart even when the submodule's own rows read the same.
 */
export function viewSignature(
  view: { kind: string; badge?: string; description: string; contextValue: string },
  error: string | undefined,
  lastFetch: number | undefined,
  upstream: string | undefined,
  head: string | undefined,
  files: readonly { path: string; origPath?: string; letter: string; staged: boolean; unstaged: boolean }[],
): string {
  const parts = [view.kind, view.badge ?? '', view.description, view.contextValue, error ?? '', String(lastFetch ?? ''), upstream ?? '', head ?? ''];
  for (const f of files) parts.push(f.path, f.origPath ?? '', f.letter + (f.staged ? 's' : '') + (f.unstaged ? 'u' : ''));
  return parts.join('\0');
}
