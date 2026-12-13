import * as vscode from "vscode";
import { gitBlobSha } from "./blobSha";
import { getCommitSha, getRawFile, getTree, RepoRef, TreeEntry, ConfigError, RateLimitError, HttpError } from "./github";
import { getState, saveState, SyncState, AckEntry, readAck } from "./state";
import { computePatterns, computeWorktreePatterns, upsertBlock, stripBlock, MARKER_BEGIN } from "./gitignore";
import { readRegistry, setWorkspaceFiles } from "./registry";
import { log } from "./output";
import { cacheRemoteContent, clearRemoteContent, remoteDocUri } from "./remoteContent";

// GitHub throttles *concurrent* requests per user with a secondary (abuse) rate
// limit — hundreds of files at high concurrency reliably trip it (HTTP 403). Keep
// this modest; requestWithRetry also backs off and retries 403/429 with Retry-After.
const DOWNLOAD_CONCURRENCY = 8; // GitHub fetch + local write
const DISK_CONCURRENCY = 50;    // local read/delete only

/** Thrown when some files failed to download during a sync (others may have succeeded). */
export class PartialSyncError extends Error {
  /** Total number of files that failed. */
  count: number;
  /** How many failures were transient 5xx gateway errors (likely to succeed on the next sync). */
  transientCount: number;
  /** How many files were deferred because the repository changed during the sync (see DeferredFileError). */
  deferredCount: number;
  constructor(count: number, transientCount: number, deferredCount: number, message: string) {
    super(message);
    this.name = "PartialSyncError";
    this.count = count;
    this.transientCount = transientCount;
    this.deferredCount = deferredCount;
  }

  /** One error covering both, for a sync whose separate download phases each partly failed. */
  static merge(a: PartialSyncError, b: PartialSyncError): PartialSyncError {
    const detail = (e: PartialSyncError) => e.message.replace(/^\d+ file\(s\) failed to sync: /, "");
    const count = a.count + b.count;
    return new PartialSyncError(
      count,
      a.transientCount + b.transientCount,
      a.deferredCount + b.deferredCount,
      `${count} file(s) failed to sync: ${detail(a)}; ${detail(b)}`
    );
  }
}

/** Runs `fn` over `items` with at most `limit` concurrent executions. Throws if any item fails. */
async function parallelLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  // A shared cursor rather than queue.shift(), which is O(n) per item on a large array.
  let next = 0;
  const errors: unknown[] = [];
  // A rate limit (or auth failure) won't clear within this run — stop pulling new
  // items once one occurs rather than churning through every remaining file. Workers
  // already mid-request finish; no new requests are started.
  let aborted = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !aborted) {
      const item = items[next++];
      try {
        await fn(item);
      } catch (err) {
        errors.push(err);
        if (err instanceof RateLimitError || err instanceof ConfigError) {
          aborted = true;
        }
      }
    }
  });
  await Promise.all(workers);
  if (errors.length > 0) {
    // Surface typed errors (ConfigError, RateLimitError) directly so handleSyncError shows actionable UI.
    const typed = errors.find((e) => e instanceof ConfigError || e instanceof RateLimitError);
    if (typed) throw typed;
    const messages = errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ");
    const transientCount = errors.filter((e) => e instanceof HttpError && e.status >= 500).length;
    const deferredCount = errors.filter((e) => e instanceof DeferredFileError).length;
    throw new PartialSyncError(errors.length, transientCount, deferredCount, `${errors.length} file(s) failed to sync: ${messages}`);
  }
}

/** Stable fingerprint of the settings that decide which files are managed. */
function managedSetKey(targetFolders: string[], pathMappings: Record<string, string>): string {
  const folders = [...targetFolders].sort().join("\u0000");
  const mappings = Object.entries(pathMappings)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([from, to]) => `${from}\u0001${to}`)
    .join("\u0000");
  return `${folders}\u0002${mappings}`;
}

interface SyncOptions {
  repoRef: RepoRef;
  targetFolders: string[];
  /** Maps repo-relative source paths to workspace-relative destination paths. */
  pathMappings: Record<string, string>;
  /** Called after each file is downloaded, so callers can show sync progress. */
  onProgress?: (done: number, total: number) => void;
}

interface SyncResult {
  added: number;
  updated: number;
  skipped: number;
  upToDate: number;
  deleted: number;
  /** Locally-edited files that were removed from the repo but kept on disk. */
  keptDeleted: number;
  /** True if nothing on disk changed (used to keep auto-sync quiet). */
  noChanges: boolean;
  /** True when the tree was fetched but no files matched the configured paths — likely a wrong branch or targetFolders. */
  noFilesFound: boolean;
  /** Workspace-relative paths of managed files whose local content diverges from the remote — these are removed from .git/info/exclude so git can see them. */
  locallyModifiedPaths: string[];
}

/**
 * Translates a repo-relative path to a workspace-relative path using pre-sorted
 * mapping entries (longest key first so more specific paths always win).
 */
function toLocalPath(repoPath: string, sortedMappings: [string, string][]): string {
  for (const [from, to] of sortedMappings) {
    if (repoPath === from) {
      return to || repoPath;
    }
    if (repoPath.startsWith(from + "/")) {
      const remainder = repoPath.slice(from.length + 1);
      return to ? to + "/" + remainder : remainder;
    }
  }
  return repoPath;
}

/**
 * Translates a repo-path-keyed file map into the workspace-relative paths on disk. The
 * registry stores local paths but `state.files` is keyed by repo path, so callers falling
 * back to `state.files` for cleanup must localize first or they delete nothing.
 */
export function localizeStateFiles(
  files: Record<string, string>,
  pathMappings: Record<string, string>
): Record<string, string> {
  const sorted: [string, string][] = Object.entries(pathMappings).sort((a, b) => b[0].length - a[0].length);
  const out: Record<string, string> = {};
  for (const [repoPath, sha] of Object.entries(files)) {
    out[toLocalPath(repoPath, sorted)] = sha;
  }
  return out;
}

/**
 * The single "is this a safe workspace-relative path" invariant, shared by validateRepoPath
 * and validateLocalPath so both enforce identical rules. Returns a reason if unsafe.
 *
 * Safe means: relative, `/` separators, no control characters, no traversal or degenerate
 * segment, and never names the git directory.
 */
function unsafePathReason(p: string): string | undefined {
  // Whole-string checks first, so `!p` short-circuits before any `.split` (a null/undefined
  // `p` returns a reason rather than throwing a TypeError).
  if (
    !p ||
    p.startsWith("/") ||
    // Reject backslashes and drive-letter prefixes so "..\\..\\x" or "C:\\x" can't escape the
    // workspace root on Windows (where "\" is a separator and "C:" a root, neither caught by
    // the "/"-split segment check).
    p.includes("\\") ||
    /^[a-zA-Z]:/.test(p) ||
    // Control chars (esp. newline) matter because a path is emitted verbatim into
    // .git/info/exclude and .worktreeinclude — a value like "docs\n!*.env" would otherwise
    // inject extra ignore rules that hide files from git status.
    /[\x00-\x1f]/.test(p)
  ) {
    return "traversal or degenerate segment";
  }
  const segments = p.split("/");
  // Traversal check. Windows strips trailing spaces, so ".. " resolves to ".." on disk —
  // strip them before comparing. Do NOT strip trailing dots: they lengthen a name rather
  // than making it a parent ref, so stripping would reject legal all-dot filenames.
  if (segments.some((seg) => { const t = seg.replace(/ +$/, ""); return t === "" || t === "." || t === ".."; })) {
    return "traversal or degenerate segment";
  }
  // Never touch the git directory, at any depth: targetFolders/pathMappings are
  // workspace-settable, so a malicious `.vscode/settings.json` could otherwise map a synced
  // file onto `.git/hooks/pre-commit` and get code execution on the next commit. Strips
  // trailing dots and spaces (Windows normalization); case-insensitive per Git on mac/Windows.
  if (segments.some((seg) => seg.replace(/[ .]+$/, "").toLowerCase() === ".git")) {
    return "targets the git directory";
  }
  return undefined;
}

/**
 * Rejects local paths that could escape the workspace root after pathMappings
 * translation, or that would clobber git internals. Protects against a malicious
 * workspace `.vscode/settings.json` mapping a repo path to `../../etc/passwd` or
 * `.git/hooks/pre-commit`.
 */
function validateLocalPath(p: string): void {
  const reason = unsafePathReason(p);
  if (reason) {
    throw new Error(`Path mapping produces unsafe local path (${reason}): "${p}"`);
  }
}

/** Returns true when the repo path is claimed by a pathMappings key (vs. a targetFolder). */
function isMatchedByMapping(repoPath: string, sortedMappings: [string, string][]): boolean {
  return sortedMappings.some(([from]) => repoPath === from || repoPath.startsWith(from + "/"));
}

function isSyncable(path: string, targetFolders: string[], mappings: Record<string, string>): boolean {
  if (targetFolders.some((f) => path === f || path.startsWith(f + "/"))) {
    return true;
  }
  return Object.keys(mappings).some((f) => path === f || path.startsWith(f + "/"));
}

/**
 * Rejects repo paths that could escape the workspace root or clobber git internals.
 * Paths from the GitHub tree API should never trip these (Git itself forbids `.git`
 * components and control chars), so treating them as errors is the right policy.
 */
function validateRepoPath(p: string): void {
  const reason = unsafePathReason(p);
  if (reason) {
    throw new Error(`Unsafe path rejected from repository (${reason}): "${p}"`);
  }
}

/**
 * A file whose current version couldn't be confirmed this sync — the repository changed during
 * it, or the commit it's on couldn't be resolved. Only that file fails; the next sync retries it.
 */
export class DeferredFileError extends Error {
  /** The file's bytes at the branch's current commit, if fetched — good enough to display, not to record. */
  latest?: Buffer;
  constructor(message: string, latest?: Buffer) {
    super(message);
    this.name = "DeferredFileError";
    this.latest = latest;
  }
}

/**
 * The branch's commit SHA, resolved at most once per folder sync — a lasting failure included,
 * so it isn't hit again by every remaining file. One extra API request when any download needs
 * it; with a token every download is already an API request (the contents API), without one
 * downloads come from raw.githubusercontent.com and this is the only API cost. Keyed on the RepoRef object syncFolder copies
 * for its own use. Per folder, not per run: it must be resolved after that folder's tree was
 * fetched, or a push between two folders' syncs would pin the refetch to a commit older than the
 * tree — and an old cached file would then match it and be accepted (see downloadVerified).
 */
const commitShaByFolder = new WeakMap<RepoRef, Promise<string>>();

function commitShaFor(repoRef: RepoRef): Promise<string> {
  let sha = commitShaByFolder.get(repoRef);
  if (!sha) {
    sha = getCommitSha(repoRef);
    const pending = sha;
    // Observed by each caller. A transient failure (network, 5xx) is dropped so the next file
    // retries rather than every file inheriting one blip; anything else — a rate limit, a ref
    // GitHub rejects — would fail the same way again, so it stays cached for this folder sync.
    pending.catch((err) => {
      const transient = !(err instanceof RateLimitError || err instanceof ConfigError || (err instanceof HttpError && err.status < 500));
      if (transient && commitShaByFolder.get(repoRef) === pending) {
        commitShaByFolder.delete(repoRef);
      }
    });
    commitShaByFolder.set(repoRef, sha);
  }
  return sha;
}

const SYMLINK_MODE = "120000";

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(b);

/**
 * Downloads a repo file, guaranteeing its content has the blob SHA the tree reported.
 *
 * The path is fetched at the branch, so it can return a different version than the tree saw:
 * raw.githubusercontent.com caches by branch for up to 5 minutes (a stale version, or a cached
 * 404 for a newly added file), and a push can land between the tree request and the download.
 * Writing those bytes while recording the tree's SHA would make the next sync read the file as
 * locally edited and raise a false conflict prompt. So a mismatch or 404 is refetched at the
 * branch's commit SHA, a path no cache can hold an older version of.
 *
 * A refetch identical to the first download is accepted even though it doesn't match: that's how
 * GitHub serves the file, so it's stable, not stale. The caller records the SHA of what was
 * written rather than the tree's, so the file reads as unedited later and a tree change
 * re-downloads it like any other. Symlinks skip all of this and keep their tree SHA, as before.
 */
async function downloadVerified(repoRef: RepoRef, entry: TreeEntry): Promise<Downloaded> {
  const { path: repoPath, sha: expectedSha } = entry;
  let first: Buffer | undefined;
  let firstSha: string | undefined;
  try {
    first = await getRawFile(repoRef, repoPath);
    // A symlink's tree SHA hashes the link text, while GitHub serves the target's content (the
    // contents API follows links) — they never match, so there's nothing to verify. Written and
    // recorded under its tree SHA, as before this check existed.
    if (entry.mode === SYMLINK_MODE) {
      return { bytes: first, sha: expectedSha, confirmed: true };
    }
    firstSha = gitBlobSha(first);
    if (firstSha === expectedSha) {
      return { bytes: first, sha: firstSha, confirmed: true };
    }
  } catch (err) {
    if (!(err instanceof HttpError && err.status === 404)) {
      throw err;
    }
  }
  const firstWasNotFound = first === undefined;
  const retryLater = (why: string, latest?: Buffer) =>
    new DeferredFileError(`${repoPath}: ${why} — it will sync next time.`, latest);
  let commitSha: string;
  try {
    commitSha = await commitShaFor(repoRef);
  } catch (err) {
    // Problems the user must act on (a moved repository, SSO authorization) surface as usual.
    if (err instanceof ConfigError || (err instanceof RateLimitError && err.isSso)) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    if (first) {
      // Can't confirm it, but there is a download: write it, as before this check existed. Its
      // own SHA is recorded, so it never reads as a local edit, and `confirmed: false` makes the
      // caller skip the ETag so the next sync checks it again.
      log(`${repoPath}: couldn't confirm the download is the current version (${reason}) — syncing it as downloaded.`);
      return { bytes: first, sha: firstSha!, confirmed: false };
    }
    // Nothing usable was downloaded. A lookup GitHub rejects outright would fail the same way on
    // every sync, so it surfaces; a transient one or a rate limit waits for the next sync.
    if (err instanceof HttpError && err.status < 500) {
      throw err;
    }
    throw retryLater(`couldn't confirm its current version (${reason})`);
  }
  let pinned: Buffer;
  try {
    pinned = await getRawFile({ ...repoRef, ref: commitSha }, repoPath);
  } catch (err) {
    // With a token the refetch is an API request too: a rate limit defers this file like one on
    // the commit lookup, rather than aborting the run.
    if (err instanceof RateLimitError && !err.isSso) {
      throw retryLater(`couldn't confirm its current version (${err.message})`);
    }
    // Found at the branch but not at the newer commit: a push deleted it mid-sync, so defer.
    if (err instanceof HttpError && err.status === 404 && !firstWasNotFound) {
      throw retryLater("it changed in the repository during the sync");
    }
    // Not found at the branch either: a real failure (a broken symlink, say), not a deferral.
    throw err;
  }
  const pinnedSha = gitBlobSha(pinned);
  if (pinnedSha === expectedSha) {
    log(`${repoPath}: the first download was a cached older version — fetched the current one.`);
    return { bytes: pinned, sha: pinnedSha, confirmed: true };
  }
  if (first && sameBytes(first, pinned)) {
    log(`${repoPath}: GitHub serves content that differs from the tree's version (or a newer push) — synced what it serves.`);
    return { bytes: pinned, sha: pinnedSha, confirmed: true };
  }
  throw retryLater("it changed in the repository during the sync", pinned);
}

/** A download, with the SHA to record for it in state. */
interface Downloaded {
  bytes: Buffer;
  /** The written content's blob SHA — or a symlink's tree SHA, which it has always recorded. */
  sha: string;
  /** False when the content couldn't be checked against the tree; the caller must skip the ETag. */
  confirmed: boolean;
}

/**
 * Downloads a repo file and writes it to a workspace-relative path, creating parent dirs.
 * Returns the SHA to record and whether the content was confirmed — callers record that SHA,
 * not the tree's, since downloadVerified can accept bytes that differ from it.
 */
async function writeRepoFile(
  repoRef: RepoRef,
  root: vscode.Uri,
  entry: TreeEntry,
  localPath: string
): Promise<Omit<Downloaded, "bytes">> {
  const { bytes, sha, confirmed } = await downloadVerified(repoRef, entry);
  const fileUri = vscode.Uri.joinPath(root, localPath);
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(fileUri, ".."));
  await vscode.workspace.fs.writeFile(fileUri, bytes);
  return { sha, confirmed };
}

/** Outcome of reading a file, keeping "not there" distinct from "there but unreadable". */
type FileProbe =
  | { kind: "missing" }
  | { kind: "read"; content: Uint8Array }
  | { kind: "unreadable"; reason: string };

async function probeFile(uri: vscode.Uri): Promise<FileProbe> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);
    return { kind: "read", content: bytes };
  } catch (err) {
    if (err instanceof vscode.FileSystemError && err.code === "FileNotFound") {
      return { kind: "missing" };
    }
    return { kind: "unreadable", reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Collapses missing and unreadable to undefined. Only for callers that *skip* the work on
 * undefined — recording an ack, deleting an orphan — where both mean "do nothing".
 *
 * Where content drives an overwrite, delete, or untrack, use probeFile or readMergeBase and
 * handle "unreadable" explicitly, or a permission error reads as a deleted file.
 */
async function readIfExists(uri: vscode.Uri): Promise<Uint8Array | undefined> {
  const probe = await probeFile(uri);
  return probe.kind === "read" ? probe.content : undefined;
}

/** A probe reduced to its git blob SHA — see probeAll. */
type HashedProbe =
  | { kind: "missing" }
  /** `cached`: the SHA came from the hash cache rather than a read — see probeHashed. */
  | { kind: "read"; sha: string; cached?: boolean }
  | { kind: "unreadable"; reason: string };

/**
 * A file's stat and blob SHA from when it was last hashed this session. Lets a sync skip
 * reading files that haven't changed — the common case, since most syncs find nothing to do.
 */
interface HashCacheEntry {
  size: number;
  mtime: number;
  /** Changes when a tool replaces the file rather than rewriting it (rsync, tar, editors' safe-save). */
  ctime: number;
  sha: string;
  /** Local clock time just before the content was read. */
  hashedAt: number;
}

/**
 * Keyed by fsPath, the one spelling the watcher's event URIs and Uri.joinPath agree on. The
 * watcher evicts an entry on every change to its file (see forgetHash), so the cache only ever
 * vouches for files untouched since they were hashed — which is what makes a stat match safe to
 * trust despite same-size, same-mtime rewrites and clock skew. In memory only: a new session
 * reads everything once, so edits made while VS Code was closed are always seen.
 */
const hashCache = new Map<string, HashCacheEntry>();

/**
 * On case-insensitive filesystems the watcher reports the on-disk spelling, which can differ from
 * the repo's (`claude.md` vs `CLAUDE.md`) — fold case there so its evictions always hit. On a
 * case-sensitive macOS volume this only over-evicts, which costs a read, never correctness.
 */
const hashKey =
  process.platform === "darwin" || process.platform === "win32"
    ? (uri: vscode.Uri) => uri.fsPath.toLowerCase()
    : (uri: vscode.Uri) => uri.fsPath;

/**
 * A file written within this long of being hashed may be rewritten without its mtime visibly
 * changing (coarse timestamps: FAT and some network filesystems round to 2s), so its cached
 * SHA isn't trusted until a later hash. The same "racy" rule git applies to its index.
 */
const RACY_MTIME_MS = 2000;

/**
 * probeFile reduced to a SHA, reusing the cached SHA when the file's size and mtime are unchanged.
 * The stat is taken before the read, so a write landing between the two leaves the cache keyed
 * to the older mtime and the next probe reads again.
 *
 * A cached SHA can still be stale — a same-size edit that keeps the old mtime (`cp -p`, a restore,
 * clock skew on a network mount defeating the racy rule). That's tolerable where the SHA only
 * decides "nothing to do" or "ask the user", but never where it would authorize overwriting the
 * file unprompted: callers re-probe with `fresh` before that.
 */
async function probeHashed(uri: vscode.Uri, fresh = false): Promise<HashedProbe> {
  const key = hashKey(uri);
  let stat: vscode.FileStat | undefined;
  try {
    const s = await vscode.workspace.fs.stat(uri);
    // mtime 0 means the provider doesn't report one, so it can't vouch for unchanged content.
    stat = s.type & vscode.FileType.File && s.mtime > 0 ? s : undefined;
  } catch {
    // Leave missing vs unreadable to probeFile, which tells them apart.
  }
  const cached = hashCache.get(key);
  if (
    !fresh &&
    stat &&
    cached &&
    cached.size === stat.size &&
    cached.mtime === stat.mtime &&
    cached.ctime === stat.ctime &&
    stat.mtime < cached.hashedAt - RACY_MTIME_MS
  ) {
    return { kind: "read", sha: cached.sha, cached: true };
  }
  const hashedAt = Date.now();
  const probe = await probeFile(uri);
  if (probe.kind !== "read") {
    hashCache.delete(key);
    return probe;
  }
  const sha = gitBlobSha(probe.content);
  if (stat) {
    hashCache.set(key, { size: stat.size, mtime: stat.mtime, ctime: stat.ctime, sha, hashedAt });
  } else {
    hashCache.delete(key);
  }
  return { kind: "read", sha };
}

/** Drops a file's cached hash. The watcher calls this for every change it sees. */
export function forgetHash(uri: vscode.Uri): void {
  hashCache.delete(hashKey(uri));
}

/**
 * Probes every item's localPath concurrently, returning results zipped back in input
 * order — callers depend on that order for conflict-prompt sequence and log output.
 *
 * Only the SHA is kept: holding each file's bytes would make peak memory the size of the
 * whole synced tree, retained across the conflict prompts that follow.
 */
async function probeAll<T extends { localPath: string }>(
  root: vscode.Uri,
  items: readonly T[]
): Promise<Array<[T, HashedProbe]>> {
  const probes = new Array<HashedProbe>(items.length);
  await parallelLimit(
    items.map((item, i) => ({ item, i })),
    DISK_CONCURRENCY,
    async ({ item, i }) => {
      probes[i] = await probeHashed(vscode.Uri.joinPath(root, item.localPath));
    }
  );
  return items.map((item, i) => [item, probes[i]]);
}

type Classification = "new" | "safe-update" | "conflict" | "acknowledged" | "up-to-date";

interface PlannedFile {
  entry: TreeEntry;
  /** Workspace-relative destination path (may differ from entry.path when pathMappings is set). */
  localPath: string;
  classification: Classification;
  /** True when the entry was matched by a pathMapping key rather than a targetFolder. */
  fromMapping?: boolean;
}

/**
 * Syncs all syncable files from the repo into a single workspace folder.
 * Returns a summary; writes only what changed.
 */
export async function syncFolder(
  context: vscode.ExtensionContext,
  workspaceFolder: vscode.WorkspaceFolder,
  options: SyncOptions
): Promise<SyncResult> {
  const { targetFolders, pathMappings } = options;
  // A copy, so the commit SHA downloadVerified resolves is scoped to this folder's tree fetch.
  const repoRef: RepoRef = { ...options.repoRef };
  // Sort once so every toLocalPath call in this sync run shares the same order.
  const sortedMappings: [string, string][] = Object.entries(pathMappings).sort((a, b) => b[0].length - a[0].length);
  const state = getState(context, workspaceFolder);

  // A changed managed set invalidates the cached ETag: the 304 path only revisits files already
  // in state, so it can neither fetch newly-included paths nor clean up newly-excluded ones.
  // The in-session settings listener also clears the ETag, but it cannot see an edit made while
  // VS Code was closed — this check covers that.
  const currentManagedSetKey = managedSetKey(targetFolders, pathMappings);
  // State from before symlinks were recorded can't tell the 304 path which files are symlinks:
  // treat it like a changed managed set, so one full sync records them.
  const pathsChanged = state.managedSetKey !== currentManagedSetKey;
  const managedSetChanged = pathsChanged || state.symlinks === undefined;
  if (managedSetChanged && state.treeEtag) {
    log(
      pathsChanged
        ? `${workspaceFolder.name}: synced paths changed since the last sync — doing a full refresh.`
        : `${workspaceFolder.name}: refreshing once to record synced symlinks.`
    );
  }

  const tree = await getTree(repoRef, managedSetChanged ? undefined : state.treeEtag);

  // Rebuilds a tree entry from state for the 304 path, which has no tree to read modes from.
  const symlinks304 = new Set(state.symlinks ?? []);
  const entry304 = (path: string, sha: string): TreeEntry => ({
    path,
    sha,
    type: "blob",
    ...(symlinks304.has(path) ? { mode: SYMLINK_MODE } : {}),
  });

  // Cheap short-circuit: a 304 means the repo tree is byte-identical to the last
  // sync (and the request didn't count against the GitHub rate limit). The repo
  // is unchanged — but a file may have been deleted locally (restore it) or
  // edited locally without the repo changing (prompt the user).
  if (tree.notModified) {
    const missing: { repoPath: string; localPath: string; sha: string }[] = [];
    const locallyModified: PlannedFile[] = [];
    const acknowledgedLocalPaths = new Set<string>();
    let syncableCount = 0;
    // Process mapping-matched state entries first so seenLocalPaths304 keeps the
    // mapping-priority winner for each local path, mirroring the plannedMap dedup logic
    // in the full-tree path. Prevents the 304 path from using a loser's SHA during the
    // transient window between a mapping change and the next full-tree sync.
    const sortedStateEntries = (Object.entries(state.files) as [string, string][]).sort(
      ([a], [b]) => {
        const aMap = isMatchedByMapping(a, sortedMappings);
        const bMap = isMatchedByMapping(b, sortedMappings);
        return aMap === bMap ? 0 : aMap ? -1 : 1;
      }
    );
    // Pass 1 (no I/O): pick the winning state entry per local path. Order-sensitive —
    // state.files can transiently map two repo paths to one local path, and the
    // mapping-priority sort above decides which wins. Deduping here also keeps us from
    // issuing concurrent writes to the same file.
    const seenLocalPaths304 = new Set<string>();
    const candidates304: { repoPath: string; localPath: string; lastSyncedSha: string }[] = [];
    for (const [repoPath, lastSyncedSha] of sortedStateEntries) {
      if (!isSyncable(repoPath, targetFolders, pathMappings)) {
        continue;
      }
      syncableCount++;
      const localPath = toLocalPath(repoPath, sortedMappings);
      validateLocalPath(localPath);
      if (seenLocalPaths304.has(localPath)) {
        continue;
      }
      seenLocalPaths304.add(localPath);
      candidates304.push({ repoPath, localPath, lastSyncedSha });
    }

    // Pass 2 (parallel I/O): compare against disk.
    for (const [{ repoPath, localPath, lastSyncedSha }, probe] of await probeAll(
      workspaceFolder.uri,
      candidates304
    )) {
      if (probe.kind === "unreadable") {
        // Restoring or overwriting would clobber content we couldn't inspect.
        log(`Warning: skipping ${localPath} — could not read it to compare (${probe.reason}).`);
        continue;
      }
      if (probe.kind === "missing") {
        missing.push({ repoPath, localPath, sha: lastSyncedSha });
        continue;
      }
      const localSha = probe.sha;
      if (localSha !== lastSyncedSha) {
        if (readAck(state.acknowledged, repoPath)?.localSha !== localSha) {
          // entry.sha == lastSyncedSha because the repo hasn't changed (304).
          locallyModified.push({ entry: entry304(repoPath, lastSyncedSha), localPath, classification: "conflict" });
        } else {
          acknowledgedLocalPaths.add(localPath);
        }
      }
    }

    // Repo path -> SHA of what was actually written, where that isn't the SHA in state (see
    // writeRepoFile). Must reach state even if a later download fails, or the next sync would
    // compare the file against the wrong SHA and prompt about edits the user never made.
    const shaFixes: Record<string, string> = {};
    // A failed download is held until state and the exclude are saved, then rethrown — throwing
    // straight away would drop the user's decisions from the conflict prompts below.
    let syncError304: unknown;
    // Set when a file was written without confirming it's the current version: don't reuse the ETag.
    let unconfirmed304 = false;
    // Errors the user must act on, which every later download would hit too.
    const blocking = (err: unknown): boolean => err instanceof ConfigError || err instanceof RateLimitError;
    // Keeps the error that matters most: a blocking one wins; two partial failures add up.
    const holdError304 = (err: unknown): void => {
      if (syncError304 instanceof PartialSyncError && err instanceof PartialSyncError) {
        syncError304 = PartialSyncError.merge(syncError304, err);
      } else if (syncError304 === undefined || (blocking(err) && !blocking(syncError304))) {
        syncError304 = err;
      }
    };
    const registryFiles304 = (): Record<string, string> => {
      const localFiles: Record<string, string> = {};
      const seenLp = new Set<string>();
      for (const [repoPath, sha] of sortedStateEntries) {
        const lp = toLocalPath(repoPath, sortedMappings);
        validateLocalPath(lp);
        if (!seenLp.has(lp)) {
          seenLp.add(lp);
          localFiles[lp] = shaFixes[repoPath] ?? sha;
        }
      }
      return localFiles;
    };

    // Restore missing files.
    let addedCount = 0;
    const restoredLocalPaths: string[] = [];
    const overwrittenLocalPaths: string[] = [];
    if (missing.length > 0) {
      try {
        await parallelLimit(missing, DOWNLOAD_CONCURRENCY, async ({ repoPath, localPath, sha }) => {
          const written = await writeRepoFile(repoRef, workspaceFolder.uri, entry304(repoPath, sha), localPath);
          if (written.sha !== sha) {
            shaFixes[repoPath] = written.sha;
          }
          unconfirmed304 ||= !written.confirmed;
          restoredLocalPaths.push(localPath);
          options.onProgress?.(++addedCount, missing.length);
        });
      } catch (err) {
        holdError304(err);
      }
      // Keep registry + gitignore in sync after restore.
      try {
        const localFiles = registryFiles304();
        const managedPaths = Object.keys(localFiles);
        // Locally-modified files are already visible to git — keep them out of the exclude.
        const modifiedLocalPaths304 = new Set([...locallyModified.map((p) => p.localPath), ...acknowledgedLocalPaths]);
        const excludePaths304 = managedPaths.filter((lp) => !modifiedLocalPaths304.has(lp));
        setWorkspaceFiles(workspaceFolder.uri.fsPath, localFiles);
        await applyGitExclude(workspaceFolder, excludePaths304, managedPaths.length > 0);
        await applyWorktreeInclude(workspaceFolder, managedPaths, targetFolders, pathMappings);
      } catch (err) {
        log(`Warning: failed to update registry/gitignore after restore: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const newAcknowledged: Record<string, AckEntry> = {};
    for (const k of Object.keys(state.acknowledged ?? {})) {
      const ack = readAck(state.acknowledged, k);
      if (ack) newAcknowledged[k] = ack;
    }
    let wasDismissed = false;
    let updatedCount = 0;
    let toOverwrite: typeof locallyModified = [];
    let toKeep: typeof locallyModified = [];

    // A configuration or rate-limit error will fail every download the same way, so don't ask
    // the user to resolve conflicts whose overwrites can't happen; it's rethrown below.
    const restoreBlocked = blocking(syncError304);
    if (locallyModified.length > 0 && !restoreBlocked) {
      const resolution = await resolveConflicts(locallyModified, repoRef, workspaceFolder);
      wasDismissed = resolution.wasDismissed;

      toOverwrite = locallyModified.filter((p) => resolution.shouldOverwrite(p.localPath));
      toKeep = locallyModified.filter((p) => !resolution.shouldOverwrite(p.localPath));

      // Always write files the user approved, even if they escaped on a later file.
      try {
        await parallelLimit(toOverwrite, DOWNLOAD_CONCURRENCY, async (p) => {
          const written = await writeRepoFile(repoRef, workspaceFolder.uri, p.entry, p.localPath);
          if (written.sha !== p.entry.sha) {
            shaFixes[p.entry.path] = written.sha;
          }
          unconfirmed304 ||= !written.confirmed;
          delete newAcknowledged[p.entry.path];
          overwrittenLocalPaths.push(p.localPath);
          options.onProgress?.(++updatedCount, toOverwrite.length);
        });
      } catch (err) {
        holdError304(err);
      }

      // Only acknowledge "kept" files when the review was completed — if dismissed
      // mid-review we can't tell "Keep mine" from "Escaped", so let treeEtag=undefined
      // cause a re-prompt next sync for the unresolved files.
      if (!wasDismissed) {
        for (const p of toKeep) {
          const fileUri = vscode.Uri.joinPath(workspaceFolder.uri, p.localPath);
          const onDisk = await readIfExists(fileUri);
          if (onDisk) {
            newAcknowledged[p.entry.path] = { localSha: gitBlobSha(onDisk), repoSha: p.entry.sha };
          }
        }
      }
    }

    // Every locally modified file still holds the user's edits unless it was actually overwritten —
    // kept, a failed overwrite, or never prompted because the restore hit a blocking error. Those
    // stay visible to git.
    const stillModified304 = (): string[] => {
      const written = new Set(overwrittenLocalPaths);
      return locallyModified.map((p) => p.localPath).filter((lp) => !written.has(lp));
    };
    const hasShaFixes = Object.keys(shaFixes).length > 0;
    if (locallyModified.length > 0 || hasShaFixes) {
      const newState: SyncState = {
        ...state,
        repoUrl: repoRef.url,
        files: { ...state.files, ...shaFixes },
        acknowledged: Object.keys(newAcknowledged).length > 0 ? newAcknowledged : undefined,
        // A failed or unconfirmed download: compare against a fresh tree next time.
        treeEtag: wasDismissed || syncError304 || unconfirmed304 ? undefined : state.treeEtag,
      };
      await saveState(context, workspaceFolder, newState);
      if (hasShaFixes) {
        try {
          setWorkspaceFiles(workspaceFolder.uri.fsPath, registryFiles304());
        } catch (err) {
          log(`Warning: failed to update registry: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    if (locallyModified.length > 0) {

      // Update exclude: overwritten files go back in; kept files stay visible to git.
      try {
        const keptLocalPaths = new Set([...stillModified304(), ...acknowledgedLocalPaths]);
        const allLocalPaths: string[] = [];
        const seen304 = new Set<string>();
        for (const [repoPath] of sortedStateEntries) {
          if (!isSyncable(repoPath, targetFolders, pathMappings)) continue;
          const lp = toLocalPath(repoPath, sortedMappings);
          if (!seen304.has(lp)) { seen304.add(lp); allLocalPaths.push(lp); }
        }
        const excludeAfter304 = allLocalPaths.filter((lp) => !keptLocalPaths.has(lp));
        await applyGitExclude(workspaceFolder, excludeAfter304, allLocalPaths.length > 0);
      } catch (err) {
        log(`Warning: failed to update git exclude after 304 conflict resolution: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const fileLog304: string[] = [];
    for (const localPath of restoredLocalPaths.sort()) {
      fileLog304.push(`  ${localPath} (added)`);
    }
    for (const localPath of overwrittenLocalPaths.sort()) {
      fileLog304.push(`  ${localPath} (updated)`);
    }
    if (!wasDismissed) {
      for (const p of toKeep) {
        fileLog304.push(`  ${p.localPath} (kept — your edits)`);
      }
    }
    const result304: SyncResult = {
      added: addedCount,
      updated: updatedCount,
      skipped: wasDismissed ? 0 : toKeep.length,
      upToDate: syncableCount - missing.length - locallyModified.length,
      deleted: 0,
      keptDeleted: 0,
      noChanges: addedCount === 0 && updatedCount === 0,
      noFilesFound: false,
      locallyModifiedPaths: [...stillModified304(), ...acknowledgedLocalPaths],
    };
    if (fileLog304.length > 0) {
      log(summarize(workspaceFolder.name, result304).replace(/\.$/, ":"));
      fileLog304.forEach((line) => log(line));
    }
    if (syncError304) {
      throw syncError304;
    }
    return result304;
  }

  const entries = tree.entries.filter((e) => isSyncable(e.path, targetFolders, pathMappings));

  // Validate all paths before any file I/O.
  for (const entry of entries) {
    validateRepoPath(entry.path);
  }

  // Local path → last-synced sha, used as a fallback when the winner's repo path was never
  // tracked before (a mapping change). Two passes mirror the winner priority below: mapping
  // entries beat targetFolder entries, insertion order breaks ties within a tier.
  const stateByLocalPath = new Map<string, string>();
  for (const [rp, sha] of Object.entries(state.files)) {
    const lp = toLocalPath(rp, sortedMappings);
    if (!stateByLocalPath.has(lp) && isMatchedByMapping(rp, sortedMappings)) {
      stateByLocalPath.set(lp, sha);
    }
  }
  for (const [rp, sha] of Object.entries(state.files)) {
    const lp = toLocalPath(rp, sortedMappings);
    if (!stateByLocalPath.has(lp)) {
      stateByLocalPath.set(lp, sha);
    }
  }

  const skippedRepoPaths = new Set<string>();
  // Maps each loser repo path to the local path it shares with the winner, so we can
  // conditionally prune it only after confirming the winner was successfully written.
  const skippedToLocalPath = new Map<string, string>();

  // Pass 1 (no I/O): pick the winning repo entry per local path. Two repo paths can map to
  // one local path (root .github/ and projectA/.github/ both targeting .github/); the
  // pathMapping-sourced entry wins, else the first. Sequential on purpose — that
  // first-wins tiebreaker is only deterministic in GitHub's stable tree order.
  const winners = new Map<string, { entry: TreeEntry; localPath: string; fromMapping: boolean }>();
  for (const entry of entries) {
    const localPath = toLocalPath(entry.path, sortedMappings);
    validateLocalPath(localPath);
    const fromMapping = isMatchedByMapping(entry.path, sortedMappings);
    const existing = winners.get(localPath);
    if (existing && (existing.fromMapping || !fromMapping)) {
      skippedRepoPaths.add(entry.path);
      skippedToLocalPath.set(entry.path, localPath);
      continue;
    }
    // If this entry displaces an existing lower-priority entry, track that one as skipped too.
    if (existing) {
      skippedRepoPaths.add(existing.entry.path);
      skippedToLocalPath.set(existing.entry.path, localPath);
    }
    winners.set(localPath, { entry, localPath, fromMapping });
  }

  // Pass 2 (parallel I/O): read each winner to classify it.
  const plannedMap = new Map<string, PlannedFile>();
  // Excluded from planning and from the loser-prune pass below, so a file we never
  // inspected is neither overwritten nor untracked. Repo paths are tracked alongside so the
  // entry keeps its acknowledgement and the tree ETag isn't cached over the pending update.
  const unreadableLocalPaths = new Set<string>();
  const unreadableRepoPaths: string[] = [];
  const lastSyncedFor = (entry: TreeEntry, localPath: string): string | undefined =>
    state.files[entry.path] ?? stateByLocalPath.get(localPath);
  const probed = await probeAll(workspaceFolder.uri, [...winners.values()]);
  // A cached SHA that would classify a file as a safe-update — overwritten without asking — is
  // confirmed against the actual content first rather than trusted.
  const toConfirm = probed
    .map(([winner, probe], i) => ({ winner, probe, i }))
    .filter(
      ({ winner, probe }) =>
        probe.kind === "read" &&
        probe.cached &&
        probe.sha !== winner.entry.sha &&
        probe.sha === lastSyncedFor(winner.entry, winner.localPath)
    );
  await parallelLimit(toConfirm, DISK_CONCURRENCY, async ({ winner, i }) => {
    probed[i] = [winner, await probeHashed(vscode.Uri.joinPath(workspaceFolder.uri, winner.localPath), true)];
  });
  for (const [{ entry, localPath, fromMapping }, probe] of probed) {
    if (probe.kind === "unreadable") {
      unreadableLocalPaths.add(localPath);
      unreadableRepoPaths.push(entry.path);
      log(`Warning: skipping ${localPath} — could not read it to compare (${probe.reason}).`);
      continue;
    }
    if (probe.kind === "missing") {
      plannedMap.set(localPath, { entry, localPath, classification: "new", fromMapping });
      continue;
    }
    const localSha = probe.sha;
    if (localSha === entry.sha) {
      plannedMap.set(localPath, { entry, localPath, classification: "up-to-date", fromMapping });
      continue;
    }
    const lastSynced = lastSyncedFor(entry, localPath);
    if (lastSynced && lastSynced === localSha) {
      // On disk matches what we wrote last time → user didn't touch it.
      plannedMap.set(localPath, { entry, localPath, classification: "safe-update", fromMapping });
    } else {
      // Local content diverges from both repo and our last write.
      // If the user previously said "Keep mine" and neither side has changed since,
      // skip the prompt and carry the acknowledgement forward silently.
      const ack = readAck(state.acknowledged, entry.path);
      if (ack && ack.localSha === localSha && ack.repoSha === entry.sha) {
        plannedMap.set(localPath, { entry, localPath, classification: "acknowledged", fromMapping });
      } else {
        plannedMap.set(localPath, { entry, localPath, classification: "conflict", fromMapping });
      }
    }
  }
  const planned = [...plannedMap.values()];

  const conflicts = planned.filter((p) => p.classification === "conflict");
  const { shouldOverwrite: overwriteConflict, wasDismissed } = await resolveConflicts(
    conflicts,
    repoRef,
    workspaceFolder
  );

  // Managed files whose local content diverges from the remote (kept mine / acknowledged).
  // These are removed from .git/info/exclude so they show up in git status/diff immediately.
  const locallyModifiedLocalPaths = new Set(
    planned
      .filter(
        (p) =>
          p.classification === "acknowledged" ||
          (p.classification === "conflict" && !overwriteConflict(p.localPath))
      )
      .map((p) => p.localPath)
  );

  // Files that are removed from the repo but were previously synced by us.
  const allRepoPaths = new Set(tree.entries.map((e) => e.path));
  const remotePaths = new Set(entries.map((e) => e.path));
  // Exclude skipped (dedup-loser) paths: if a loser's repo path also disappears from the
  // tree in the same sync, removedInRepo would otherwise target the winner's live local file.
  const removedInRepo = Object.keys(state.files).filter(
    (p) => !remotePaths.has(p) && !allRepoPaths.has(p) && !skippedRepoPaths.has(p)
  );
  // Previously synced files still in the repo but now excluded by targetFolders/pathMappings.
  // Treat identically to removedInRepo: unmodified copies are deleted silently, locally-
  // edited copies go through the conflict prompt so the user decides what to keep.
  const excludedBySettings = Object.keys(state.files).filter(
    (p) => !remotePaths.has(p) && allRepoPaths.has(p) && !skippedRepoPaths.has(p)
  );

  const result: SyncResult = {
    added: 0,
    updated: 0,
    skipped: 0,
    upToDate: 0,
    deleted: 0,
    keptDeleted: 0,
    noChanges: true,
    noFilesFound: entries.length === 0,
    locallyModifiedPaths: [],
  };

  // acknowledged is rebuilt entry-by-entry in the loop below: files classified
  // "acknowledged" carry their ack forward; files kept via the conflict dialog
  // write a fresh ack. Everything else (overwritten, up-to-date, new) gets none.
  const newState: SyncState = {
    ref: repoRef.ref,
    repoUrl: repoRef.url,
    treeEtag: tree.etag,
    managedSetKey: currentManagedSetKey,
    files: { ...state.files },
    symlinks: entries.filter((e) => e.mode === SYMLINK_MODE).map((e) => e.path),
  };
  // Skipped-as-unreadable entries never reach that loop, so carry their acknowledgement here
  // or the user is re-prompted for a "Keep mine" decision they already made.
  for (const repoPath of unreadableRepoPaths) {
    const ack = readAck(state.acknowledged, repoPath);
    if (ack) {
      newState.acknowledged ??= {};
      newState.acknowledged[repoPath] = ack;
    }
  }

  const fileLog: string[] = [];
  const toWrite: PlannedFile[] = [];
  // Repo paths whose write hasn't succeeded; a loser sharing its local path stays tracked.
  const unwritten = new Set<string>();
  // Set when a file was written without confirming it's the current version (see downloadVerified).
  let unconfirmedWrite = false;
  for (const p of planned) {
    if (p.classification === "up-to-date") {
      result.upToDate++;
      newState.files[p.entry.path] = p.entry.sha;
    } else if (p.classification === "acknowledged") {
      // User previously said "Keep mine" and neither local nor upstream changed — skip silently.
      result.upToDate++;
      newState.files[p.entry.path] = p.entry.sha;
      if (!newState.acknowledged) newState.acknowledged = {};
      newState.acknowledged[p.entry.path] = readAck(state.acknowledged, p.entry.path)!;
    } else if (p.classification === "conflict" && !overwriteConflict(p.localPath)) {
      if (!wasDismissed) {
        result.skipped++;
        fileLog.push(`  ${p.localPath} (kept — your edits)`);
        // Store an ack so subsequent syncs (304 or full-tree) won't re-prompt as long
        // as neither the local file nor the upstream file changes.
        const fileUri = vscode.Uri.joinPath(workspaceFolder.uri, p.localPath);
        const onDisk = await readIfExists(fileUri);
        if (onDisk) {
          if (!newState.acknowledged) newState.acknowledged = {};
          newState.acknowledged[p.entry.path] = { localSha: gitBlobSha(onDisk), repoSha: p.entry.sha };
        }
      }
      newState.files[p.entry.path] = p.entry.sha;
    } else {
      toWrite.push(p);
      unwritten.add(p.entry.path);
    }
  }

  // Write files; save state even on partial failure so progress is not lost.
  let syncError: unknown;
  try {
    let writeProgress = 0;
    await parallelLimit(toWrite, DOWNLOAD_CONCURRENCY, async (p) => {
      const written = await writeRepoFile(repoRef, workspaceFolder.uri, p.entry, p.localPath);
      options.onProgress?.(++writeProgress, toWrite.length);
      // Recorded as written, so later syncs compare the file against what's on disk — except a
      // symlink, which keeps its tree SHA as it always has (see downloadVerified).
      newState.files[p.entry.path] = written.sha;
      unconfirmedWrite ||= !written.confirmed;
      unwritten.delete(p.entry.path);
      if (p.classification === "new") {
        result.added++;
        fileLog.push(`  ${p.localPath} (added)`);
      } else {
        result.updated++;
        fileLog.push(`  ${p.localPath} (updated)`);
      }
    });
  } catch (err) {
    syncError = err;
  }

  // Prune loser repo paths from state, but only when their winner was successfully written.
  // If the winner's download failed, leave the loser in state so the next sync retries
  // rather than zeroing tracking for that local path entirely.
  for (const [loserPath, localPath] of skippedToLocalPath) {
    // Winner was unreadable, so never planned or written. Dropping the loser would zero
    // tracking for a file we never inspected.
    if (unreadableLocalPaths.has(localPath)) {
      continue;
    }
    const winner = plannedMap.get(localPath);
    if (!winner || !unwritten.has(winner.entry.path)) {
      delete newState.files[loserPath];
    }
  }

  // Delete files removed from the repo, plus files excluded by the current target folder /
  // path mapping settings. Unmodified files are deleted silently; locally-edited ones are
  // prompted before deletion.
  let deleteWasDismissed = false;
  // Set whenever a queued removal did not complete — unreadable, or the delete itself failed.
  // Must suppress the ETag: the 304 path performs no deletions, so a cached ETag would strand
  // the removal until the repo tree changed for some unrelated reason.
  let removalIncomplete = false;
  const allRemovedPaths = [...removedInRepo, ...excludedBySettings];
  if (allRemovedPaths.length > 0) {
    type RemovedEntry = { repoPath: string; localPath: string };
    const safeToDelete: RemovedEntry[] = [];
    const editedAndRemoved: RemovedEntry[] = [];

    await parallelLimit(allRemovedPaths, DISK_CONCURRENCY, async (repoPath) => {
      const localPath = toLocalPath(repoPath, sortedMappings);
      validateLocalPath(localPath);
      const fileUri = vscode.Uri.joinPath(workspaceFolder.uri, localPath);
      const probe = await probeFile(fileUri);
      if (probe.kind === "unreadable") {
        // Treating this as "already gone" would drop tracking for a file that still
        // exists, orphaning it. Keep it; the next sync retries.
        removalIncomplete = true;
        log(`Warning: keeping ${localPath} — could not read it to decide removal (${probe.reason}).`);
        return;
      }
      if (probe.kind === "missing") {
        // Already gone — just drop from state, nothing to delete.
        delete newState.files[repoPath];
        return;
      }
      const localSha = gitBlobSha(probe.content);
      if (localSha === state.files[repoPath]) {
        safeToDelete.push({ repoPath, localPath });
      } else {
        editedAndRemoved.push({ repoPath, localPath });
      }
    });

    // Filled by concurrent workers, so order reflects I/O timing. Sort for stable prompt
    // order and reproducible logs.
    safeToDelete.sort((a, b) => a.localPath.localeCompare(b.localPath));
    editedAndRemoved.sort((a, b) => a.localPath.localeCompare(b.localPath));

    const editedLocalPaths = editedAndRemoved.map(({ localPath }) => localPath);
    const deleteResolution = await resolveDeleteConflicts(editedLocalPaths);
    deleteWasDismissed = deleteResolution.wasDismissed;

    const deletedLocalPaths: string[] = [];

    for (const { repoPath, localPath } of safeToDelete) {
      const fileUri = vscode.Uri.joinPath(workspaceFolder.uri, localPath);
      try {
        await vscode.workspace.fs.delete(fileUri, { useTrash: false });
        result.deleted++;
        fileLog.push(`  ${localPath} (deleted)`);
        delete newState.files[repoPath];
        deletedLocalPaths.push(localPath);
      } catch (err) {
        removalIncomplete = true;
        log(`Warning: could not delete ${localPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (const { repoPath, localPath } of editedAndRemoved) {
      if (deleteResolution.shouldDelete(localPath)) {
        const fileUri = vscode.Uri.joinPath(workspaceFolder.uri, localPath);
        try {
          await vscode.workspace.fs.delete(fileUri, { useTrash: false });
          result.deleted++;
          fileLog.push(`  ${localPath} (deleted)`);
          delete newState.files[repoPath];
          deletedLocalPaths.push(localPath);
        } catch (err) {
          removalIncomplete = true;
          log(`Warning: could not delete ${localPath}: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        if (!deleteWasDismissed) {
          result.keptDeleted++;
          fileLog.push(`  ${localPath} (kept — no longer synced)`);
          // User explicitly chose to keep — stop tracking so we don't re-prompt next sync.
          delete newState.files[repoPath];
        }
        // If dismissed (Escape), leave in state so the next sync re-prompts.
      }
    }

    // Remove directories that became empty after file deletions (deepest first).
    await pruneEmptyParentDirs(deletedLocalPaths, workspaceFolder.uri, fileLog);
  }

  // Don't cache the ETag unless the sync fully completed: the 304 path only revisits files
  // already in state, so a dismissed conflict prompt would never be re-offered, a failed
  // download would never be retried, and a file we couldn't read would keep its stale sha —
  // making the 304 path judge it up-to-date and silently strand the upstream update.
  if (
    wasDismissed ||
    deleteWasDismissed ||
    syncError ||
    unconfirmedWrite ||
    unreadableLocalPaths.size > 0 ||
    removalIncomplete
  ) {
    newState.treeEtag = undefined;
  }

  await saveState(context, workspaceFolder, newState);

  // Record what we manage so the uninstall hook can clean it up later.
  // Use local paths (what's on disk) for the registry and git exclude.
  // Dedup: if newState.files still has both a winner and a loser for the same local path
  // (e.g. the winner's write failed and the loser was kept), first-wins is safe enough —
  // the next full-tree sync will normalise state and rebuild the registry correctly.
  const localFiles: Record<string, string> = {};
  const seenRegistryPaths = new Set<string>();
  for (const [repoPath, sha] of Object.entries(newState.files)) {
    const lp = toLocalPath(repoPath, sortedMappings);
    validateLocalPath(lp);
    if (!seenRegistryPaths.has(lp)) {
      seenRegistryPaths.add(lp);
      localFiles[lp] = sha;
    }
  }
  // Detect orphaned local files: paths tracked in the previous registry that are no
  // longer in the new one. This happens when a pathMapping value changes (file moves
  // to a new local path, old copy left behind) or its key is removed (file excluded
  // but toLocalPath computed the wrong path so the allRemovedPaths loop missed it).
  // Only delete unmodified copies — if the user edited the file, leave it alone.
  //
  // Skip this on a partial download failure: a file's new location may have failed to
  // download, so deleting the old copy now would leave it missing from both places until
  // the next sync. Defer the cleanup to a fully-successful sync (the exclude/registry
  // update below still runs, so the files that DID sync are hidden from git either way).
  const prevRegFiles = readRegistry().workspaces[workspaceFolder.uri.fsPath]?.files ?? {};
  const orphanedLocalPaths = syncError
    ? []
    : Object.keys(prevRegFiles).filter((lp) => !(lp in localFiles));
  if (orphanedLocalPaths.length > 0) {
    const orphanDeletedPaths: string[] = [];
    await parallelLimit(orphanedLocalPaths, DISK_CONCURRENCY, async (localPath) => {
      const fileUri = vscode.Uri.joinPath(workspaceFolder.uri, localPath);
      const onDisk = await readIfExists(fileUri);
      if (!onDisk) {
        return; // already gone
      }
      if (gitBlobSha(onDisk) !== prevRegFiles[localPath]) {
        return; // user edited it — leave it alone
      }
      try {
        await vscode.workspace.fs.delete(fileUri, { useTrash: false });
        result.deleted++;
        fileLog.push(`  ${localPath} (deleted — path mapping changed)`);
        orphanDeletedPaths.push(localPath);
      } catch (err) {
        log(`Warning: could not delete ${localPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    // Remove directories that became empty after orphan deletions.
    await pruneEmptyParentDirs(orphanDeletedPaths, workspaceFolder.uri, fileLog);
  }

  // Logged only now: the orphan pass above also appends to fileLog and bumps result.deleted,
  // so logging earlier named fewer files than the summary toast counted.
  if (fileLog.length > 0) {
    log(summarize(workspaceFolder.name, result).replace(/\.$/, ":"));
    fileLog.forEach((line) => log(line));
  }

  try {
    const managedPaths = Object.keys(localFiles);
    // Locally-modified files are removed from the exclude block so they surface in git
    // status/diff. Everything else stays hidden to avoid polluting the project's git state.
    const excludePaths = managedPaths.filter((lp) => !locallyModifiedLocalPaths.has(lp));
    // On a partial failure, don't rewrite the registry: the on-disk state is incomplete
    // (a moved/new file may have failed to download), and overwriting would drop the
    // orphan-tracking record for old-mapping files so they'd never be cleaned up. Defer
    // the registry rewrite (like the orphan cleanup above) to the next fully-clean sync.
    // The git exclude is still refreshed so the files that DID sync are hidden from git.
    if (!syncError) {
      setWorkspaceFiles(workspaceFolder.uri.fsPath, localFiles);
    }
    await applyGitExclude(workspaceFolder, excludePaths, managedPaths.length > 0);
    await applyWorktreeInclude(workspaceFolder, managedPaths, targetFolders, pathMappings);
  } catch (err) {
    log(`Warning: failed to update registry/gitignore: ${err instanceof Error ? err.message : String(err)}`);
  }

  result.locallyModifiedPaths = [...locallyModifiedLocalPaths];
  result.noChanges = result.added === 0 && result.updated === 0 && result.deleted === 0 && result.keptDeleted === 0;

  // Surface a download failure only AFTER the git exclude and registry have been updated
  // for the files that DID succeed. Throwing earlier left successfully-written files out of
  // .git/info/exclude, so they showed up as untracked changes until the next clean sync.
  if (syncError) {
    throw syncError;
  }
  return result;
}

/**
 * Existing content of a file we read-modify-write, or undefined if it can't be read — which
 * it logs, so callers only need to bail. An unreadable file must not be treated as empty:
 * these hold the user's own rules, and rewriting from an empty base would discard them.
 */
async function readMergeBase(uri: vscode.Uri, label: string): Promise<string | undefined> {
  const probe = await probeFile(uri);
  if (probe.kind === "unreadable") {
    log(`Warning: ${label} exists but could not be read — leaving it untouched.`);
    return undefined;
  }
  // A Buffer view decodes in place; unlike TextDecoder it keeps a leading BOM, so a rewrite
  // preserves the file byte-for-byte outside our block.
  const c = probe.kind === "read" ? probe.content : undefined;
  return c ? Buffer.from(c.buffer, c.byteOffset, c.byteLength).toString("utf8") : "";
}

/** Per-folder tail of the ignore-file write queue; see withIgnoreFileLock. */
const ignoreFileWrites = new Map<string, Promise<void>>();

/**
 * Runs `fn` after every earlier ignore-file write for this folder has settled. Writes to
 * `.git/info/exclude` and `.worktreeinclude` are read-modify-write across several awaits, and
 * the watcher, the sync, and cleanup all make them — unserialized, one writer's read could
 * predate another's write, and the later write would silently undo the earlier one.
 */
export function withIgnoreFileLock<T>(
  workspaceFolder: vscode.WorkspaceFolder,
  fn: () => T | Promise<T>
): Promise<T> {
  const key = workspaceFolder.uri.toString();
  const run = (ignoreFileWrites.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.then(
    () => {},
    () => {}
  );
  ignoreFileWrites.set(key, tail);
  void tail.then(() => {
    if (ignoreFileWrites.get(key) === tail) {
      ignoreFileWrites.delete(key);
    }
  });
  return run;
}

/** True when the folder is a plain git repo (a `.git` directory, not a worktree file). */
async function isPlainGitRepo(workspaceFolder: vscode.WorkspaceFolder): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(vscode.Uri.joinPath(workspaceFolder.uri, ".git"));
    return Boolean(stat.type & vscode.FileType.Directory);
  } catch {
    return false;
  }
}

/**
 * Inserts/updates (or removes) the managed ignore block in the repo's LOCAL
 * exclude file (`.git/info/exclude`). Using the local exclude rather than a
 * tracked `.gitignore` means the rules never show up as a change to commit.
 * No-ops if the workspace is not a plain git repository.
 *
 * `.worktreeinclude` is appended here rather than by callers, so the file we write can't show
 * up as an untracked change because one caller forgot it. It is keyed on `anyManaged`, not on
 * `excludePaths`: locally-modified files are deliberately left out of the exclude block, so a
 * project whose every managed file is modified still has a `.worktreeinclude` to hide.
 */
export function applyGitExclude(
  workspaceFolder: vscode.WorkspaceFolder,
  excludePaths: string[],
  anyManaged: boolean
): Promise<void> {
  return withIgnoreFileLock(workspaceFolder, () => writeGitExclude(workspaceFolder, excludePaths, anyManaged));
}

async function writeGitExclude(
  workspaceFolder: vscode.WorkspaceFolder,
  excludePaths: string[],
  anyManaged: boolean
): Promise<void> {
  const managedPaths = anyManaged ? [...excludePaths, ".worktreeinclude"] : [];
  // Only the standard ".git directory" layout has .git/info/exclude.
  if (!(await isPlainGitRepo(workspaceFolder))) {
    return;
  }

  const infoDir = vscode.Uri.joinPath(workspaceFolder.uri, ".git", "info");
  const excludeUri = vscode.Uri.joinPath(infoDir, "exclude");
  const existing = await readMergeBase(excludeUri, ".git/info/exclude");
  if (existing === undefined) {
    return;
  }

  // No managed files — strip our block entirely rather than writing an empty one.
  // upsertBlock([]) would leave a markers-only block behind, which lingers forever
  // (the registry entry is cleared alongside, so uninstall/"Remove Synced Files"
  // never revisit this workspace). Mirrors applyWorktreeInclude's zero-path handling.
  if (managedPaths.length === 0) {
    if (!existing.includes(MARKER_BEGIN)) {
      return; // nothing of ours to remove
    }
    await vscode.workspace.fs.writeFile(excludeUri, Buffer.from(stripBlock(existing), "utf8"));
    return;
  }

  const next = upsertBlock(existing, computePatterns(managedPaths));
  if (next !== undefined) {
    await vscode.workspace.fs.createDirectory(infoDir);
    await vscode.workspace.fs.writeFile(excludeUri, Buffer.from(next, "utf8"));
  }
}

/**
 * Inserts/updates (or removes) the managed block in `.worktreeinclude` at the
 * workspace root. Claude Code reads this file when creating worktrees and copies
 * any matching gitignored files into the new worktree — ensuring synced AI config
 * files are available in isolated worktree sessions. No-ops if the workspace is
 * not a plain git repository.
 *
 * `applyGitExclude` adds `.worktreeinclude` to the exclude list, so it never shows up
 * as an untracked change.
 */
function applyWorktreeInclude(
  workspaceFolder: vscode.WorkspaceFolder,
  managedPaths: string[],
  targetFolders: string[],
  pathMappings: Record<string, string>
): Promise<void> {
  return withIgnoreFileLock(workspaceFolder, () =>
    writeWorktreeInclude(workspaceFolder, managedPaths, targetFolders, pathMappings)
  );
}

async function writeWorktreeInclude(
  workspaceFolder: vscode.WorkspaceFolder,
  managedPaths: string[],
  targetFolders: string[],
  pathMappings: Record<string, string>
): Promise<void> {
  if (!(await isPlainGitRepo(workspaceFolder))) {
    return;
  }

  const includeUri = vscode.Uri.joinPath(workspaceFolder.uri, ".worktreeinclude");
  const existing = await readMergeBase(includeUri, ".worktreeinclude");
  if (existing === undefined) {
    return;
  }

  if (managedPaths.length === 0) {
    // No managed files — strip our block; delete the file if nothing else remains.
    if (!existing.includes(MARKER_BEGIN)) {
      return;
    }
    const stripped = stripBlock(existing);
    if (stripped.trim() === "") {
      await vscode.workspace.fs.delete(includeUri, { useTrash: false });
    } else {
      await vscode.workspace.fs.writeFile(includeUri, Buffer.from(stripped, "utf8"));
    }
    return;
  }

  const next = upsertBlock(existing, computeWorktreePatterns(managedPaths, targetFolders, Object.values(pathMappings)));
  if (next !== undefined) {
    await vscode.workspace.fs.writeFile(includeUri, Buffer.from(next, "utf8"));
  }
}


interface ConflictResolution {
  shouldOverwrite: (path: string) => boolean;
  /** True when the user closed the dialog without making an explicit choice. */
  wasDismissed: boolean;
}

/**
 * Opens a VS Code diff editor: local file (left) vs. repository version (right).
 * Fetches and caches the remote content first; the caller is responsible for
 * calling `clearRemoteContent` when done.
 */
async function showFileDiff(
  c: PlannedFile,
  repoRef: RepoRef,
  workspaceFolder: vscode.WorkspaceFolder
): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = (await downloadVerified(repoRef, c.entry)).bytes;
  } catch (err) {
    if (!(err instanceof DeferredFileError)) {
      throw err;
    }
    // Only for display: the repository moved on since this sync's tree, so compare against
    // the latest version fetched rather than showing no diff at all.
    if (!err.latest) {
      throw new Error(`Couldn't load the repository version of ${c.localPath} right now — try Show diff again after the next sync.`);
    }
    bytes = err.latest;
  }
  cacheRemoteContent(c.localPath, bytes);
  const localUri = vscode.Uri.joinPath(workspaceFolder.uri, c.localPath);
  const remoteUri = remoteDocUri(c.localPath);
  const fileName = c.localPath.split("/").pop() ?? c.localPath;
  await vscode.commands.executeCommand(
    "vscode.diff",
    localUri,
    remoteUri,
    `${fileName} (local ↔ repository)`
  );
}

/** Closes the diff tab opened by showFileDiff for the given local path, if still open. */
async function closeFileDiff(localPath: string): Promise<void> {
  const remoteUri = remoteDocUri(localPath).toString();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === remoteUri) {
        await vscode.window.tabGroups.close(tab);
        return;
      }
    }
  }
}

/**
 * Decides which conflicting files get overwritten, honoring the policy.
 * `wasDismissed` is true when the user pressed Escape/X without choosing —
 * the caller uses this to avoid caching the tree ETag so the dialog re-appears
 * on the next sync. An explicit "Keep mine" is not a dismissal.
 */
async function resolveConflicts(
  conflicts: PlannedFile[],
  repoRef: RepoRef,
  workspaceFolder: vscode.WorkspaceFolder
): Promise<ConflictResolution> {
  const noop: ConflictResolution = { shouldOverwrite: () => false, wasDismissed: false };
  if (conflicts.length === 0) {
    return noop;
  }

  // For multiple files offer a batched choice first; for a single
  // file go straight to per-file review ("Review each" with one item is the same thing).
  const overwrite = new Set<string>();

  if (conflicts.length > 1) {
    const choice = await vscode.window.showWarningMessage(
      `${conflicts.length} setup files you edited locally differ from the repository. What would you like to do?`,
      { modal: true },
      "Review each",
      "Overwrite all",
      "Keep mine"
    );

    if (choice === undefined) {
      return { shouldOverwrite: () => false, wasDismissed: true };
    }
    if (choice === "Overwrite all") {
      conflicts.forEach((c) => overwrite.add(c.localPath));
      return { shouldOverwrite: (p) => overwrite.has(p), wasDismissed: false };
    }
    if (choice === "Keep mine") {
      return noop;
    }
    // "Review each" — fall through to per-file loop.
  }

  // Per-file dialog with a Show diff button.
  // Track the currently-open diff tab so we can close it on error or early return.
  let currentDiff: string | undefined;
  try {
    for (const c of conflicts) {
      let diffShown = false;
      let per: string | undefined;

      while (true) {
        if (diffShown) {
          // Quick pick stays open while the user scrolls through the diff (ignoreFocusOut),
          // and doesn't block the editor like a modal would.
          const pick = await vscode.window.showQuickPick(
            [
              { label: "$(repo-forked) Overwrite", description: "Replace with the repository version", value: "Overwrite" },
              { label: "$(edit) Keep mine", description: "Keep your local edits", value: "Keep mine" },
            ],
            {
              title: `Conflict: ${c.localPath}`,
              placeHolder: "Diff is open in the editor below — pick an action when ready",
              ignoreFocusOut: true,
            }
          );
          per = pick?.value;
        } else {
          per = await vscode.window.showWarningMessage(
            `"${c.localPath}" was modified locally and differs from the repository.`,
            { modal: true },
            "Overwrite",
            "Keep mine",
            "Show diff"
          );
        }
        if (per === "Show diff") {
          try {
            await showFileDiff(c, repoRef, workspaceFolder);
            currentDiff = c.localPath;
            diffShown = true;
          } catch (diffErr) {
            void vscode.window.showErrorMessage(diffErr instanceof Error ? diffErr.message : String(diffErr));
          }
          continue;
        }
        break;
      }

      if (per === "Overwrite") {
        overwrite.add(c.localPath);
      }
      clearRemoteContent(c.localPath);
      if (diffShown) {
        await closeFileDiff(c.localPath);
      }
      currentDiff = undefined;

      if (per === undefined) {
        // User dismissed (Escape) — apply decisions made so far, re-prompt remaining files next sync.
        return { shouldOverwrite: (p) => overwrite.has(p), wasDismissed: true };
      }
    }
  } finally {
    // Close any diff tab left open due to an unexpected error or early return.
    if (currentDiff) {
      clearRemoteContent(currentDiff);
      await closeFileDiff(currentDiff);
    }
  }

  return { shouldOverwrite: (p) => overwrite.has(p), wasDismissed: false };
}

/**
 * Resolves what to do with locally-edited files that were deleted from the repo.
 * Similar to resolveConflicts but simpler: no diff view (there is no repo version to show).
 */
async function resolveDeleteConflicts(
  localPaths: string[]
): Promise<{ shouldDelete: (localPath: string) => boolean; wasDismissed: boolean }> {
  const noop = { shouldDelete: () => false, wasDismissed: false };
  if (localPaths.length === 0) {
    return noop;
  }

  // For multiple files, offer a batched choice first; a single file goes straight
  // to per-file review ("Review each" with one item is the same thing).
  if (localPaths.length > 1) {
    const choice = await vscode.window.showWarningMessage(
      `${localPaths.length} setup files are no longer synced (removed from the repo or excluded by your settings) but you've edited them locally. Delete them?`,
      { modal: true },
      "Delete all",
      "Keep all",
      "Review each"
    );

    if (choice === undefined) {
      return { shouldDelete: () => false, wasDismissed: true };
    }
    if (choice === "Delete all") {
      return { shouldDelete: () => true, wasDismissed: false };
    }
    if (choice === "Keep all") {
      return noop;
    }
    // "Review each" — fall through to per-file loop.
  }

  // Per-file dialog.
  const toDelete = new Set<string>();
  for (const localPath of localPaths) {
    const per = await vscode.window.showWarningMessage(
      `"${localPath}" is no longer synced (removed from the repo or excluded by your settings) but you've edited it locally. Delete it?`,
      { modal: true },
      "Delete",
      "Keep mine"
    );
    if (per === undefined) {
      return { shouldDelete: (p) => toDelete.has(p), wasDismissed: true };
    }
    if (per === "Delete") {
      toDelete.add(localPath);
    }
  }
  return { shouldDelete: (p) => toDelete.has(p), wasDismissed: false };
}

async function pruneEmptyParentDirs(
  deletedPaths: string[],
  rootUri: vscode.Uri,
  fileLog: string[]
): Promise<void> {
  if (deletedPaths.length === 0) return;
  const dirCandidates = new Set<string>();
  for (const localPath of deletedPaths) {
    let dir = localPath.includes("/") ? localPath.slice(0, localPath.lastIndexOf("/")) : "";
    while (dir) {
      dirCandidates.add(dir);
      dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
    }
  }
  for (const dir of [...dirCandidates].sort((a, b) => b.length - a.length)) {
    const dirUri = vscode.Uri.joinPath(rootUri, dir);
    try {
      if ((await vscode.workspace.fs.readDirectory(dirUri)).length === 0) {
        await vscode.workspace.fs.delete(dirUri, { useTrash: false });
        fileLog.push(`  ${dir}/ (directory removed)`);
      }
    } catch {
      // Directory already gone or inaccessible — skip.
    }
  }
}

function resultParts(r: SyncResult): string[] {
  const parts: string[] = [];
  if (r.added) parts.push(`${r.added} added`);
  if (r.updated) parts.push(`${r.updated} updated`);
  if (r.deleted) parts.push(`${r.deleted} deleted`);
  if (r.skipped) parts.push(`${r.skipped} kept`);
  if (r.keptDeleted) parts.push(`${r.keptDeleted} kept on disk`);
  return parts;
}

function summarize(folderName: string, r: SyncResult): string {
  return `${folderName}: ${resultParts(r).join(", ")}.`;
}

export function toastSummary(r: SyncResult): string {
  return `${resultParts(r).join(", ")}.`;
}
