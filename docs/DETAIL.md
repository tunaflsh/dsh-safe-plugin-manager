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
6. A new bundle is appended to `dsh.profile.bundles`; a marker records
   `restart-required`, plus the package, version, actor and backup.

## The sidebar entry and cancel

- A **Restart queue** row in the left sidebar shows a yellow dot until the next
  start.
- **Restart**: the plugin verifies the installed version, the bundle state and the
  bundles this process started with, then records `verified` or `failed`.
- **Cancel** on the panel restores the exact files, package directory and
  previous selection from the backup; the POST is accepted only from this
  application's own origin. The Agent can do the same with
  `install_restart_plugin` `action: "cancel"`. For an update no bundle row
  changes, so a cancel replaces files only.

## Limits

- The ordered bundle selection is the only composition field touched, and only to
  append a new bundle — which can start it live through HMR even though the card
  still asks for a restart.
- Install scripts are skipped unless `runScripts: true`; some native packages do
  not work until their scripts run.
- Verification runs after this plugin loads; a host that cannot start keeps the
  marker and the dot, and cancel is the recovery.
- Several installs can queue; each has its own backup and per-item cancel.
- The plugin does not restart DSH, edit session data, or manage registry versions.
