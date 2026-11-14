# Design — restart-scoped installs

Status: implemented, 2026-11-14. Companion to
[DESIGN-REQUIREMENTS.md](DESIGN-REQUIREMENTS.md) and
[PLUGIN-CANDIDATES.md](PLUGIN-CANDIDATES.md).

## What this is, and what it is not

An additional install path for plugins whose activation needs a restart — a
local build, a repacked artifact, or a version swap. It is not a replacement for
`plugin_manager`: registry browsing, version listing, build-script approval,
enable/disable and removal stay there. This plugin adds one Agent tool and one
sidebar row. There is no CLI: everything is either the tool or the sidebar panel.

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

## Flow

```
tool call
  ├─ approval (allowed-once, or danger-full-access session)
  ├─ classify + allowlist + validate target
  ├─ snapshot profile files and the installed package
  ├─ pnpm add (dependency-only; scripts off by default)
  ├─ inspect the installed package (bundle patch, exports, workspace/link specs)
  ├─ if the bundle is new: append it to dsh.profile.bundles
  ├─ marker restart-required + journal
  └─ return "restart to finish"
next start
  ├─ plugin loads
  ├─ startup verification: installed version, bundle state, started bundles
  └─ marker verified | failed
card
  └─ shows while restart-required; cancel (tool) restores the snapshot
```

## State machine

```
install ──→ restart-required ──(next start, checks pass)──→ verified
                     │
                     ├──(checks fail)──→ failed   (re-checked next start)
                     └──(tool: cancel)──→ cancelled
```

`verify()` walks every entry that was pending before this process started and
never mutates the composition. Per entry it reads the installed version and
files, the manager's `installed/enabled/error` fields, and membership in
`profileContext.startedBundles`.

A marker created **after** this host process started belongs to the next start;
the startup verification skips it. Without that guard, a live install that
reloads the plugin would verify against a process that never started the new
bundle and wrongly mark it failed.

## Data layout

```
<profile>/.safe-install/
  pending.json       marker: state, package, source, backup, attempts
  journal.jsonl      append-only: install / cancel / verify / refusals
  backups/<id>/      package.json, pnpm-lock.yaml, pnpm-workspace.yaml,
                     cordis.patch.yml, installed/ (the replaced package tree)
<profile>/package.json.lock    same writer lock the Harness manager takes
```

Several installs can queue up; each entry keeps its own backup. A second
install of the same package is refused until the first is verified or rolled back.

## Safety properties

- **Approval first**: `ctx.approval.request` must return `allowed-once`; with no
  approval channel only a `danger-full-access` session proceeds.
- **Allowlist**: local sources resolve under `config.allowedRoots` (default
  `$HOME`; the deployment should narrow it).
- **Atomic writes**: marker, manifest and backups use temp-file + rename; the
  manifest lock is `<profile>/package.json.lock`, the same sibling the manager's
  `withFileLock` uses.
- **Failure restores**: a pnpm failure or an unusable package restores the
  snapshot before returning.
- **No session writes**, no patch edits, no registry management.

## UI

Shipped in this cut:

- A **Restart queue** row in the left sidebar (`sidebar.panellist`) whose icon
  carries a yellow dot only while an install is `restart-required`, and a panel
  (`main`, key = the row id) listing the queued packages.
- The row reads one read-only status route; the panel's Cancel posts to a
  same-origin, loopback-only route (`Origin` host must equal `Host`). The same
  cancel is the Agent tool's `cancel` action. The host reads the marker, never
  the session log.

Not yet built, in the order they would pay off: a plan diff in the card, a
verification-failed state with the problem list, a journal view, and an
"activate on next quit" helper if a future host exposes a quit hook. The current
cut deliberately stops at one tool, one card, one route pair.

## Test plan and what was run

- Unit: source classification, GitHub normalization, manifest problems,
  update-vs-new mode (`npm test`).
- Temp-profile drill with the real package manager: new bundle appends the row
  and leaves the rest untouched; update leaves the selection unchanged; cancel
  restores the dependency spec and the installed directory.
- Real-instance drill (`DSH_HOME=/tmp/...`, `dsh spi --port 0`): tool staged a
  fixture bundle, the card route returned `restart-required`, a restart produced
  `verified` with no problems, and the tool's cancel action restored the
  profile and removed the fixture.
- pnpm runs as a child of the Host, not of the agent sandbox, so it uses the
  normal runtime directory. The drill that was started from a sandboxed shell
  exported a writable `XDG_RUNTIME_DIR` for the test process only; the plugin
  does not set one.
- Not verified: visual rendering of the card in a browser (no browser control in
  this session); the client module is present in the boot graph and its route
  answers.
- Live profile: untouched by these tests.
