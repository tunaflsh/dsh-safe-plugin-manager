# Safe plugin manager

Installs a DSH plugin bundle that needs a restart — and only that.

`plugin_manager` is the right tool for ordinary installs. This plugin exists for the
case where live activation is the problem: a local build, an artifact you repacked,
or a version swap where the running process must keep its current code. It stages
the package and the manifest dependency, records what is pending, and leaves the
new bundle unselected until DSH is down.

## Sources

| Source | `target` | Notes |
|---|---|---|
| `local` | absolute path to a `.tgz` or a package directory | packed with `pnpm pack`; must be under `allowedRoots` |
| `npm` | `name@version` or a range/tag | resolved by the profile's package manager |
| `github` | `github:owner/repo#ref` or a GitHub HTTPS URL | pinned refs only in practice |

`link:` and `portal:` sources are refused on purpose — a linked package keeps its
modules live and defeats the restart boundary.

## What happens on a call

1. Approval is requested; without a grant nothing runs.
2. The artifact is validated (bundle declaration, exports entry, no `workspace:`
   specs, patch files present).
3. `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `cordis.patch.yml` and
   the installed package directory are backed up under
   `.safe-install/backups/<id>/`.
4. The package manager runs **dependency-only**: the new or replaced dependency
   lands, the ordered `dsh.profile.bundles` list does not change. HMR does not
   recompose for dependency-only manifest changes, so a live DSH keeps running.
5. The installed package is inspected. On any problem the backup is restored and
   the call fails with the reason.
6. A marker records `staged` (new bundle) or `restart-required` (existing bundle),
   plus the package, version, actor and backup.

## Activation and rollback

- **Existing bundle**: restart DSH. The next start loads the installed files and
  the plugin verifies the result.
- **New bundle**: quit DSH, run `dsh-safe-install activate --profile <dir>`, then
  start DSH. Activation refuses while the recorded host pid is alive.
- **Rollback**: quit DSH, run `dsh-safe-install rollback --profile <dir>`. It
  restores the exact files and package directory from the backup, with or without
  this plugin loading.

## Limits

- The ordered bundle selection is the only composition field touched, and only by
  `activate`.
- Install scripts are skipped unless `runScripts: true`; some native packages do
  not work until their scripts run.
- Verification runs after this plugin loads; a host that cannot start leaves the
  marker in `activated`, and rollback is the recovery.
- One pending install per profile.
- The plugin does not restart DSH, edit session data, or manage registry versions.
