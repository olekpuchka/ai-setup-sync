# Contributing to AI Setup Sync

Thanks for your interest in contributing! This guide covers everything you need to go from a fresh
clone to an open pull request.

PRs and issues are welcome — features, bug fixes, docs, and questions.

## Contents

- [Prerequisites](#prerequisites)
- [Setup](#setup)
- [Running the extension locally](#running-the-extension-locally)
- [Project structure](#project-structure)
- [Key concepts](#key-concepts)
- [Testing your changes](#testing-your-changes)
- [Reporting bugs](#reporting-bugs)
- [Building a .vsix](#building-a-vsix)
- [Code style](#code-style)
- [Submitting a pull request](#submitting-a-pull-request)
- [Versioning and releases](#versioning-and-releases)

## Prerequisites

- [Node.js](https://nodejs.org/) 24+
- [VS Code](https://code.visualstudio.com/) 1.125+
- `npm`

## Setup

```sh
git clone https://github.com/olekpuchka/ai-setup-sync.git
cd ai-setup-sync/extension
npm install
npm run compile
```

## Running the extension locally

1. Open the `extension/` folder in VS Code (or the repo root).
2. Press **F5** — this launches an **Extension Development Host** window with the extension loaded.
3. Open any folder in the dev host to trigger a sync.

Changes to TypeScript source require a rebuild (`npm run compile`, or `npm run watch` to rebuild
on save) and a reload of the dev host (**Ctrl+R** / **Cmd+R** in the dev host window). Both bundle
with esbuild, which doesn't type-check, so both also run `tsc`: `compile` stops on a type error, and
`watch` reports them as you save. `npm run lint` type-checks on its own (packaging runs it too).

## Project structure

```
extension/
├── src/
│   ├── extension.ts      — activation, command registration, action menu, command-visibility context keys, sync triggers (startup/focus/settings)
│   ├── sync.ts           — core sync logic: diff, conflict resolution, write, deletion
│   ├── syncLock.ts       — single lock shared by syncs and post-sync commands
│   ├── settings.ts       — typed reader for the aiSetupSync.* configuration
│   ├── github.ts         — GitHub API: tree, file fetch, rate-limit/SSO/Enterprise Server handling
│   ├── token.ts          — SecretStorage helpers for the GitHub PAT
│   ├── state.ts          — per-workspace persisted SHA map (globalState)
│   ├── registry.ts       — cross-workspace file registry (for uninstall hook)
│   ├── statusBar.ts      — status-bar item state and tooltip, including post-sync failure tracking
│   ├── postSync.ts       — post-sync command execution, trust + approval prompts
│   ├── watcher.ts        — watches managed files, un-excludes them from git when edited
│   ├── cleanup.ts        — file removal logic (shared with the uninstall script)
│   ├── blobSha.ts        — git blob SHA computation (mirrors GitHub's hashing)
│   ├── gitignore.ts      — .git/info/exclude management
│   ├── remoteContent.ts  — virtual document provider for diff editor
│   ├── output.ts         — Output channel wrapper
│   └── uninstall.ts      — vscode:uninstall hook (plain Node, no VS Code API)
├── media/                — extension icon and README assets
├── esbuild.mjs           — bundles extension.ts and uninstall.ts into dist/
├── check-uninstall.mjs   — runs the bundled uninstall hook in plain Node (part of npm run package)
├── package.json          — manifest, contributes, settings, commands
└── tsconfig.json         — type-checking only (npm run lint)
```

The high-level flow these modules implement is diagrammed in the
[README](README.md#architecture) — update it if you change how the pieces connect.

## Key concepts

**Git blob SHA versioning** — instead of a manifest, the extension uses GitHub's git tree API,
which returns each file's blob SHA. The same SHA is computed locally (`blobSha.ts`) to detect
changes without reading content.

**ETag/304 caching** — tree API requests include the previous ETag. A 304 response means nothing
changed and doesn't count against GitHub's rate limit.

**Sync state** — stored per workspace folder in `context.globalState`. It holds the last-synced
blob SHA for every tracked file (used to distinguish "unmodified since last sync" from "locally
edited") — the SHA of the bytes actually written, which is the tree's SHA except in the rare cases
described under *Verified downloads* — the tree ETag for 304 caching, the paths that are symlinks
(so the 304 path, which has no tree, can treat them like the full path does), and the full repository URL (`repoUrl`) to detect when the
configured repo changes. Every file seen in a sync — including ones already up to date — is
recorded so the restore path can detect local deletions.

**Branch** — `aiSetupSync.branch` (default `main`) is passed as `RepoRef.ref` to all GitHub API
calls. Changing it affects which branch the tree and raw-file requests target.

**Path mappings** — `aiSetupSync.pathMappings` is a `Record<string, string>` that translates
repo-relative source paths to workspace-relative destination paths at write time. Keys are matched
longest-first so more specific paths always win, and trailing slashes are normalized on read. State
is always keyed by the repo path; disk I/O uses the mapped local path. Both the repo-side path
(`validateRepoPath`) and the mapped local path (`validateLocalPath`) are checked for traversal
sequences before any file I/O — this prevents a malicious workspace `.vscode/settings.json` from
writing files outside the workspace root.

**Sync lock** — a sync and a post-sync command both write to the workspace, and a command that
regenerates configs must not race a sync writing the files it reads. Both take the same lock
(`syncLock.ts`) rather than each keeping its own flag; callers check `isSyncing()` and bail with
their own message.

**Git exclude and the watcher** — synced files are listed in a managed block in
`.git/info/exclude`, so they don't appear as pending changes. `watcher.ts` watches those paths and
drops a file from the block as soon as its content diverges from what was last synced, which makes
the edit visible in Source Control without any manual step. Watch globs deliberately over-match —
the handler filters — because under-matching would leave a locally edited file hidden from git.
Events go through one queue per folder and are judged against the watcher state current *when they
run*. Events that arrive while the sync lock is held are deferred and replayed on release, so they
are never compared with SHAs the sync is about to replace.

**Ignore-file writes** — `.git/info/exclude` and `.worktreeinclude` are read-modify-write, and the
watcher, the sync, and cleanup all write them. Every write goes through `withIgnoreFileLock`
(`sync.ts`), a per-folder queue, so one writer's read can never predate another's write. A new
writer of either file must go through it too.

**Hash cache** — `probeHashed` (`sync.ts`) skips re-reading a file whose size and timestamps are
unchanged since it was last hashed this session. That is only safe because the watcher evicts a
file's entry on every change it sees (`forgetHash`); the cache is in memory, so a new session
reads everything. A cached SHA never authorizes an unprompted overwrite on its own — the
full-tree path re-reads those files first.

**Verified downloads** — files are fetched by path at the branch, which can return a different
version than the tree listed: raw.githubusercontent.com caches by branch for up to 5 minutes, and a
push can land between the tree request and a download. `downloadVerified` (`sync.ts`) checks every
download against the tree's blob SHA; on a mismatch or 404 it resolves the branch's commit SHA (one
API request per folder sync) and refetches at that commit, which no cache can serve stale. A file
that changed mid-sync throws `DeferredFileError` and retries on the next sync. If the commit can't
be resolved, the download is written unconfirmed and the ETag is skipped so the next sync checks
again. Symlinks are exempt: GitHub serves the target's content, which never matches the link's
tree SHA, so they are written and recorded under the tree SHA as before.

## Testing your changes

There is no automated test suite; changes are verified by hand in the Extension Development Host.
For anything touching sync, walk the paths that are easy to break:

- **First sync** into a project with no config, and a **no-op sync** right after (should be silent).
- **Local edit** to a synced file — it appears in Source Control, and the next sync prompts with a
  working *Show diff*.
- **Deletion** — remove a file from the repo, or toggle a `targetFolders` entry off, and confirm it
  is removed locally and empty directories are cleaned up.
- **Remove Synced Files** — locally edited files survive, the `.git/info/exclude` block and
  `.worktreeinclude` are gone.

The **AI Setup Sync** output channel logs every decision and is the fastest way to see what the
sync engine thought it was doing.

## Reporting bugs

Open an [issue](https://github.com/olekpuchka/ai-setup-sync/issues) with:

- Extension version, VS Code version, and OS.
- What you expected versus what happened.
- The relevant output from the **AI Setup Sync** channel (Output panel → dropdown). Scrub
  repository URLs or paths you'd rather not share — tokens are never logged.

## Building a .vsix

```sh
cd extension
npm run vsce:package
# Output: /tmp/ai-setup-sync.vsix
```

## Code style

- TypeScript strict mode.
- ES6+ — arrow functions, `const`/`let`, destructuring, template literals. No `var`.
- `const` by default; `let` only when reassignment is needed.
- No comments explaining *what* the code does — only *why*, and only when the reason is non-obvious.
- No unused variables or imports.
- Run `npm run lint` (type-check) before submitting. There is no separate linter — TypeScript
  strict mode is the bar.

## Submitting a pull request

1. Fork the repo and create a branch from `main`.
2. Make your changes. If you touched the extension, run `npm run lint` to confirm it type-checks clean.
3. Add an entry to [`CHANGELOG.md`](CHANGELOG.md) under a new version header (the maintainer assigns
   the version number).
4. Open a PR against `main`. Keep the title concise — it becomes the commit message on merge.

## Versioning and releases

Releases are built automatically by CI on `v*` tag pushes. The pipeline publishes to the VS Code
Marketplace, extracts the matching `CHANGELOG.md` section as release notes, creates a GitHub
Release with the `.vsix` attached, and publishes to [Open VSX](https://open-vsx.org/extension/olekpuchka/ai-setup-sync)
(the registry Cursor, Windsurf, and VSCodium install from). Only the maintainer cuts releases — you
don't need to bump the version in your PR.
