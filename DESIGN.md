# Design — restart-scoped installs

Status: implemented, 2026-11-14. Companion to
[DESIGN-REQUIREMENTS.md](DESIGN-REQUIREMENTS.md) and
[PLUGIN-CANDIDATES.md](PLUGIN-CANDIDATES.md).

## What this is, and what it is not

An additional install path for plugins whose activation needs a restart — a
local build, a repacked artifact, or a version swap. It is not a replacement for
`plugin_manager`: registry browsing, version listing, build-script approval,
enable/disable and removal stay there. This plugin adds two Agent tools
(`safe_install`, `safe_cancel`) and one sidebar row. There is no CLI.

## The watched-files policy

The install writes three things, with different rules:

| Write | Live DSH | Why |
|---|---|---|
| dependency + lockfile + `node_modules` | allowed | HMR recomposes only when the **ordered** `dsh.profile.bundles` list or a patch file changes; dependency-only manifest changes do not trigger a reload |
| new row in `dsh.profile.bundles` | allowed, appended after the package is on disk | the one composition change; it may start the new bundle live, and the marker still says "restart to finish" because the installed module generation only becomes current after a restart |
| `cordis.patch.yml` | never | user policy, not installer state |

Evidence for the middle rule: the installed HMR README ("manifest notifications
reload only when the ordered `dsh.profile.bundles` list changes") and
plugin-manager README ("Dependency-only changes do not trigger configuration
reloads"), plus the deployment's own 2026-11-14 live operation
(`.plugin-manager/logs/operation-gZ3yXk/pnpm.log`, remove `0.0.15-alpha.0`,
add `0.0.14`, 1.2 s) which completed while the app kept the old pair in memory.

**Trade-off, stated plainly:** because no out-of-host step exists, a brand-new
bundle row is written while DSH runs. That can make HMR load the bundle
immediately; the card still asks for a restart. An *update* to an
already-selected bundle never changes the selection, so it triggers no
recomposition at all. This is the price of "plugin only, no CLI".

## Deferred activation

The write-now model below armed every pending install: any later recomposition
re-imported the changed module files and, for a provider, deadlocked the host.
The replacement is staged: nothing outside `.safe-install` is written while the
host runs, and a pre-boot step applies the plan with the host stopped. The
classification of safe vs deferred writes and the staging layout are in
[`docs/STAGING.md`](docs/STAGING.md).

## Flow

```
safe_install
  ├─ approval
  ├─ a queued entry for the same package is overwritten in place (one entry)
  ├─ parse target, allowlist, validate local artifacts
  ├─ pnpm add, save the dependency, append a new bundle row
  ├─ record the previous spec/version and copy a local artifact when this is an update
  └─ entry restart-required + journal
next recomposition (restart or another bundle change)
  ├─ the new bundle row is loaded with the installed files
panel read (status route)
  ├─ HMR freshness gate: the loaded module under the profile must match disk
  └─ only then live verification may commit the entry
next start
  ├─ startup verification for entries installed before this process
  └─ verified | failed
safe_revert / panel Revert
  ├─ new bundle: remove the row, the dependency and the package
  └─ update: reinstall the recorded previous version (live unchanged, no restart)
```

## State machine

```
install ──→ restart-required ──(next start)──→ verified (committed, removed)
                     │
                     ├──(version moved)──→ stale ──(drop)──→ removed
                     ├──(checks fail)──→ failed
                     └──(revert)──→ reverted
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
  pending.json       entries: state, target, package, previous, actor, reason
  journal.jsonl      append-only: stage / install / revert / verify / refusals
  apply-backups/<n>/ transient profile files captured for one install batch
  artifacts/<id>/    local artifacts copied so an update can be reverted;
                     pruned on revert and at startup for entries gone from the queue
<profile>/package.json.lock    same writer lock the Harness manager takes
```

## Safety properties

- **Approval first**: every tool and panel action goes through
  `ctx.approval.request`; with no approval channel only a `danger-full-access`
  session proceeds.
- **One writer**: an install/revert takes the profile lock and captures the
  profile files first, restoring them when the package manager fails.
- **Force only for a re-pack**: `--force` is passed only when the recorded spec
  is unchanged, so a repacked same-version artifact is re-copied while an
  ordinary update does not force pnpm to redo its tree.
- **Revert is a reinstall, not a snapshot restore**: a new bundle is removed; an
  update reinstalls the recorded previous spec (or its copied artifact), so
  later unrelated changes survive.
- **Linked packages are not updated**: an update whose current dependency is a
  `link:` fails before the package manager runs.
- **Drift is refused**: a revert whose dependency no longer matches what the
  install wrote stops before changing anything; a failed revert restores the
  captured files.
- **Allowlist**: local sources resolve under `config.allowedRoots`.
- **No session writes**, no patch edits, no registry management.

## UI

- A **Pending installs** row in the left sidebar (`sidebar.panellist`) whose
  icon carries a dot while an entry is `restart-required` or `failed`.
- The panel (`main`, key = the row id) lists entries still awaiting a restart
  (`restart-required`) or failing verification (`failed`); verified entries are
  removed from the queue. Pending/failed entries have **Revert**; a stale entry
  has **Drop**, which only removes the queue record.
- The status feed is read-only; revert is a same-origin POST (loopback +
  `Origin` host equals `Host`), and the same action is `safe_revert`. The
  session link shows the live title from `ctx.sessions`/`ctx.sessionTitle`, or the
  short session id when the session is no longer in memory.

Not built: a diff preview and a journal view.

## Test plan and what was run

- Unit: target parsing, manifest problems,
  update-vs-new mode (`npm test`).
- Temp-profile drill with the real package manager: stage leaves the profile
  untouched; dropping a pending entry removes it; apply writes the dependency
  and appends the bundle row; dropping an applied entry is refused.
- Real-instance drill (`DSH_HOME=/tmp/...`, `dsh spi --port 0`): earlier cut
  staged a fixture, the route returned its state, a restart produced `verified`
  with no problems, and the queue action removed the fixture. The stage/apply
  split was verified in the temp-profile drill above.
- pnpm runs as a child of the Host, not of the agent sandbox, so it uses the
  normal runtime directory. The drill that was started from a sandboxed shell
  exported a writable `XDG_RUNTIME_DIR` for the test process only; the plugin
  does not set one.
- Not verified: visual rendering of the card in a browser (no browser control in
  this session); the client module is present in the boot graph and its route
  answers.
- Live profile: untouched by these tests.
