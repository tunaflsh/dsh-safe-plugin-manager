# dsh-safe-plugin-manager

An Agent tool for installing DSH plugin bundles that **need a restart** — a local
tarball or package directory, an npm spec, or a GitHub repository — without
triggering live recomposition.

`plugin_manager` remains the normal path. This plugin adds the case it does not
cover: an install whose activation must happen on the next start, where the running
host must keep its current code until then.

## How it works

1. The tool asks for approval (a grant, or a `danger-full-access` session).
2. It snapshots the profile files and the installed package under
   `<profile>/.safe-install/backups/<id>/`.
3. It runs the profile's package manager **dependency-only** — no change to the
   ordered `dsh.profile.bundles` list. HMR does not recompose for dependency-only
   manifest changes, so DSH keeps running.
4. It validates the installed package (bundle patch, exports entry, no
   `workspace:` specs) and restores the snapshot if anything is unusable.
5. It records a durable marker:
   - existing bundle → `restart-required`; just restart DSH;
   - new bundle → `staged`; quit DSH, run the CLI's `activate`, then start.
6. On the next start the plugin verifies the installed version, the bundle's
   manager state and the started-bundle list, and records `verified` or `failed`.

## Sources

| `source` | `target` example |
|---|---|
| `local` | `/home/me/artifacts/my-plugin-0.2.0.tgz` or `/home/me/src/my-plugin` |
| `npm` | `my-plugin@0.2.0` |
| `github` | `github:owner/repo#<full-sha>` or `https://github.com/owner/repo` |

`link:`/`portal:` sources are refused. Local paths must be absolute and inside
`allowedRoots`.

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

## CLI

Works with DSH down (it imports nothing from DSH), so it is the recovery path when
the plugin cannot load:

```sh
dsh-safe-install status     [--profile <dir>]
dsh-safe-install activate   --profile <dir> [--id <id>] [--force]
dsh-safe-install rollback   --profile <dir> [--id <id>] [--force]
dsh-safe-install verify     [--profile <dir>] [--json]
```

`activate` refuses while the host pid recorded in `.safe-install/host.json` is
alive. `rollback` restores the exact files and package directory captured before
staging.

## Install this plugin

```sh
dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager
# or pack it and install the tarball:
pnpm pack && dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager-0.1.0.tgz
```

Then restart DSH. The tool appears in sessions whose preset admits it; it is not
restricted to any preset.

## Limits

- One pending install per profile.
- Install scripts are skipped unless `runScripts: true`.
- Verification runs after this plugin loads; a host that cannot start stays
  `activated`, and `rollback` is the recovery.
- No registry version listing, no enable/disable, no removal — use
  `plugin_manager`.
- It does not restart DSH or write session data.

## Development

```sh
npm run check   # syntax
npm test        # unit tests for source classification and plan decisions
```

Layout: `index.js` (host plugin, tool, startup verification), `lib/spec.js` (pure
planning), `lib/installer.js` (stage/activate/rollback/verify), `lib/paths.js`
(atomic writes, lock, journal), `lib/cli.js` (out-of-host commands).
See [DESIGN.md](DESIGN.md) for the flows and the relaxed watched-files policy.
