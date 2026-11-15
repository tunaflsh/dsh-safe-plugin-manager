# dsh-safe-plugin-manager

Two Agent tools (`safe_install`, `safe_cancel`) and a sidebar status row for DSH plugin installs that **need a restart** —
a local tarball or package directory, an npm spec, or a Git source.

`plugin_manager` remains the normal path. This plugin covers the case where the
new code or a new bundle must not be relied on until DSH restarts.

## How it works

1. `safe_install` validates the target and installs it immediately: the package
   manager runs, the dependency is saved, and a new bundle is appended to the
   profile selection.
2. For an **update**, the install also records the previous spec and version of
   the package.
3. The entry waits as `restart-required`. The bundle activates at the next host
   recomposition — a restart, or another plugin install/removal — and the next
   start verifies it. The sidebar row carries a dot meanwhile. Installing the same package again
   overwrites that entry instead of adding a second one.
4. **Revert** undoes an entry at any time: a new bundle is removed again
   (selection, dependency, package), and an update reinstalls the recorded
   previous version. The running host never left the previous version, so a
   reverted update needs no restart. A local artifact is copied into the queue
   at install time, so a revert still works after the original file is gone.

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

A **Pending installs** row in the left sidebar carries a dot while an install
waits for a restart (red once verification fails). Each entry shows its package,
version, mode and reason, with a **Revert** button:

- `restart-required` — installed, waiting for the next start;
- `failed` — the verification problems, in red;
- `stale` — the installed version moved away from the queued one; its button is
  **Drop** (removes the queue record, not the package).

A verified entry is committed and removed from the queue. A `restart-required`
entry can also be committed live, but only when HMR confirms the running module
matches the installed files. Undoing a committed install is a normal
`plugin_manager` uninstall or downgrade, not a revert. The same drop
is available to the Agent as `safe_drop`.

Revert is accepted only from this application's own origin (loopback + `Origin`
host equals `Host`); the same action is the `safe_revert` tool.

## Install this plugin

```sh
dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager
# or pack it first:
pnpm pack && dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager-0.1.0.tgz
```

Restart DSH and refresh the page for the sidebar row.

## Limits

- A revert of a new bundle removes it; a revert of an update reinstalls the
  previous version from the registry or from the artifact copy in the queue.
- Updating a package installed as `link:` is refused; update the checkout or
  reinstall it as a `file:` artifact first.
- A repacked artifact with an unchanged version and path is re-installed (`--force`),
  so a same-version rebuild is picked up; ordinary updates skip the force.
- A revert refuses when something else changed that dependency since the
  install, and a failed revert restores the profile files it captured.
- Artifact copies live only while an entry is revertible: removed on revert, and
  swept at startup for entries that left the queue.
- Install scripts are skipped unless `runScripts: true`.
- No registry version listing, no enable/disable — use `plugin_manager`.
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
