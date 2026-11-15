# Deferred install: what is safe to write, and how to stage

Status: design note. Supersedes the "write now, activate on recomposition"
model; the live experiment showed that any write into the profile arms the next
recomposition, and a provider swap then deadlocks the host.

## 1. What can be written while the host runs

The host reads a small set of inputs to build its composition, and HMR watches a
subset of them. A write is safe only if it is outside every input the running
host can re-read or re-import.

Safe now, no effect on the running host:

- `<profile>/.safe-install/**` — queue, journal, artifact copies, staging tree.
- Resolving, downloading and validating an artifact.
- `pnpm` work inside a staging directory, and warming the shared pnpm store.
- Approvals, SSE notices, panel state.
- Session storage (never touched by the installer anyway).

Not safe, deferred until the host is stopped:

- `dsh.profile.bundles` — watched; appending or removing a row can recompose
  immediately.
- The profile and `$DSH_HOME` patch files (`cordis.patch.yml`) — watched.
- Package code under `<profile>/node_modules/<bundle>` — not watched
  immediately, but a later recomposition re-imports changed module files. This
  is how a staged provider swap activates and deadlocks.
- `package.json` `dependencies`, `pnpm-lock.yaml`, `pnpm-workspace.yaml` —
  dependency-only edits do not recompose today, but they are part of the
  composition's source of truth and must match `node_modules`. Deferring them
  keeps one writer and one state.

`plugin_manager.listBundles()` reads the profile from disk, so it can never prove
what the running process has loaded. No live check can close that gap; the fix
is not to create the divergence.

## 2. Staging layout

```
<profile>/.safe-install/
  pending.json                 entries, state staged / restart-required / ...
  journal.jsonl                append-only
  artifacts/<id>/              immutable artifact copy
  staging/<id>/
    plan.json                  target, name, version, mode, previous, hashes
    profile/                   scratch clone: package.json, pnpm-workspace.yaml,
                               .npmrc, pnpm-lock.yaml (copied, not linked)
    node_modules/              scratch install, for validation only
```

Staging steps, all outside the live profile:

1. Parse and validate the target (existing `parseTarget`, manifest/export checks).
2. Copy the artifact into `artifacts/<id>/`; hash it.
3. Build `staging/<id>/profile` from the live manifest, workspace file and npmrc.
4. Run the profile's package manager there (`pnpm add <artifact>`), with the
   same store and linker config; inspect the installed package.
5. Record `plan.json`: name, version, mode (`new`/`update`), previous spec and
   version, artifact hash, expected exports, journal entry.
6. Queue the entry as `staged`. Nothing outside `.safe-install` changed.

Registry and git targets are resolved and downloaded here; the store is warmed
so activation does not need the network.

## 3. Activation, with the host stopped

A separate process applies staged entries before the host starts. It uses the
same installer code:

1. Take the profile lock; refuse if a host is running.
2. Snapshot `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
   `cordis.patch.yml` (the existing `apply-backups` transaction).
3. For each staged entry, oldest first:
   - `pnpm add <artifact>` in the live profile (`--prefer-offline`; the store is
     warm), save the exact spec;
   - append the bundle row for a new bundle;
   - inspect the installed version and exports;
   - mark the entry `activated` in the journal and in `pending.json`.
4. Delete the staging tree; keep the artifact until the entry is committed.

A failure restores the snapshot, leaves the entry `staged`, and records the
error; the host still starts on the previous profile (fail open).

Activation is a normal install; its only special property is *when* it runs.
Copying a staged `node_modules` into the live profile is deliberately not done:
pnpm's virtual store and symlinks make a subtree copy unsound.

## 4. Where the pre-boot step runs

The plugin cannot do this: the host is already composing. Options:

- **Launcher wrapper (recommended, no DSH change).** The desktop entry runs
  `safe-install-apply --profile <dir>` and then execs the app. Transparent to
  the user; the helper can live in `$DSH_HOME/bin`.
- **Electron shell hook (best UX).** The shell runs the same step between
  `shutdown-complete` and the next host spawn. Requires a shell change.
- **systemd user unit** on app exit. Works, but couples to the desktop file.

Until one is chosen, `safe_install` is staging-only and a staged entry does not
activate.

## 5. Queue, tools, UI

- New state `staged`: artifact ready, profile untouched.
- `safe_install` returns `staged`; the next step is "quit DSH and relaunch".
- `safe_revert` on a staged entry deletes the staging tree and the entry; no
  profile write.
- After activation the entry becomes `restart-required` and the normal startup
  verification commits or fails it.
- Panel: "Staged — applies before the next start", dot like a pending install.
- No live verification is needed; a staged entry has no disk/live divergence.

## 6. Guard and migration

- Staged entries cannot arm a recomposition, so using `plugin_manager` while
  one exists is harmless for the staged artifact.
- Existing `restart-required` entries are already armed (their files are in the
  profile). On the first start with this design, treat them as legacy: verify at
  startup as today; do not try to un-write them.
- Recommend one restart after upgrading to clear legacy armed entries.

## 7. Open decisions

- Which pre-boot point: launcher wrapper, Electron shell hook, or systemd.
- Whether leaf bundles (no services) may take a fast path and install live
  anyway. The current answer is no: uniform staging is simpler and the cost is
  one relaunch.
- Artifact retention: keep until the entry commits (for revert), then GC.
- Windows/macOS launcher equivalents.
