import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { discoverRepos } from './core/discovery';
import { checkIgnore, gitStats, readStatus, type GitError } from './core/git';
import { readCheapState, readFingerprint, type CheapState } from './core/gitDir';
import { healthLine, logTime } from './core/health';
import { IgnoreMemo, foldersAbove } from './core/ignoreMemo';
import { firstPartBelow, isInside, underOpenedFolder, withSep } from './core/paths';
import { AdaptiveLimit, ChangePacer, clampSetting, viewSignature, type PacingOptions } from './core/pacing';
import { gitPath, localFolders, maxConcurrency } from './workspace';
import type { ChangedFile, StatusSummary } from './core/porcelain';
import { Limiter, Priority, TaskQueue, runPool } from './core/queue';
import { describeRepo, type RepoView } from './core/state';

export interface RepoEntry {
  root: string;
  name: string;
  isSubmodule: boolean;
  cheap?: CheapState;
  status?: StatusSummary;
  /** Changed files by path relative to the root (forward slashes; untracked folders end with "/"). */
  changes?: Map<string, ChangedFile>;
  error?: string;
  /** What `.git` looked like when the last check started (see `readFingerprint`). */
  fingerprint?: string;
  /** True once a status check has been asked for since the last change. */
  requested: boolean;
  /** What the rows showed after the last check (see `viewSignature`), to tell whether a check changed anything. */
  signature?: string;
  /** The next check tells the views even if it changes nothing, as the user asked for it. */
  announce: boolean;
  view: RepoView;
}

const CHEAP_READ_CONCURRENCY = 32;
/** How long to wait after folders appear or go away before searching for repos again. */
const DISCOVER_DEBOUNCE_MS = 500;
const EMIT_BATCH_MS = 100;
const FOCUS_THROTTLE_MS = 10_000;
/**
 * Workspaces with more repos than this are checked more sparingly, since a
 * git process per repo adds up: on focus and in the background only the
 * repos whose `.git` changed are checked, the others one at a time so that
 * each has its turn every FULL_REFRESH_MS, and at startup the repos off
 * screen wait STARTUP_PAUSE_MS and are then checked one every STARTUP_GAP_MS.
 */
export const LARGE_WORKSPACE_REPOS = 100;
/**
 * How long the first search for repos in a large workspace waits before
 * checking the repos that aren't on screen, so VS Code and other extensions
 * can start up first.
 */
export const STARTUP_PAUSE_MS = 5_000;
/**
 * How long after one of those repos is asked for the next is, so that the
 * first checks of a large workspace aren't a burst of process launches
 * either (see FULL_REFRESH_MS).
 */
const STARTUP_GAP_MS = 250;
/**
 * How often the background refresh checks each repo of a large workspace, to
 * catch what the file watcher missed. They're checked in turn, spread evenly
 * over this time: a git process for every repo at once is a burst of process
 * launches, which security software that inspects each one can choke on.
 */
const FULL_REFRESH_MS = 30 * 60_000;
/** The longest `backgroundRefreshMinutes`: a day. A timer of more than 24.8 days fires at once, over and over. */
const MAX_BACKGROUND_MINUTES = 24 * 60;
/** How often the log says what ran in the background (see `healthLine`). */
const HEALTH_MS = 5 * 60_000;
/** Files inside .git whose changes affect what we show. */
const RELEVANT_GIT_FILES = /^(HEAD|index|FETCH_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|ORIG_HEAD|config|packed-refs|refs|logs|rebase-merge|rebase-apply|info)$/;
/** Changed files remembered per repo between checks, to ask git which it ignores; with more, the repo is just checked. */
const MAX_CHANGED_PATHS = 200;
/** How many `git check-ignore` run at once, beside the status checks: a build writes to many repos together. */
const IGNORE_CHECK_CONCURRENCY = 2;
/** New files and folders remembered between searches for repos, to tell whether any is a folder; with more, repos are just searched for. */
const MAX_CREATED_PATHS = 100;
/** Stands among a repo's changed files for a change that always needs a check, such as one inside `.git`. */
const MUST_CHECK = '';

function config() {
  return vscode.workspace.getConfiguration('multiGitExplorer');
}

/**
 * Keeps the state of every repo in the workspace up to date, while running
 * as few git processes as possible: branch and in-progress operations are
 * read straight from `.git`, and `git status` runs through a priority queue
 * so visible repos and repos the user is working in are checked first.
 */
export class RepoStore implements vscode.Disposable {
  private readonly repos = new Map<string, RepoEntry>();
  /** Roots sorted longest first, so the first prefix match is the innermost repo. */
  /** Repo roots in sorted order, so the repos below a folder are next to each other. */
  private sortedRoots: string[] = [];
  private scanned = new Set<string>();
  /** Folders past the depth limit that the user scanned, searched again on every discovery. */
  private readonly userScans = new Set<string>();
  /** How many git processes run at once: `maxConcurrency`, or fewer while checks time out. */
  private readonly limit = new AdaptiveLimit(maxConcurrency());
  private readonly queue = new TaskQueue(this.limit.limit);
  /** When each repo is checked after its files change, and which are left alone after timing out. */
  private readonly pacer: ChangePacer;
  private readonly debounce = new Map<string, NodeJS.Timeout>();
  /** The files that changed in each repo since its last check, or MUST_CHECK. */
  private readonly changedPaths = new Map<string, Set<string>>();
  /** Which files of each repo git ignores, as far as asked. */
  private readonly ignoreMemos = new Map<string, IgnoreMemo>();
  /** Git directories that aren't `.git` in their repo (linked worktrees, submodules), to their repo. */
  private readonly linkedGitDirs = new Map<string, string>();
  /** Each workspace folder's real path, with the path it was opened by (see `underOpenedFolder`). */
  private realFolders: (readonly [string, string])[] = [];
  private pendingChanged = new Set<string>();
  private emitTimer?: NodeJS.Timeout;
  private discoverTimer?: NodeJS.Timeout;
  /** What appeared in searched folders since the last search: only a folder can be, or hold, a new repo. */
  private readonly createdPaths = new Set<string>();
  /** The search that's waiting runs whatever appeared. */
  private mustDiscover = false;
  private lastFocusRefresh = 0;
  private backgroundTimer?: NodeJS.Timeout;
  /** The next check of a repo in its turn (see `sweep`). */
  private sweepTimer?: NodeJS.Timeout;
  /** How many repos have had their turn: the next is this far into `sortedRoots`, going round. */
  private sweepAt = 0;
  private startupTimer?: NodeJS.Timeout;
  private readonly healthEvery: number;
  private readonly healthTimer: NodeJS.Timeout;
  /** Files the watcher reported since the extension started. */
  private fileEvents = 0;
  /** When the last health line was written, and the counts then. */
  private lastHealth = { at: Date.now(), gitStarted: gitStats.started, gitTimedOut: gitStats.timedOut, fileEvents: 0 };
  private discovered = false;
  private discovering?: Promise<void>;
  /** The search that's running, or the next, tells the views even if it finds nothing new. */
  private announceDiscover = false;
  /** A search was asked for while one ran, which may have read the folders and settings before they changed. */
  private discoverAgain = false;
  private readonly ignoreChecks = new Limiter(IGNORE_CHECK_CONCURRENCY);
  private readonly disposables: vscode.Disposable[] = [];

  private readonly _onDidChangeRepos = new vscode.EventEmitter<string[]>();
  /** Fires with the roots of repos whose state changed. */
  readonly onDidChangeRepos = this._onDidChangeRepos.event;

  private readonly _onDidDiscover = new vscode.EventEmitter<void>();
  /** Fires when the set of repos or scanned folders changed. */
  readonly onDidDiscover = this._onDidDiscover.event;

  private readonly _onDidChangeFolder = new vscode.EventEmitter<string>();
  /** Fires with a folder whose direct contents changed (file added or removed). */
  readonly onDidChangeFolder = this._onDidChangeFolder.event;

  private readonly _onDidChangeGit = new vscode.EventEmitter<string>();
  /** Fires with the root of a repo as soon as its commits, branches or index were written, before it's checked. */
  readonly onDidChangeGit = this._onDidChangeGit.event;

  private readonly _onDidRemove = new vscode.EventEmitter<string>();
  /** Fires with a file or folder that was removed, so what's remembered of it can be dropped. */
  readonly onDidRemove = this._onDidRemove.event;

  /** `options` are for tests: how long `git status` may take, the pacing of checks, how often the health line is written, how long the repos of a large workspace take to all have their turn, and how far apart its first checks are. */
  constructor(
    private readonly log: vscode.OutputChannel,
    private readonly options: { statusTimeoutMs?: number; pacing?: PacingOptions; healthMs?: number; fullRefreshMs?: number; startupGapMs?: number } = {},
  ) {
    this.pacer = new ChangePacer(options.pacing);
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    this.disposables.push(
      watcher,
      watcher.onDidChange(uri => this.onFileEvent(uri, 'change')),
      watcher.onDidCreate(uri => this.onFileEvent(uri, 'create')),
      watcher.onDidDelete(uri => this.onFileEvent(uri, 'delete')),
      vscode.window.onDidChangeWindowState(state => this.onWindowState(state)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.discover(true)),
      vscode.workspace.onDidChangeConfiguration(e => this.onConfigChange(e)),
      this._onDidChangeRepos,
      this._onDidDiscover,
      this._onDidChangeFolder,
      this._onDidChangeGit,
      this._onDidRemove,
    );
    this.startBackgroundRefresh();
    this.healthEvery = options.healthMs ?? HEALTH_MS;
    this.healthTimer = setInterval(() => this.logHealth(), this.healthEvery);
  }

  dispose(): void {
    this.disposables.forEach(d => d.dispose());
    this.queue.clear();
    this.debounce.forEach(clearTimeout);
    clearTimeout(this.emitTimer);
    clearTimeout(this.discoverTimer);
    clearTimeout(this.startupTimer);
    clearInterval(this.backgroundTimer);
    clearTimeout(this.sweepTimer);
    clearInterval(this.healthTimer);
  }

  // ---- Queries ------------------------------------------------------------

  all(): RepoEntry[] {
    return [...this.repos.values()];
  }

  get(root: string): RepoEntry | undefined {
    return this.repos.get(root);
  }

  /**
   * The innermost repo that contains `fsPath` (or is `fsPath`). It walks up
   * from the path, so it takes as long as the path is deep, however many repos
   * there are; drawing a row asks for it.
   */
  repoContaining(fsPath: string): RepoEntry | undefined {
    let dir = fsPath;
    while (!this.repos.has(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    return this.repos.get(dir);
  }

  /** Repos strictly below `dir`, found by a binary search of the sorted roots. */
  reposUnder(dir: string): RepoEntry[] {
    const prefix = withSep(dir);
    let low = 0;
    let high = this.sortedRoots.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.sortedRoots[mid] < prefix) low = mid + 1;
      else high = mid;
    }
    const found: RepoEntry[] = [];
    for (let i = low; i < this.sortedRoots.length && this.sortedRoots[i].startsWith(prefix); i++) found.push(this.repos.get(this.sortedRoots[i])!);
    return found;
  }

  isScanned(dir: string): boolean {
    return this.scanned.has(dir);
  }

  /** How many repos have finished their first status check. */
  progress(): { done: number; total: number } {
    let done = 0;
    for (const repo of this.repos.values()) if (repo.status || repo.error) done++;
    return { done, total: this.repos.size };
  }

  // ---- Discovery ----------------------------------------------------------

  /**
   * Searches all workspace folders for repos. The views are told when the
   * repos or the searched folders changed, or always with `announce`, as
   * when the user asks or a setting changed what the rows say. A search
   * that finds what was there before, such as one set off by a new file in a
   * folder outside any repo, draws nothing again.
   */
  discover(announce = false): Promise<void> {
    this.announceDiscover ||= announce;
    if (this.discovering) this.discoverAgain = true;
    else this.discovering = this.discoverUntilSettled().finally(() => (this.discovering = undefined));
    return this.discovering;
  }

  private async discoverUntilSettled(): Promise<void> {
    do {
      this.discoverAgain = false;
      await this.doDiscover();
    } while (this.discoverAgain);
  }

  private async doDiscover(): Promise<void> {
    const roots = localFolders().map(f => f.uri.fsPath);
    const started = Date.now();
    // A folder that's gone has no other path.
    this.realFolders = await Promise.all(roots.map(async root => [await fs.realpath(root).catch(() => root), root] as const));
    // Folders scanned by hand stay scanned, as long as they're still in the workspace.
    const scans = [...this.userScans].filter(dir => roots.some(root => isInside(dir, root)));
    const [result, scanned] = await Promise.all([
      discoverRepos(roots, this.discoveryOptions()),
      discoverRepos(scans, this.discoveryOptions()),
    ]);
    result.repos.push(...scanned.repos);
    result.scannedDirs.push(...scanned.scannedDirs);

    const found = new Set(result.repos.map(r => r.root));
    let changed = false;
    for (const root of this.repos.keys()) {
      if (found.has(root)) continue;
      this.repos.delete(root);
      this.pacer.forget(root);
      this.ignoreMemos.delete(root);
      // Its files that changed wait for a check that isn't coming.
      clearTimeout(this.debounce.get(root));
      this.debounce.delete(root);
      this.changedPaths.delete(root);
      changed = true;
    }
    const added: RepoEntry[] = [];
    for (const repo of result.repos) {
      if (!this.repos.has(repo.root)) {
        const entry = this.newEntry(repo.root, repo.isSubmodule);
        this.repos.set(repo.root, entry);
        added.push(entry);
      }
    }
    const searched = new Set(result.scannedDirs);
    changed ||= added.length > 0 || searched.size !== this.scanned.size || result.scannedDirs.some(dir => !this.scanned.has(dir));
    this.scanned = searched;
    if (changed) this.reindex();
    this.note(`Found ${this.repos.size} repos in ${result.scannedDirs.length} folders (${Date.now() - started} ms)`);

    await this.readCheapStates(added);
    const announce = this.announceDiscover || !this.discovered;
    this.announceDiscover = false;
    if (changed || announce) this._onDidDiscover.fire();
    // Only repos still here: another search may have dropped some meanwhile.
    const checkAdded = () => {
      for (const entry of added) if (this.repos.get(entry.root) === entry) this.requestStatus(entry, Priority.Background);
    };
    // In a large workspace, repos drawn on screen are asked for during the pause, by the decorations.
    if (this.discovered || !this.isLarge()) checkAdded();
    else this.startupTimer = setTimeout(() => this.checkInTurn(added), STARTUP_PAUSE_MS);
    this.discovered = true;
  }

  /**
   * Asks for the first check of `entries` one at a time, from `next` on,
   * STARTUP_GAP_MS apart. Those asked for meanwhile, as by their row being
   * drawn, and those another search dropped take no turn.
   */
  private checkInTurn(entries: readonly RepoEntry[], next = 0): void {
    while (next < entries.length && (entries[next].requested || this.repos.get(entries[next].root) !== entries[next])) next++;
    if (next === entries.length) return;
    this.requestStatus(entries[next], Priority.Background);
    this.startupTimer = setTimeout(() => this.checkInTurn(entries, next + 1), this.options.startupGapMs ?? STARTUP_GAP_MS);
  }

  /** Searches one folder that was past the depth limit. */
  async scanFolder(dir: string): Promise<void> {
    this.userScans.add(dir);
    const result = await discoverRepos([dir], this.discoveryOptions());
    const added = result.repos.filter(r => !this.repos.has(r.root)).map(r => this.newEntry(r.root, r.isSubmodule));
    for (const entry of added) this.repos.set(entry.root, entry);
    result.scannedDirs.forEach(d => this.scanned.add(d));
    this.reindex();
    await this.readCheapStates(added);
    this._onDidDiscover.fire();
    for (const entry of added) this.requestStatus(entry, Priority.User);
  }

  private discoveryOptions() {
    return {
      maxDepth: config().get('scanDepth', 10),
      exclude: new Set(config().get<string[]>('exclude', [])),
    };
  }

  private newEntry(root: string, isSubmodule: boolean): RepoEntry {
    const entry: RepoEntry = {
      root,
      name: path.basename(root),
      isSubmodule,
      requested: false,
      announce: false,
      view: undefined!,
    };
    entry.view = this.describe(entry);
    return entry;
  }

  private reindex(): void {
    this.sortedRoots = [...this.repos.keys()].sort();
    for (const [gitDir, root] of this.linkedGitDirs) if (!this.repos.has(root)) this.linkedGitDirs.delete(gitDir);
    void vscode.commands.executeCommand(
      'setContext',
      'multiGitExplorer.repoPaths',
      Object.fromEntries([...this.repos.keys()].map(root => [root, true])),
    );
  }

  private async readCheapStates(entries: RepoEntry[]): Promise<void> {
    await runPool(entries, CHEAP_READ_CONCURRENCY, async entry => {
      entry.cheap = await readCheapState(entry.root);
      this.noteGitDir(entry);
      entry.view = this.describe(entry);
    });
  }

  /** Remembers where a linked worktree or a submodule keeps its git directory, so changes there reach it. */
  private noteGitDir(entry: RepoEntry): void {
    // git gives a worktree's as a real path; the watcher reports files under the folders as opened.
    if (entry.cheap?.gitDir) this.linkedGitDirs.set(underOpenedFolder(entry.cheap.gitDir, this.realFolders), entry.root);
  }

  // ---- Refreshing ---------------------------------------------------------

  /**
   * Asks for a status check unless one was already asked for. Cheap to call
   * often. A check still waiting moves up to `priority`; a check already
   * running isn't asked for again, as rows drawn while it runs would have it
   * run twice.
   */
  requestStatus(entry: RepoEntry, priority: number): void {
    if (entry.requested && !this.queue.isWaiting(entry.root)) return;
    entry.requested = true;
    this.queue.enqueue(entry.root, priority, () => this.check(entry));
  }

  /**
   * Re-reads a repo, even if nothing seems to have changed. With `announce`
   * the views are told when it's done even if it's as it was; without, as for
   * the checks the store starts by itself, only if something changed.
   */
  refresh(root: string, priority: number = Priority.User, announce = true): void {
    const entry = this.repos.get(root);
    if (!entry) return;
    entry.requested = true;
    entry.announce ||= announce;
    this.queue.enqueue(root, priority, () => this.check(entry));
  }

  /**
   * Checks the repos never checked yet, such as those off screen in a large
   * workspace, and waits for them; the others are left as they are. At most
   * maxConcurrency at once, outside the queue, so the user waits for nothing else.
   */
  async checkUnchecked(entries: readonly RepoEntry[]): Promise<void> {
    const unchecked = entries.filter(entry => !entry.status && entry.error === undefined);
    await runPool(unchecked, this.limit.limit, entry => this.check(entry));
  }

  /**
   * Re-reads every repo. When the user asked (`Priority.User`), each repo's
   * rows are drawn again; otherwise only those of repos that changed, and
   * repos whose last check timed out are left until they've rested.
   */
  refreshAll(priority: number = Priority.Background): void {
    const now = Date.now();
    const byUser = priority === Priority.User;
    // What git ignores may have changed where no watcher looks, such as the user's global excludes file.
    if (byUser) this.ignoreMemos.clear();
    const active = this.activeRepo();
    for (const root of this.repos.keys()) {
      if (!byUser && this.pacer.isResting(root, now)) continue;
      this.refresh(root, root === active?.root ? Priority.Active : priority, byUser);
    }
  }

  /**
   * Re-checks the repos whose `.git` changed since their last check, those
   * whose check failed, and the active editor's repo. Telling which changed
   * reads a few files per repo and starts no process, so it suits large
   * workspaces, where `refreshAll` would start a git process for every repo.
   * The working tree isn't looked at: the file watcher reports changes there.
   * Repos not checked yet are left to the check that's coming, and repos
   * whose last check timed out until they've rested.
   */
  async refreshChanged(): Promise<void> {
    const now = Date.now();
    const active = this.activeRepo();
    if (active && !this.pacer.isResting(active.root, now)) this.refresh(active.root, Priority.Active, false);
    await runPool(this.all(), CHEAP_READ_CONCURRENCY, async entry => {
      if (entry === active || (!entry.status && entry.error === undefined) || this.pacer.isResting(entry.root, now)) return;
      if (entry.error !== undefined || (await readFingerprint(entry.root)) !== entry.fingerprint) {
        this.refresh(entry.root, Priority.Background, false);
      }
    });
  }

  /** Whether the workspace has more than LARGE_WORKSPACE_REPOS repos, and so is checked more sparingly. */
  isLarge(): boolean {
    return this.repos.size > LARGE_WORKSPACE_REPOS;
  }

  /** The repo of the file in the active editor. */
  activeRepo(): RepoEntry | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri?.scheme === 'file' ? this.repoContaining(uri.fsPath) : undefined;
  }

  private async check(entry: RepoEntry): Promise<void> {
    const { root } = entry;
    // Taken before git runs, so a check asked for while it runs is announced by the one after.
    const announce = entry.announce;
    entry.announce = false;
    // Read before git runs, so a change made while it runs is seen next time.
    entry.fingerprint = await readFingerprint(root);
    const started = Date.now();
    let timedOut = false;
    try {
      const [cheap, status] = await Promise.all([
        readCheapState(root),
        readStatus(root, config().get('countUntracked', true), { gitPath: gitPath(), timeoutMs: this.options.statusTimeoutMs }),
      ]);
      entry.cheap = cheap;
      this.noteGitDir(entry);
      entry.status = status;
      entry.changes = new Map(status.files.map(file => [file.path, file]));
      entry.error = undefined;
      this.queue.setConcurrency(this.limit.succeeded());
    } catch (error) {
      // readStatus fails only with a GitError.
      entry.error = (error as GitError).message;
      timedOut = (error as GitError).timedOut;
      // It reads .git by hand and never fails. Without .git, the repo is gone;
      // the watcher may report only the files inside .git going away.
      entry.cheap = await readCheapState(root);
      if (!entry.cheap) this.scheduleDiscover();
      this.note(`${root}: ${entry.error} (${Date.now() - started} ms)`);
    }
    const ended = Date.now();
    // Not for a repo that went away while git ran, which would be remembered for good.
    const failures = this.repos.get(root) === entry ? this.pacer.finished(root, ended, ended - started, timedOut) : 0;
    // git that slow is short of disk or processor, and more of it at once only makes that worse.
    // A repo that times out every time counts once, or one huge repo would have all the others checked one at a time.
    if (failures === 1) this.queue.setConcurrency(this.limit.timedOut());
    entry.view = this.describe(entry);
    // Most checks find the repo as it was, and drawing its rows again, and those
    // of the folders above it, has VS Code list every open folder below them.
    const signature = viewSignature(entry.view, entry.error, entry.cheap?.lastFetch, entry.status?.branch.upstream, entry.status?.branch.oid, entry.status?.files ?? []);
    const changed = signature !== entry.signature;
    entry.signature = signature;
    if (!changed && !announce) return;
    this.markChanged(root);
    // The repo a submodule is in lists it as changed when it has new commits or changes,
    // which neither the watcher (it reports a file to its innermost repo) nor the parent's .git shows.
    const parent = entry.isSubmodule ? this.repoContaining(path.dirname(root)) : undefined;
    if (parent) this.refresh(parent.root, Priority.Background, false);
  }

  private describe(entry: RepoEntry): RepoView {
    return describeRepo({
      name: entry.name,
      isSubmodule: entry.isSubmodule,
      cheap: entry.cheap,
      status: entry.status,
      error: entry.error,
    });
  }

  private markChanged(root: string): void {
    this.pendingChanged.add(root);
    this.emitTimer ??= setTimeout(() => {
      this.emitTimer = undefined;
      const roots = [...this.pendingChanged];
      this.pendingChanged.clear();
      this._onDidChangeRepos.fire(roots);
    }, EMIT_BATCH_MS);
  }

  /**
   * Checks a repo whose files changed, once they've been quiet for a moment
   * or have kept changing for a while, and no sooner than the pacer allows
   * after the last check (see `ChangePacer`). `fsPath` is the file that
   * changed: when git ignores every file that changed, as with logs and a
   * build's output, there's nothing new to find and the check is skipped.
   * Without it, as for a change inside `.git`, the repo is always checked.
   */
  private scheduleRefresh(root: string, fsPath: string = MUST_CHECK): void {
    // Known already, as for the thousands of files a build writes to a folder git ignores: no timer, no git.
    if (fsPath !== MUST_CHECK && this.ignoreMemos.get(root)?.get(fsPath)) return;
    let paths = this.changedPaths.get(root);
    if (!paths) this.changedPaths.set(root, (paths = new Set()));
    paths.add(paths.size < MAX_CHANGED_PATHS ? fsPath : MUST_CHECK);
    this.armRefresh(root);
  }

  private armRefresh(root: string): void {
    clearTimeout(this.debounce.get(root));
    this.debounce.set(
      root,
      setTimeout(() => {
        this.debounce.delete(root);
        // A check that timed out since this was set: wait until the repo has rested.
        if (this.pacer.isResting(root, Date.now())) {
          this.armRefresh(root);
          return;
        }
        // Set whenever the timer is, by scheduleRefresh.
        const paths = this.changedPaths.get(root)!;
        this.changedPaths.delete(root);
        this.pacer.started(root);
        void this.onlyIgnored(root, paths).then(ignored => {
          if (!ignored) this.refresh(root, Priority.Active, false);
        });
        // Too many to tell whether the check was needed: learn what git ignores of them, so the next ones are.
        if (paths.size > MAX_CHANGED_PATHS) void this.askIgnored(root, paths).catch(() => undefined);
      }, this.pacer.delay(root, Date.now())),
    );
  }

  /**
   * Whether git ignores every one of a repo's changed files. Files not asked
   * about before are asked about with one `git check-ignore`, which reads no
   * working tree and is far cheaper than the status check it saves. Files
   * that were added to git although a pattern matches them aren't ignored.
   */
  private async onlyIgnored(root: string, paths: ReadonlySet<string>): Promise<boolean> {
    if (paths.has(MUST_CHECK)) return false;
    try {
      const known = await this.askIgnored(root, paths);
      return [...paths].every(p => known.get(p));
    } catch {
      return false;
    }
  }

  /**
   * Asks git which of a repo's changed files it ignores, unless one is known
   * not to be, and remembers the answers. The folders the files are in are
   * asked about too, in the same `git check-ignore`: one that's ignored
   * answers for every file made in it later.
   */
  private async askIgnored(root: string, paths: ReadonlySet<string>): Promise<IgnoreMemo> {
    let memo = this.ignoreMemos.get(root);
    if (!memo) this.ignoreMemos.set(root, (memo = new IgnoreMemo()));
    const known = memo;
    const files = [...paths].filter(p => p !== MUST_CHECK);
    if (files.some(p => known.get(p) === false)) return known;
    const unknown = known.unknown(files);
    if (unknown.length) {
      const asked = [...unknown, ...known.unknown(foldersAbove(root, unknown))];
      known.learn(asked, await this.ignoreChecks.run(() => checkIgnore(root, asked, { gitPath: gitPath() })));
    }
    return known;
  }

  // ---- Events ---------------------------------------------------------------

  /** For the watcher, which reports only files on disk, as only local folders are supported. */
  private onFileEvent(uri: vscode.Uri, kind: 'change' | 'create' | 'delete'): void {
    this.fileEvents++;
    const fsPath = uri.fsPath;
    const marker = `${path.sep}.git${path.sep}`;
    const gitIndex = fsPath.indexOf(marker);

    if (gitIndex >= 0) {
      // A linked worktree and a submodule keep theirs inside another repo's `.git`
      // (`.git/worktrees/name`, `.git/modules/name`): a commit there is theirs, not that repo's.
      let root = fsPath.slice(0, gitIndex);
      let gitDir = path.join(root, '.git');
      for (let dir = path.dirname(fsPath); dir.length > gitDir.length; dir = path.dirname(dir)) {
        const linked = this.linkedGitDirs.get(dir);
        if (!linked) continue;
        [root, gitDir] = [linked, dir];
        break;
      }
      const inside = firstPartBelow(fsPath, gitDir);
      if (this.repos.has(root) && RELEVANT_GIT_FILES.test(inside)) {
        // What git ignores may be different now: `info/exclude` says so, and a file added to the index no longer is.
        this.ignoreMemos.delete(root);
        this.scheduleRefresh(root);
        this._onDidChangeGit.fire(root);
        // Linked worktrees read the repo's `info/exclude` and `config` too, and have its branches and tags.
        const settings = inside === 'info' || inside === 'config';
        if (settings || inside === 'refs' || inside === 'packed-refs') {
          for (const [linkedDir, linkedRoot] of this.linkedGitDirs) {
            if (!isInside(linkedDir, gitDir)) continue;
            this._onDidChangeGit.fire(linkedRoot);
            if (!settings) continue;
            this.ignoreMemos.delete(linkedRoot);
            this.scheduleRefresh(linkedRoot);
          }
        }
      }
      return;
    }

    if (kind !== 'change') {
      const parent = path.dirname(fsPath);
      if (kind === 'delete') this._onDidRemove.fire(fsPath);
      this._onDidChangeFolder.fire(parent);
      // A new or removed .git folder means a repo appeared or went away.
      if (path.basename(fsPath) === '.git' && (this.scanned.has(parent) || this.repos.has(parent))) {
        this.scheduleDiscover();
        return;
      }
      // So may a folder that appears where repos are searched for, such as one
      // made by git clone, which may be reported as the folder alone, and a
      // searched folder that goes away. A workspace folder that's a repo is
      // searched all through, so a build's output appears there too: a new
      // file is no repo, and is told from a folder when the search is due.
      if (this.scanned.has(parent) && !this.repos.has(parent)) {
        if (kind === 'create') this.scheduleDiscover(fsPath);
        else if (this.scanned.has(fsPath)) this.scheduleDiscover();
      }
    }
    const repo = this.repoContaining(fsPath);
    if (!repo) return;
    if (path.basename(fsPath) === '.gitignore') this.ignoreMemos.delete(repo.root);
    this.scheduleRefresh(repo.root, fsPath);
  }

  /** Searches for repos once things have been quiet for a moment: always, or with `created` only if that's a folder. */
  private scheduleDiscover(created?: string): void {
    if (created === undefined || this.createdPaths.size >= MAX_CREATED_PATHS) this.mustDiscover = true;
    else this.createdPaths.add(created);
    clearTimeout(this.discoverTimer);
    this.discoverTimer = setTimeout(() => void this.discoverIfNeeded(), DISCOVER_DEBOUNCE_MS);
  }

  private async discoverIfNeeded(): Promise<void> {
    const created = [...this.createdPaths];
    this.createdPaths.clear();
    let needed = this.mustDiscover;
    this.mustDiscover = false;
    // Links aren't followed by the search, so they don't count; nor does what's gone again.
    for (let i = 0; i < created.length && !needed; i++) needed = (await fs.lstat(created[i]).catch(() => undefined))?.isDirectory() === true;
    if (needed) await this.discover();
  }

  /** Coming back to the window looks for changes made elsewhere, such as in a terminal. */
  private onWindowState(state: vscode.WindowState): void {
    if (!state.focused || !config().get('refreshOnFocus', true)) return;
    const now = Date.now();
    if (now - this.lastFocusRefresh < FOCUS_THROTTLE_MS) return;
    this.lastFocusRefresh = now;
    if (this.isLarge()) void this.refreshChanged();
    else this.refreshAll(Priority.Background);
  }

  /** `everyMs` is how long until the next tick. */
  private onBackgroundTick(everyMs: number): void {
    if (!this.isLarge()) return this.refreshAll(Priority.Background);
    void this.refreshChanged();
    this.sweep(everyMs);
  }

  /**
   * Checks the next repos in their turn, one at a time and spread evenly
   * over `everyMs`: as many as it takes for every repo to have its turn
   * every FULL_REFRESH_MS. Repos whose last check timed out are left until
   * they've rested.
   */
  private sweep(everyMs: number): void {
    clearTimeout(this.sweepTimer);
    const share = Math.min(1, everyMs / (this.options.fullRefreshMs ?? FULL_REFRESH_MS));
    let left = Math.ceil(this.sortedRoots.length * share);
    const gap = everyMs / left;
    const step = () => {
      // With no repos left there's no root, and nothing is checked.
      const root = this.sortedRoots[this.sweepAt++ % this.sortedRoots.length];
      if (!this.pacer.isResting(root, Date.now())) this.refresh(root, Priority.Background, false);
      if (--left > 0) this.sweepTimer = setTimeout(step, gap);
    };
    step();
  }

  private onConfigChange(e: vscode.ConfigurationChangeEvent): void {
    if (e.affectsConfiguration('multiGitExplorer.maxConcurrency')) {
      this.limit.setMax(maxConcurrency());
      this.queue.setConcurrency(this.limit.limit);
    }
    if (e.affectsConfiguration('multiGitExplorer.scanDepth') || e.affectsConfiguration('multiGitExplorer.exclude')) {
      void this.discover(true);
    }
    if (e.affectsConfiguration('multiGitExplorer.countUntracked')) this.refreshAll();
    if (e.affectsConfiguration('multiGitExplorer.backgroundRefreshMinutes')) this.startBackgroundRefresh();
  }

  /** Writes a line to the log with the time, which the Output panel doesn't show. */
  private note(message: string): void {
    this.log.appendLine(`${logTime(new Date())} ${message}`);
  }

  /** Says in the log what ran in the background since the last time, to tell afterwards what a slow machine was busy with. */
  private logHealth(): void {
    const now = Date.now();
    const last = this.lastHealth;
    const memory = process.memoryUsage();
    this.note(
      healthLine({
        elapsedMs: now - last.at,
        lateMs: Math.max(0, now - last.at - this.healthEvery),
        repos: this.repos.size,
        gitStarted: gitStats.started - last.gitStarted,
        gitTimedOut: gitStats.timedOut - last.gitTimedOut,
        gitSlowestMs: gitStats.slowestMs,
        gitRunning: gitStats.running,
        queued: this.queue.size,
        waiting: this.debounce.size,
        fileEvents: this.fileEvents - last.fileEvents,
        heapBytes: memory.heapUsed,
        rssBytes: memory.rss,
      }),
    );
    gitStats.slowestMs = 0;
    this.lastHealth = { at: now, gitStarted: gitStats.started, gitTimedOut: gitStats.timedOut, fileEvents: this.fileEvents };
  }

  private startBackgroundRefresh(): void {
    clearInterval(this.backgroundTimer);
    clearTimeout(this.sweepTimer);
    const minutes = clampSetting(config().get('backgroundRefreshMinutes'), 0, MAX_BACKGROUND_MINUTES, 5);
    if (minutes > 0) {
      const everyMs = minutes * 60_000;
      this.backgroundTimer = setInterval(() => this.onBackgroundTick(everyMs), everyMs);
    }
  }
}
