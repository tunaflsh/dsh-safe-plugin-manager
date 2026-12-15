# Design — safe plugin_manager installs

Status: implemented, 2026-11-15.

## What this is

A host-side patch around `plugin_manager install_bundle`. DSH installs a bundle
while holding `package.json.lock` and recomposing inside the tool call. If the
bundle changes a provider (sandbox, filesystem, web, LLM, tools, session), that
recomposition can deadlock against the active session.

This plugin changes only that boundary:

- `install_bundle` is staged through this plugin's installer: pnpm, dependency,
  bundle row, `restart-required` record.
- The tool call returns without reconciling.
- A host-side task then runs `hmr.reconcileProfile()` outside the call.
- Mutating manager calls wait for that activation.
- The panel is read-only status.

There are no Agent tools and no panel actions.

## Installer

`lib/installer.js` keeps the queue/stage split for internal use:

- `queue()` records a target and writes nothing.
- `stage()` runs the package manager and writes the dependency.
- `select()` appends the bundle row and marks the entry `restart-required`.
- `install()` is `queue()` + `stage()`.
- `drop()` discards legacy/failed/stale records; it is not exposed.
- `verify()` reads installed state, manager fields, `startedBundles` and
  runtime problems.

## Activation

1. The patched `installBundle` awaits any previous activation.
2. It calls `install()` with `select:false`; the entry becomes `installed`.
3. It schedules a task that takes the profile lock, calls `selectUnlocked()`
   (appends the row) and then `hmr.runExclusive(() => hmr.reconcileProfile())`.
4. `installBundle`, `removeBundle`, `setBundleEnabled`, `setPluginEnabled`,
   `setVersionExemption` and `updateBundle` share one mutation queue; inner
   `updateBundle` calls re-enter through AsyncLocalStorage.
5. After reconciliation, `refreshLive()` confirms entries whose loaded modules
   HMR reports fresh and removes the confirmed records. It compares the modules
   the bundle's active rows load, including linked package targets; when those
   rows cannot be resolved it falls back to the installed package files. An
   activation that exceeds `activationTimeoutMs` records `failed` but keeps the
   mutation queue closed until DSH restarts.

A patch-only bundle such as `@morlay/sandbox-profile` has no module of its own; its
provider code is in a dependency such as `@morlay/dsh-sandbox-local`. Confirmation
therefore falls back to the bundle's dependency modules. Without that fallback a
successfully reloaded provider would stay pending forever.

## States

```
plugin_manager install_bundle
  → selecting   (internal; no bundle row)
  → restart-required (select inside HMR's exclusive slot)
  → verified    (confirmed; removed from the panel)
  → failed / stale (visible until repaired)
```

`pending` is legacy data from older versions and is dropped at startup. The
internal `selecting` state is never shown; a confirmed install leaves the panel.

## Panel

Read-only rows: `Pending` or the verification/version error in red. No buttons, no POST routes. SSE refreshes the list after an activation.

## Safety properties

- `stage()` and `selectUnlocked()` write the profile under `package.json.lock`.
- The recomposition runs outside the install call, so it cannot wait on the
  profile lock held by `plugin_manager`.
- Mutating manager calls are serialized behind the activation.
- A failed install restores the captured profile files.
- `link:` and `portal:` updates are allowed; they keep pointing at mutable host
  code, which the model-facing install notes call out as a warning.
- Local targets resolve under `allowedRoots`.
- `registry:` is forwarded to pnpm; `enabled: false` installs without selecting.
- Build-script approvals mirror `@deepseek-ai/dsh-plugin-manager`:
  `pendingBuilds` from a failed run is recorded in the profile's
  `pnpm-workspace.yaml` `allowBuilds` mapping, `approvedBuilds` persists
  `true` for the exact pending keys, and a stale name refuses the call. That
  file is not rolled back with `package.json`/`pnpm-lock.yaml`, so a recorded
  decision survives the failed run. The run leaves build decisions to pnpm's
  `allowBuilds` policy (no `--ignore-scripts`); `runScripts: true` passes
  pnpm's allow-all switch.

## Limitations

- The service patch is DSH-internal and can break on upgrade.
- A failed activation records `failed`; a timeout leaves the mutation queue
  closed until restart.
- No revert; repair with `plugin_manager remove_bundle` or the profile by hand.
- The approval writer edits a block-style `allowBuilds` mapping; flow-style
  mappings other than `{}` and nested values are refused (the core uses the
  `yaml` package, which this plugin cannot import).
