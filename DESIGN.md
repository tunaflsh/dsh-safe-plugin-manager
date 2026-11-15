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
2. It calls `install()`, which releases the profile lock after writing.
3. It schedules a task: `hmr.runExclusive(() => hmr.reconcileProfile())`.
4. `removeBundle`, `setBundleEnabled` and `setPluginEnabled` await the same
   activation chain before delegating to the original methods.
5. After reconciliation, `refreshLive()` promotes entries whose loaded modules
   HMR reports fresh.

A patch-only bundle such as `@morlay/sandbox-profile` has no module of its own; its
provider code is in a dependency such as `@morlay/dsh-sandbox-local`. Live
confirmation therefore falls back to the bundle's dependency modules. Without
that fallback a successfully reloaded provider would stay `Staged` forever.

## States

```
plugin_manager install_bundle
  → installed
  → restart-required (select inside HMR's exclusive slot)
  → live        (fresh modules; committed at next start)
  → verified    (next start, removed)
  → failed / stale (visible until repaired)
```

`pending` is legacy data from older versions; the current path does not create
it.

## Panel

Read-only rows: `Queued`, `Staged`, `Live`, or the verification/version error in
red. No buttons, no POST routes. SSE refreshes the list after an activation.

## Safety properties

- Only `stage()` writes the profile, under `package.json.lock`.
- The recomposition runs outside the install call, so it cannot wait on the
  profile lock held by `plugin_manager`.
- Mutating manager calls are serialized behind the activation.
- A failed install restores the captured profile files.
- `link:` updates are refused.
- Local targets resolve under `allowedRoots`.
- `registry:` is forwarded to pnpm; `enabled: false` installs without selecting.
- Build-script approvals are refused because the safe path cannot record them.

## Limitations

- The service patch is DSH-internal and can break on upgrade.
- `install_bundle` no longer emits the manager's install-progress events.
- A failed activation leaves the record `restart-required`; a restart commits it.
- No revert; repair with `plugin_manager remove_bundle` or the profile by hand.
