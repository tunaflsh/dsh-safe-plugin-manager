# dsh-safe-plugin-manager

Agent tools (`safe_install`, `safe_drop`) and a sidebar panel for DSH plugin installs
that **need a restart** — a local tarball or package directory, an npm spec, or a Git source.

`plugin_manager` remains the normal path. This plugin covers the case where the
new code or a new bundle must not be relied on until DSH restarts.

## How it works

1. `safe_install` validates the target and **queues it**. Nothing in the
   profile is written: no dependency, no bundle row, no package files.
2. The user stages it from the panel — one row with **Stage**, or **Stage all**
   for every queued entry. Staging is a panel action only; the Agent cannot
   write the profile.
3. Staging writes the profile: the package manager runs, the dependency is
   saved, and a new bundle is appended to the selection. The entry becomes
   `restart-required`.
4. Restart DSH as soon as possible. A staged install is armed: the next host
   recomposition can activate it, and for a provider (sandbox, filesystem, web,
   LLM, tools, session) that can break DSH. There is no revert after staging.
5. The next start verifies the entry: success commits it (removed from the
   queue); failure stays visible for a manual fix. If the installed version
   moved, the entry is `stale` and can be dropped.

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

A **Pending installs** row carries a dot while work is queued or staged.

- `pending` — **Queued**; nothing written. Buttons **Stage** and **Drop**; the
  header offers **Stage all** and **Drop all**.
- `restart-required` — **Staged**; restart DSH as soon as possible (the panel
  description carries the warning). No buttons.
- `live` — **Live**: a recomposition activated it and HMR confirmed the
  running module. The row stays until the next start, which commits it. No
  buttons.
- `failed` — the verification error in red; **Drop** removes the record only.
- `stale` — the version-mismatch error in red, same style as `failed`; **Drop**
  removes the record only.

“Live” means the module reloaded with no load error and the host
kept answering; it is not a guarantee that an in-flight call survived the
recomposition or that the installed code behaves correctly.

Stage/Drop are accepted only from this application's own origin (loopback +
`Origin` host equals `Host`). Queued entries persist across restarts until they
are staged or dropped; `safe_drop` is the Agent's only queue action besides
`safe_install` (with `all: true` it drops every queued, failed or stale entry).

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
- Drop only discards a queued, failed or stale record; it never changes the profile.
- Updating a package installed as `link:` is refused; update the checkout or
  install it as a `file:` tarball or directory first.
- A repacked artifact with an unchanged version and path is re-installed
  (`--force`), so a same-version rebuild is picked up; ordinary updates skip the
  force.
- A queued install is validated when queued, but its local artifact must still
  exist when staged.
- Install scripts are skipped unless `runScripts: true`.
- No registry version listing, no enable/disable — use `plugin_manager`.
- It does not restart DSH or write session data.

## Development

```sh
npm run check   # syntax
npm test        # target parsing, manifest checks, queue/stage/drop, apply
```

Layout: `index.js` (host plugin, tools, routes, startup verification), `client.js`
(sidebar row and panel), `lib/spec.js` (pure planning), `lib/installer.js`
(queue/stage/drop/verify/status), `lib/paths.js` (atomic writes, lock, journal).
See [DESIGN.md](DESIGN.md) for the policy and the drill results.
