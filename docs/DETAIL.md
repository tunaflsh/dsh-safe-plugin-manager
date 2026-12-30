# Safe plugin manager

Patches `plugin_manager install_bundle` so the profile write and the HMR
recomposition are separated, and shows the result in a read-only panel.

## What happens on a call

1. `plugin_manager install_bundle` approves the operation as usual.
2. The patched method waits for any previous activation.
3. The installer runs pnpm and saves the dependency. The internal entry becomes
   `selecting`, without a bundle row.
4. The tool call returns. A host task takes the profile lock, appends the bundle
   row, and runs `hmr.runExclusive(() => hmr.reconcileProfile())`.
5. `remove_bundle`, `set_bundle`, `set_plugin`, `set_version_exemption` and
   `updateBundle` wait for that activation.
6. After reconciliation, HMR-fresh entries become `live`. Confirmation compares
   the modules the bundle's active rows load, including linked package targets.
7. The next start verifies and commits the entry.

## Target forms

Same grammar as `plugin_manager install_bundle`. `link:` and `portal:` name an
absolute local path; `workspace:` is passed to pnpm, which decides whether the
profile resolves it. Local paths must be under `allowedRoots`.

## Panel

Display-only rows:

- `Pending` — profile written; recomposition not confirmed.
- A confirmed install leaves the panel; a disabled install (`enabled:false`)
  leaves no record.
- red error — `failed` or version-mismatch `stale`.

No buttons; no POST routes.

## Limits

- No revert after staging.
- `registry:` is forwarded to pnpm; `enabled: false` installs without selecting.
- Build-script approvals are supported; `approvedBuilds` writes the exact
  pending keys to the profile's `pnpm-workspace.yaml`.
- The patch is DSH-internal and may need updating with DSH.
