# Design — restart-scoped installs

Status: implemented, 2026-11-14. Companion to
[DESIGN-REQUIREMENTS.md](DESIGN-REQUIREMENTS.md) and
[PLUGIN-CANDIDATES.md](PLUGIN-CANDIDATES.md).

## What this is, and what it is not

An additional install path for plugins whose activation needs a restart — a
local build, a repacked artifact, or a version swap. It is not a replacement for
`plugin_manager`: registry browsing, version listing, build-script approval,
enable/disable and removal stay there. This plugin adds two Agent tools
(`safe_install`, `safe_drop`) and one sidebar row. Staging is a user action in the panel; there is no CLI.

## Writes: queue now, stage on request

`safe_install` only queues: it validates the target and writes queue state under
`.safe-install`. The profile stays byte-identical while the host runs.

The user decides when to write: **Stage** on one row, or **Stage all**. Staging
is the only profile writer. It updates the dependency, runs the package manager
and appends the bundle row (or leaves the row alone for an update). The entry
becomes `restart-required`.

This is a deliberate trade-off: a staged install is armed. The next host
recomposition — a restart, another bundle install/removal, a patch edit — can
activate it. For a provider (sandbox, filesystem, web, LLM, tools, session) that
can break the host. The panel therefore tells the user to restart DSH as soon as
possible, and there is no revert after staging: the record can only be dropped
while it is still queued (or stale). The previous write-now model armed installs
without user control; this one keeps the arming behind an explicit action.

The profile patch file is never written. Local artifacts are not copied; the
queued target must still exist when staged.

## Flow

```
safe_install
  ├─ approval
  ├─ parse target, allowlist, validate local artifacts
  └─ entry pending + journal         (profile untouched)
panel Stage / Stage all  (user action; no Agent tool)
  ├─ approval
  ├─ profile lock, snapshot, pnpm add, save the dependency
  ├─ append the bundle row for a new bundle
  └─ entry restart-required + journal
next recomposition (restart or another bundle change)
  ├─ may load the staged code before the restart (armed)
panel read (status route)
  ├─ HMR freshness gate: commit only if the loaded module matches disk
next start
  ├─ startup verification for entries staged before this process
  └─ verified (committed) | failed
drop: pending or stale only, never a profile write
```

## State machine

```
safe_install ──→ pending ──(stage)──→ restart-required ──(next start)──→ verified (committed)
                    │                        │
                    │                        ├──(version moved)──→ stale ──(drop)──→ removed
                    └──(drop)──→ removed     └──(checks fail)──→ failed
```

Verification never mutates the composition. Per entry it reads the installed
version and files, the manager's `installed/enabled/error` fields, and
membership in `profileContext.startedBundles`. An entry whose dependency was
removed outside the installer is recorded as dropped.

The status route may also commit a `restart-required` entry after a
recomposition, but only behind an HMR freshness gate: `listBundles()` reads the
profile from disk, so matching files alone do not prove the running module was
replaced. The gate asks HMR for the loaded module URLs under the profile and
commits only when none of that bundle's modules is stale. Without HMR evidence,
the entry waits for the next start.

## Data layout

```
<profile>/.safe-install/
  pending.json       entries: state, target, package, actor, reason
  journal.jsonl      append-only: queue / stage / drop / verify
  apply-backups/<n>/ transient profile files captured for one apply batch
<profile>/package.json.lock    same writer lock the Harness manager takes
```

## Safety properties

- **Approval for tools**: agent tools go through `ctx.approval.request`; with no
  approval channel only a `danger-full-access` session proceeds. Panel actions
  are a direct user gesture (loopback + same-origin POST) and are not asked for
  approval again.
- **Queue writes only**: `safe_install` never touches the profile; only the
  explicit stage action does.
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
- Panel rows: `pending` shows **Stage** and **Drop**; the header has **Stage
  all (n)**. `restart-required` shows "Staged — restart DSH as soon as possible;
  the next recomposition may break DSH." `failed` and `stale` show the reason
  and **Drop**. Verified entries leave the panel.
- The status feed is read-only; stage/stage-all/drop are same-origin POSTs and
  the same actions are the `safe_*` tools. SSE pushes a refresh after each
  action and after verification.

## Test plan and what was run

- Unit: target parsing, manifest problems, update-vs-new mode, queue/stage/drop
  (`npm test`).
- Apply drill with a stand-in package manager: staging writes the dependency and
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
