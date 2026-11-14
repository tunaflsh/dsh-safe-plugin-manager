# Design — restart-scoped installs

Status: implementation plan, 2026-11-14. Companion to
[DESIGN-REQUIREMENTS.md](DESIGN-REQUIREMENTS.md) and
[PLUGIN-CANDIDATES.md](PLUGIN-CANDIDATES.md).

## What this is, and what it is not

An **additional** install path for plugins whose activation needs a restart — a
local build, a repacked artifact, or a version swap. It is not a replacement for
`plugin_manager`: registry browsing, version listing, build-script approval,
enable/disable and removal stay there. This plugin adds one Agent tool and one
CLI, both scoped to "stage now, activate on restart".

## Relaxing the watched-files rule

The earlier draft forbade writing watched files while HMR ran. That was too
broad. The install now has three write classes, with different rules:

| Write | Live DSH | Why |
|---|---|---|
| dependency + lockfile + `node_modules` | allowed | HMR recomposes only when the **ordered** `dsh.profile.bundles` list or a patch file changes; dependency-only manifest changes do not trigger a reload |
| ordered `dsh.profile.bundles` (new bundle) | deferred to activation | this is the composition change that republished the running composition and is the deadlock surface |
| `cordis.patch.yml` | never | user policy, not installer state |

Evidence for the middle row comes from the installed HMR README ("manifest
notifications reload only when the ordered `dsh.profile.bundles` list changes";
"dependency-only manifest changes" do not recompose) and the plugin-manager README
("Dependency-only changes do not trigger configuration reloads"). The deployment's
own history matches it: the 2026-11-14 live operation
(`.plugin-manager/logs/operation-gZ3yXk/pnpm.log`, remove `0.0.15-alpha.0`, add
`0.0.14`, 1.2 s) completed while the app kept the old pair in memory, and the
hostPid session recorded a live delta install with "The app didn't die".

So "install without touching live DSH" holds for the artifact and the dependency.
The one thing that cannot happen live is selecting a new bundle row; that edit is
applied by `activate` with the host down.

## Flows

**Update an existing bundle** (bundle already in `dsh.profile.bundles`):
`tool → validate → snapshot → pnpm add → inspect → marker restart-required → user
restarts → startup verification`.

**New bundle**:
`tool → validate → snapshot → pnpm add → inspect → marker staged → user quits DSH →
dsh-safe-install activate → selection gains the row → user starts DSH → startup
verification`.

**Rollback** (any state): `quit → dsh-safe-install rollback → files and package
restored from the backup → marker rolled-back`.

## State machine

```
stage()            activate()             verify() (on next start)
  ├─ new      staged ─────────→ activated ─────────→ verified | failed
  └─ update   restart-required ─────────────────────→ verified | failed
any state ── rollback() ──→ rolled-back
```

`verify()` never mutates composition. It checks the installed version and files,
the bundle's `installed/enabled/error` fields from the manager, and membership in
`profileContext.startedBundles`, then records `verified` or `failed` with the
problem list.

## Data layout

```
<profile>/.safe-install/
  pending.json       marker: state, package, source, activation, backup, attempts
  journal.jsonl      append-only: stage / activate / rollback / verify / refusals
  backups/<id>/      package.json, pnpm-lock.yaml, pnpm-workspace.yaml,
                     cordis.patch.yml, installed/ (the replaced package tree)
  host.json          pid + start time of the running host (activation guard)
<profile>/package.json.lock    same writer lock the Harness manager takes
```

`pending.json` is the only truth; the CLI and the startup verification both read
it. One pending install per profile.

## Safety properties

- **Approval first**: `ctx.approval.request` must return `allowed-once`, or the
  call is refused. With no approval channel, only a `danger-full-access` session
  may proceed.
- **Allowlist**: local sources must resolve under `config.allowedRoots`
  (default `$HOME`; tighten to your artifact directory).
- **Atomic writes**: marker, manifest and backups go through temp-file + rename;
  the manifest lock is `<profile>/package.json.lock`, the same sibling the
  manager's `withFileLock` uses.
- **Failure restores**: a pnpm failure or an unusable package restores the
  snapshot before the call returns.
- **Drift refusal**: activation compares the manifest hash recorded at staging and
  refuses if it changed.
- **No live composition change**: the tool never writes the bundle selection; the
  only writer is `activate`, gated on a dead host pid.
- **No session writes**: nothing under the session directories.
- **Restart marker survives**: the marker is durable, so a crash between stage and
  start leaves a recoverable record.

## Component split

- `index.js` — host plugin: the Agent tool, approval gate, startup verification,
  host pid record.
- `lib/spec.js` — pure classification/validation, unit-tested.
- `lib/installer.js` — plan/stage/activate/rollback/verify/status.
- `lib/cli.js` + `bin/dsh-safe-install.mjs` — the out-of-host path; imports nothing
  from DSH, so it works when the plugin cannot load.

## UI features to add (not implemented in this cut)

Host-only today; the Plugin Manager row and the detail page describe it. The
useful surfaces, in order:

1. **Pending card** in the Plugins page: package, version, source, "restart
   required" or "activation pending", and one button per action (activate is only
   enabled while the host is down; rollback always). Until then the same actions
   are copyable CLI commands.
2. **Restart banner** next to the host update chip: "1 plugin install is staged —
   activate before the next start" with a copy button for the exact
   `dsh-safe-install activate --profile …` line.
3. **Plan preview**: the `dryRun` result rendered as a diff — dependency change,
   bundle row added or not, artifact hash, target profile.
4. **Activation helper**: a "activate on next quit" detached watcher that waits
   for the recorded host pid to exit, applies activation, and writes the journal
   entry. This turns quit → start into a single user action without touching the
   running host.
5. **Rollback drawer**: backup list with timestamps and hashes, one click, and the
   restored-state summary.
6. **Journal view**: append-only stage/activate/rollback/verify entries with actor
   (tool/session), redacted, downloadable.
7. **Allowlist editor** in Settings: the roots local sources may come from, with
   the current effective list and a validation probe.
8. **Failure state**: when verification fails, the bundle row shows "installed,
   not activated" or "load error" with the exact rollback command, never a silent
   skip.
9. **Source picker** for the tool path: tarball file chooser, directory chooser,
   npm spec field, GitHub shorthand field — all validated before staging.

The MVP keeps the surface to the tool result plus the CLI, because a broken
composition must be recoverable without any UI loading.

## Test plan

- Unit: source classification, GitHub normalization, bundle/manifest problems,
  mode/activation decisions.
- Integration in a disposable `DSH_HOME`: stage a local tarball into a copied
  profile, assert the bundle list is untouched, activate, assert it is appended
  once, roll back, assert byte-identical files and package tree.
- Live drill: install this plugin's own update through the tool while DSH runs,
  restart, confirm verification and that no recomposition happened.
- `<TMP>` and a throwaway profile only; never the live profile in tests.
