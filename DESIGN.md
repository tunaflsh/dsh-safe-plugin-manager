# Design — restart-scoped installs

Status: implemented, 2026-11-14. Companion to
[DESIGN-REQUIREMENTS.md](DESIGN-REQUIREMENTS.md) and
[PLUGIN-CANDIDATES.md](PLUGIN-CANDIDATES.md).

## What this is, and what it is not

An additional install path for plugins whose activation needs a restart — a
local build, a repacked artifact, or a version swap. It is not a replacement for
`plugin_manager`: registry browsing, version listing, build-script approval,
enable/disable and removal stay there. This plugin adds two Agent tools
(`safe_install`, `safe_drop`) and one sidebar row. `safe_install` stages
immediately; the panel can still stage or drop queued entries left by older
versions.

## Writes: queue and stage in one step

`install()` is `queue()` + `stage()`. `safe_install` calls it: the target is
validated, the package manager runs, the dependency is saved, a new bundle row
is appended, and the entry becomes `restart-required` under `.safe-install`.
The profile is written while the host runs; the running process keeps its old
code until a restart or recomposition.

Queued entries left by older versions can still be staged from the panel with
**Stage** / **Stage all**, or dropped. Nothing new is queued by the tool.

This is a write-now model: a staged install is armed. The next host
recomposition — a restart, another bundle install/removal, a patch edit — can
activate it. For a provider (sandbox, filesystem, web, LLM, tools, session) that
can break the host. The panel therefore tells the user to restart DSH as soon as
possible, and there is no revert after staging: the record can only be dropped
while it is still queued (or stale/failed).

The profile patch file is never written. Local artifacts are not copied; a queued
target must still exist when staged.

## Flow

```
safe_install
  ├─ approval
  ├─ parse target, allowlist, validate local artifacts
  ├─ queue: entry pending + journal
  └─ stage: profile lock, snapshot, pnpm add, save the dependency,
             append the bundle row for a new bundle,
             entry restart-required + journal
legacy queued row (panel Stage / Stage all; no Agent tool)
  ├─ profile lock, snapshot, pnpm add, save the dependency
  └─ entry restart-required + journal
next recomposition (restart or another bundle change)
  ├─ may load the staged code before the restart (armed)
panel read (status route)
  ├─ HMR freshness gate: commit only if the loaded module matches disk
next start
  ├─ startup verification for entries staged before this process
  └─ verified (committed) | failed
drop: queued, failed or stale only; never a profile write
```

## State machine

```
safe_install ──(queue+stage)──→ restart-required ──(next start)──→ verified (committed)
legacy queue ──→ pending ──(panel stage)──→ restart-required
                    │                        │
                    ├──(drop)──→ removed     ├──(version moved)──→ stale ──(drop)──→ removed
                    │                        └──(checks fail)──→ failed
                    └──(drop)──→ removed
```

Verification never mutates the composition. Per entry it reads the installed
version and files, the manager's `installed/enabled/error` fields, and
membership in `profileContext.startedBundles`. An entry whose dependency was
removed outside the installer is recorded as dropped.

The status route may also confirm a `restart-required` entry after a
recomposition, but only behind an HMR freshness gate: `listBundles()` reads the
profile from disk, so matching files alone do not prove the running module was
replaced. The gate asks HMR for the loaded module URLs under the profile and
only when none of that bundle's modules is stale does the entry become `live`.
A live entry stays visible until the next start, which verifies and commits it;
the row says "Live", which means no load error and a responsive host, not a
guarantee about service behavior.

## Data layout

```
<profile>/.safe-install/
  pending.json       entries: state, target, package, actor, reason
  journal.jsonl      append-only: queue / stage / drop / verify
  stage-backups/<n>/ transient profile files captured for one stage batch
<profile>/package.json.lock    same writer lock the Harness manager takes
```

## Safety properties

- **Approval for tools**: agent tools go through `ctx.approval.request`; with no
  approval channel only a `danger-full-access` session proceeds. Panel actions
  are a direct user gesture (loopback + same-origin POST) and are not asked for
  approval again.
- **Single writer**: `install()` is `queue()` + `stage()`; only `stage()` writes,
  and it holds the profile lock.
- **One writer**: staging takes the profile lock and captures the profile files
  first, restoring them when the package manager fails.
- **Force only for a re-pack**: `--force` is passed only when the recorded spec
  is unchanged, so a repacked same-version artifact is re-copied while an
  ordinary update does not force pnpm to redo its tree.
- **No revert**: after staging the only path back is `plugin_manager` removal, a
  downgrade, or manual repair. Drop is bookkeeping for queued/stale records.
- **Linked packages are not updated**: an update whose current dependency is a
  `link:` fails before the package manager runs.
- **Allowlist**: local sources resolve under `config.allowedRoots`.
- **No session writes**, no patch edits, no registry management.

## UI

- A **Pending installs** row (`sidebar.panellist`) with a dot while anything is
  pending, staged, failed or stale.
- Panel rows: `pending` shows **Queued** with **Stage** and **Drop**; the
  header has **Stage all (n)** and **Drop all (n)**. `restart-required` shows
  **Staged** with no buttons. `failed` and `stale` show their verification
  message in red, with **Drop**. Verified entries leave the panel.
- The status feed is read-only; stage/stage-all/drop are same-origin POSTs.
  `safe_install` performs queue+stage; `safe_drop` mirrors drop. SSE pushes a
  refresh after each action and after verification.

## Failure modes

Stage and drop are serialized with the profile writer lock; `stage()` reads the
queue only after taking it, so a `safe_install` or `safe_drop` racing a stage
cannot lose or resurrect an entry.

- **Stage fails in the package manager** (missing artifact, pnpm error,
  network): the captured profile files are restored and the error is returned.
  `install()` drops the just-queued record; a panel stage of a legacy queued
  row leaves it `pending`. Tested with a failing package manager.
- **Version mismatch after install** (pnpm kept a stale copy): the package
  directory is removed and the add retried; a second mismatch fails and restores
  the profile files. The installed tree may keep the bad copy for the next
  attempt.
- **Linked package or invalid bundle**: `install()` refuses before any write and
  leaves no record; a panel stage of a legacy row leaves it `pending`.
- **Lock held by a live host**: stage waits up to 120 s, drop 30 s, then fails
  with the holder's pid; a dead holder's lock is taken over automatically.
- **Drop a staged entry**: refused; only queued, failed and stale entries are
  droppable. Drop all skips staged entries.
- **Drop all with nothing droppable**: refused with "nothing to drop".
- **Staged code breaks startup**: verification records `failed`, the row stays
  for diagnosis, and no revert exists; repair through `plugin_manager` or the
  profile by hand.
- **A provider fails to import**: loader tasks stay pending (for example
  `sandbox-local` fails, then `fs` and `sessionController` wait forever).
  Startup verification counts unsettled tasks and a missing `fs` service and
  records `pending-services`, so the entry is failed rather than committed even
  though the bundle row looks installed and enabled.
- **A recomposition activates a staged entry before the restart**: intended
  warning case; the provider swap can break DSH and needs a restart.

## Test plan and what was run

- Unit: target parsing, manifest problems, update-vs-new mode, queue/stage/drop
  (`npm test`).
- Stage drill with a stand-in package manager: staging writes the dependency and
  the bundle row, the entry becomes `restart-required`, and a second stage of the
  same target exercises the re-pack path.
- Temp-profile drill with the real package manager: queue leaves the profile
  untouched; drop removes a queued entry; a staged entry cannot be dropped.
- Startup verification, stale and HMR-gated live verification are covered by
  temp-profile tests.
- pnpm runs as a child of the Host, not of the agent sandbox, so it uses the
  normal runtime directory. The drill that was started from a sandboxed shell
  exported a writable `XDG_RUNTIME_DIR` for the test process only; the plugin
  does not set one.
- Not verified: visual rendering of the card in a browser (no browser control in
  this session); the client module is present in the boot graph and its route
  answers.
- Live profile: untouched by these tests.
