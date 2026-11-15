# dsh-safe-plugin-manager

Two Agent tools (`safe_install`, `safe_cancel`) and a sidebar status row for DSH plugin installs that **need a restart** —
a local tarball or package directory, an npm spec, or a Git source.

`plugin_manager` remains the normal path. This plugin covers the case where the
new code or a new bundle must not be relied on until DSH restarts.

## How it works

1. The tool asks for approval (a grant, or a `danger-full-access` session).
2. It snapshots the profile files and the installed package under
   `<profile>/.safe-install/backups/<id>/`.
3. It runs the profile's package manager **dependency-only** — no change to the
   ordered `dsh.profile.bundles` list. HMR does not recompose for a
   dependency-only manifest change, so a running host keeps its current code.
4. It validates the installed package (bundle patch, exports entry, no
   `workspace:` specs) and restores the snapshot if anything is unusable.
5. For a bundle that is not selected yet, it appends the package to
   `dsh.profile.bundles`.
6. It records a durable `restart-required` marker. The card above the composer
   shows it until the next start verifies the install.

An **update** to an already-selected bundle changes no bundle row, so no
recomposition happens; a restart is all it needs. A **new** bundle does change
the selection, so HMR may load it live — the card still asks for a restart
because the installed module generation only becomes current then.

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

A **Restart queue** row in the left sidebar carries a yellow dot while an install
is waiting for a restart. Its panel lists each queued package, version and mode,
with a **Cancel** button. The panel's cancel POST is fenced to the application's
own origin (loopback + `Origin` host equals `Host`), so a cross-site page cannot
roll an install back. The same cancel is available to the Agent as
`safe_cancel`.

## Install this plugin

```sh
dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager
# or pack it first:
pnpm pack && dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager-0.1.0.tgz
```

Restart DSH and refresh the page for the sidebar row.

## Limits

- Several installs can queue up; each keeps its own backup. A second install of
  the same package is refused until the first is verified or rolled back.
- Install scripts are skipped unless `runScripts: true`.
- A new bundle row is written live (see the trade-off above).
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
