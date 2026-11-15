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

## Flow

```
safe_install
  ├─ approval
  ├─ parse target, allowlist, validate local artifacts
  └─ queue entry (pending) + journal; profile untouched
pending entry persists across restarts
safe_apply / panel Apply
  ├─ approval
  ├─ profile lock + capture profile files (transient backup)
  ├─ for each pending entry: pnpm add, inspect, append a new bundle row
  ├─ entry applied + journal
  └─ failure: restore the captured files; entries stay pending
safe_drop / panel Drop
  └─ pending only: remove the entry; nothing was installed
next start
  ├─ startup verification for entries applied before this process
  └─ verified | failed
```

## State machine

```
pending ──(apply)──→ applied ──(next start)──→ verified | failed
   └──(drop)──→ dropped

applied and failed entries cannot be dropped; pending entries survive restarts.
```

`verify()` never mutates the composition. Per applied entry it reads the
installed version and files, the manager's `installed/enabled/error` fields, and
membership in `profileContext.startedBundles`.

Entries applied **after** this host process started belong to the next start;
verification skips them. Without that guard, an apply that reloads the plugin
would be judged by a process that never started the new bundle.

## Data layout

```
<profile>/.safe-install/
  pending.json       entries: state (pending|applied|verified|failed|dropped),
                     target, package, actor, reason, attempts
  journal.jsonl      append-only: stage / apply / drop / verify / refusals
  apply-backups/<n>/ transient profile files captured for one apply batch
<profile>/package.json.lock    same writer lock the Harness manager takes
```

No long-lived package backups: dropping only happens before anything is
installed, so there is nothing to restore.

## Safety properties

- **Approval first**: every tool and panel action goes through
  `ctx.approval.request`; with no approval channel only a `danger-full-access`
  session proceeds.
- **Staging is inert**: `safe_install` validates and queues; it writes nothing
  the host reads.
- **Apply is the only writer**: one lock, profile files captured first and
  restored on any failure in the batch.
- **Applied is immutable**: no drop after apply; only the next start verifies.
- **Allowlist**: local sources resolve under `config.allowedRoots`.
- **No session writes**, no patch edits, no registry management.

## UI

- A **Pending installs** row in the left sidebar (`sidebar.panellist`) whose
  icon carries a dot while the queue has work (red on verification failure).
- The panel (`main`, key = the row id) lists entries: pending → **Apply** /
  **Drop**; applied → "restart to finish"; failed → the problem list.
- The status feed is read-only; apply and drop are same-origin POSTs (loopback +
  `Origin` host equals `Host`), and the same actions exist as the `safe_apply`
  and `safe_drop` tools. The session link opens the session that queued an
  entry.

Not built: a diff preview, a journal view, and a quit/relaunch hook (the shell
exposes none).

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
