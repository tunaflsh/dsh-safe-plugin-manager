# Safe plugin manager

Patches `plugin_manager install_bundle` so the profile write and the HMR
recomposition are separated, and shows the result in a read-only panel.

## What happens on a call

1. `plugin_manager install_bundle` approves the operation as usual.
2. The patched method waits for any previous activation.
3. The installer runs pnpm and saves the dependency. The entry becomes
   `installed`, without a bundle row.
4. The tool call returns. A host task takes the profile lock, appends the bundle
   row, and runs `hmr.runExclusive(() => hmr.reconcileProfile())`.
5. `remove_bundle`, `set_bundle`, `set_plugin`, `set_version_exemption` and
   `updateBundle` wait for that activation.
6. After reconciliation, HMR-fresh entries become `live`. Patch-only bundles are
   confirmed through their dependency modules.
7. The next start verifies and commits the entry.

## Target forms

Same grammar as `plugin_manager install_bundle`; `link:`, `portal:` and
`workspace:` are refused. Local paths must be under `allowedRoots`.

## Panel

Display-only rows:

- `Installed (disabled)` — package written without a bundle row.
- `Pending` — profile written; recomposition not confirmed.
- `Installed` — recomposition confirmed.
- `Live` — loaded modules are fresh.
- red error — `failed` or version-mismatch `stale`.

No buttons; no POST routes.

## Limits

- No revert after staging.
- `registry:` is forwarded to pnpm; `enabled: false` installs without selecting.
- Build-script approvals are refused.
- The manager's install-progress events are not emitted by the patched path.
- The patch is DSH-internal and may need updating with DSH.
