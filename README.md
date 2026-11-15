# dsh-safe-plugin-manager

Two Agent tools (`safe_install`, `safe_cancel`) and a sidebar status row for DSH plugin installs that **need a restart** —
a local tarball or package directory, an npm spec, or a Git source.

`plugin_manager` remains the normal path. This plugin covers the case where the
new code or a new bundle must not be relied on until DSH restarts.

## How it works

1. `safe_install` **queues** a target: local artifacts are validated now, the
   profile is not touched. The entry records the target, version, reason and
   the session that asked.
2. The entry waits in **Pending installs** across restarts until you act.
3. **Apply** (panel button or `safe_apply`) installs the package, adds the
   dependency and appends a bundle row for a package that was not selected.
   Profile files are captured first and restored if the batch fails.
4. Applied entries can no longer be dropped; they wait for a DSH restart, and
   startup verification records `verified` or `failed`.
5. **Drop** (panel or `safe_drop`) deletes a pending entry. Nothing was
   installed, so there is nothing to restore.

## Target forms

`safe_install` takes the same `target` forms as `plugin_manager install_bundle`; only `link:`, `portal:` and `workspace:` are refused.

| Form | Example |
|---|---|
| local path | `/home/me/artifacts/my-plugin-0.2.0.tgz`, `/home/me/src/my-plugin`, `file:/…` |
| registry | `my-plugin@0.2.0`, `@scope/my-plugin` |
| git | `github:owner/repo#<sha>`, `git@github.com:o/r.git`, a GitHub/GitLab HTTPS repository URL |
| tarball URL | `https://host/my-plugin-0.2.0.tgz` |

Local paths must be absolute and inside `allowedRoots`.

## Configuration

In the profile patch:

```yaml
- id: safe-plugin-manager
  config:
    allowedRoots:
      - /home/me/artifacts
    runScripts: false        # true runs package install scripts
    requireApproval: true
    installTimeoutMs: 240000
```

`allowedRoots` defaults to `$HOME`; narrow it to the directory your artifacts
live in.

## The sidebar entry

A **Pending installs** row in the left sidebar carries a dot while the queue has
work (red when verification failed). Its panel lists every entry:

- **pending** — `Apply` and `Drop`; nothing in the profile has changed yet.
- **applied** — "Restart DSH to finish"; no drop.
- **failed** — the verification problems, in red.

The panel's apply and drop POSTs are fenced to the application's own origin
(loopback + `Origin` host equals `Host`); the same actions exist as the
`safe_apply` and `safe_drop` tools.

## Install this plugin

```sh
dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager
# or pack it first:
pnpm pack && dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager-0.1.0.tgz
```

Restart DSH and refresh the page for the sidebar row.

## Limits

- Pending entries persist through restarts until applied; applied entries cannot
  be dropped.
- Apply writes the profile live: an update changes only the dependency, while a
  new bundle row may start loading through HMR. The restart is still required
  for the installed module generation.
- Install scripts are skipped unless `runScripts: true`.
- No registry version listing, no enable/disable, no removal — use
  `plugin_manager`.
- It does not restart DSH or write session data.

## Development

```sh
npm run check   # syntax
npm test        # unit tests for target parsing and manifest checks
```

Layout: `index.js` (host plugin, tool, routes, startup verification), `client.js`
(sidebar row and panel), `lib/spec.js` (pure planning), `lib/installer.js`
(install/cancel/verify/status), `lib/paths.js` (atomic writes, lock, journal).
See [DESIGN.md](DESIGN.md) for the policy and the drill results.
