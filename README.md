# dsh-safe-plugin-manager

Patches `plugin_manager install_bundle` so a host-code install is written without
recomposing inside the tool call, then recomposes outside it and verifies the
result. The sidebar panel is read-only status.

This is not a separate install tool any more. Agents keep calling
`plugin_manager`; this plugin changes only the install path.

## How it works

1. `plugin_manager install_bundle` is routed through this plugin's installer:
   the package manager runs and the dependency is saved; the entry becomes
   `installed` without a bundle row.
2. The tool call returns. A host-side task then takes the profile lock, appends
   the bundle row, and runs `hmr.reconcileProfile()` outside the call, so a
   provider swap cannot deadlock against the install call.
3. Mutating `plugin_manager` calls (`install_bundle`, `remove_bundle`,
   `set_bundle`, `set_plugin`, `set_version_exemption`, `updateBundle`) are
   serialized behind that activation.
4. After the recomposition, the panel promotes entries to **Live** when HMR
   reports their loaded modules fresh. A patch-only bundle such as
   `@morlay/sandbox-profile` is confirmed through its dependency modules.
5. The next start verifies and commits staged/live entries. `installed` entries
   are intentionally left unselected; failure stays visible; a moved installed
   version becomes `stale`.

Queued entries are only legacy records from older versions; the current path
does not queue. The panel has no buttons.

## Target forms

`plugin_manager install_bundle` takes the same forms as before; only `link:`,
`portal:` and `workspace:` are refused.

| Form | Example |
|---|---|
| local path | `/home/me/artifacts/my-plugin-0.2.0.tgz`, `/home/me/src/my-plugin`, `file:/…` |
| registry | `my-plugin@0.2.0`, `@scope/my-plugin` |
| git | `github:owner/repo#<sha>`, `git@github.com:o/r.git`, a GitHub/GitLab HTTPS repository URL |
| tarball URL | `https://host/my-plugin-0.2.0.tgz` |

Local paths must be absolute and inside `allowedRoots`.

`registry:` is passed through to pnpm. `enabled: false` installs the package
without selecting its bundle row. Build-script approvals are refused because
the safe path cannot record them; use `config.runScripts` for a profile that
trusts them.

## Configuration

In the profile patch:

```yaml
- id: safe-plugin-manager
  config:
    allowedRoots:
      - /home/me/artifacts
    runScripts: false        # true runs package install scripts
    installTimeoutMs: 240000
```

`allowedRoots` defaults to `$HOME`; narrow it to the directory your artifacts
live in.

## The sidebar entry

A **Pending installs** row carries a dot while anything is queued, installed,
staged, failed or stale. The panel is display-only.

- `pending` — **Queued**; legacy record, nothing written.
- `restart-required` — **Staged**; the profile is written and the recomposition
  has not confirmed the running code yet. Restart DSH if it stays here.
- `live` — **Live**: HMR confirmed the loaded module, directly or through a
  patch-only bundle's dependencies.
- `failed` — the verification error in red.
- `installed` — **Installed (not selected)**; the package is present but its
  bundle row has not been selected yet.
- `stale` — the version-mismatch error in red.

“Live” means the module reloaded with no load error and the host kept
answering; it is not a guarantee that an in-flight call survived the
recomposition or that the installed code behaves correctly. If activation
stays stuck for longer than `activationTimeoutMs`, the entry fails and the
profile’s mutating manager calls stay closed until DSH restarts.

## Install this plugin

```sh
dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager
# or pack it first:
pnpm pack && dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager-0.1.0.tgz
```

Restart DSH and refresh the page for the sidebar row.

## Limits

- **No revert.** Once staged, the only way back is `plugin_manager` removal or a
  downgrade, or fixing the profile by hand.
- Updating a package installed as `link:` is refused; update the checkout or
  install it as a `file:` tarball or directory first.
- A repacked artifact with an unchanged version and path is re-installed
  (`--force`), so a same-version rebuild is picked up; ordinary updates skip the
  force.
- A legacy queued record is inert; the current path does not create new ones.
- Install scripts are skipped unless `runScripts: true`.
- No registry version listing, no enable/disable — use `plugin_manager`.
- It does not restart DSH or write session data.

## Development

```sh
npm run check   # syntax
npm test        # target parsing, manifest checks, installer, live gate
```

Layout: `index.js` (service patch, routes, activation, verification), `client.js`
(sidebar row and panel), `lib/spec.js` (pure planning), `lib/installer.js`
(queue/stage/install/drop/verify/status), `lib/paths.js` (atomic writes, lock, journal).
See [DESIGN.md](DESIGN.md) for the policy and the drill results.
