// What the extension did in the background, written to its log every few
// minutes, so that a machine that slowed down while left alone can be looked
// into afterwards. Nothing here starts git or a timer.

export interface HealthSample {
  /** How long the sample covers. */
  elapsedMs: number;
  /** How much later than asked the timer fired: large when the extension host, or the whole machine, was held up. */
  lateMs: number;
  repos: number;
  /** git processes started, and those stopped for taking too long. */
  gitStarted: number;
  gitTimedOut: number;
  /** The longest a git process took. */
  gitSlowestMs: number;
  /** git processes running now. */
  gitRunning: number;
  /** Status checks waiting or running now. */
  queued: number;
  /** Repos whose changed files wait for a check. */
  waiting: number;
  /** Files the watcher reported. */
  fileEvents: number;
  /** Memory of the extension host, which every extension shares. */
  heapBytes: number;
  rssBytes: number;
}

/** A time as the log shows it: local, to the second. */
export function logTime(date: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ` +
    `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
  );
}

export function healthLine(sample: HealthSample): string {
  const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
  const seconds = Math.round(sample.elapsedMs / 1000);
  return (
    `Health: last ${seconds} s (timer ${Math.round(sample.lateMs)} ms late): ` +
    `${sample.repos} repos, ` +
    `git started ${sample.gitStarted}, timed out ${sample.gitTimedOut}, slowest ${Math.round(sample.gitSlowestMs)} ms, running ${sample.gitRunning}; ` +
    `checks queued ${sample.queued}, repos waiting ${sample.waiting}; ` +
    `file events ${sample.fileEvents}; ` +
    `host heap ${mb(sample.heapBytes)} MB, rss ${mb(sample.rssBytes)} MB`
  );
}
