# dsh-safe-plugin-manager

Patches `plugin_manager install_bundle` so a host-code install is written without
recomposing inside the tool call, then recomposes outside it and verifies the
result. The sidebar panel is read-only status.

This is not a separate install tool any more. Agents keep calling
`plugin_manager`; this plugin changes only the install path.

## How it works

1. `plugin_manager install_bundle` is routed through this plugin's installer:
   the package manager runs and the dependency is saved. No bundle row is added
   yet; the internal record is not shown.
2. The tool call returns. A host-side task then takes the profile lock, appends
   the bundle row, and runs `hmr.reconcileProfile()` outside the call, so a
   provider swap cannot deadlock against the install call.
3. Mutating `plugin_manager` calls (`install_bundle`, `remove_bundle`,
   `set_bundle`, `set_plugin`, `set_version_exemption`, `updateBundle`) are
   serialized behind that activation. An update installs the new version over
   the old one instead of removing it first: removing a client plugin reloads
   the page that issued the update before its install starts.
4. After the recomposition, HMR freshness confirms the install: the modules its
   active rows load (including linked package targets) are compared with disk;
   a patch-only bundle such as `@morlay/sandbox-profile` confirms through the
   dependency modules its rows name. A confirmed install is removed from the
   panel.
5. The next start verifies anything still pending. Failure stays visible; a
   moved installed version becomes `stale`.

Legacy queued records are dropped at startup; the current path does not queue.
The panel has no buttons.

## Target forms

`plugin_manager install_bundle` takes the same forms as before. `link:` and
`portal:` name an absolute local path; `workspace:` is passed to pnpm, which
decides whether the profile can resolve it.

| Form | Example |
|---|---|
| local path | `/home/me/artifacts/my-plugin-0.2.0.tgz`, `/home/me/src/my-plugin`, `file:/…`, `link:/…`, `portal:/…` |
| workspace | `workspace:*` |
| registry | `my-plugin@0.2.0`, `@scope/my-plugin` |
| git | `github:owner/repo#<sha>`, `git@github.com:o/r.git`, a GitHub/GitLab HTTPS repository URL |
| tarball URL | `https://host/my-plugin-0.2.0.tgz` |

Local paths must be absolute and inside `allowedRoots`.

`link:`, `portal:` and `workspace:` targets point at mutable host code: HMR can
load changed provider modules during recomposition and break DSH. Prefer a
tarball for a bundle that replaces a provider; this is a warning, not a
refusal.

`registry:` is passed through to pnpm. `enabled: false` installs the package
without selecting its bundle row.

### Build-script approvals

The patched path leaves dependency build scripts to pnpm's `allowBuilds`
policy, exactly like `plugin_manager`. An unapproved build script fails the
run under pnpm's `strictDepBuilds`, and the patched `install_bundle` returns a
failed change whose `pendingBuilds` lists the exact `allowBuilds` keys. Ask the
user, then retry the same install with `approvedBuilds: [names…]`; the approval
is written to `pnpm-workspace.yaml` (`allowBuilds: <name>: true`) and the retry
runs the now-approved scripts. A name that is no longer pending fails the call
with `stale-approval` before pnpm runs.

Once approved, the entry stays approved for later installs. `runScripts: true`
remains the blanket opt-in: it passes pnpm's `--dangerously-allow-all-builds`,
so every script runs without a per-package decision.

### DSH version compatibility

The patched path enforces the host's own plugin/runtime policy before it runs
the package manager. It resolves `@deepseek-ai/dsh-app-boot` from the running
app (the profile's install anchor, then the process entry and app path), reads
the target's `package.json` (a directory or a local `.tgz`), and refuses a
non-exempt unmet `engines.dsh` requirement — or, when `engines.dsh` is absent,
an unmet `@deepseek-ai/dsh`/`@deepseek-ai/dsh-*` peer — with core's
`incompatible-version` code and its `error.incompatible` details. Registry and
Git targets are checked after `pnpm add` against the installed manifest. The
profile's exact-version exemptions
(`compatibility.json` in the profile directory) are honoured exactly as core
reads them; grant one with `plugin_manager`'s `set_version_exemption` action.

If the host module cannot be resolved, the check is skipped and the successful
change reports a warning instead: the safe path never invents a stricter
policy than the app it runs in.

A bundle whose `dsh.bundle.platforms` declaration excludes this host fails with
core's `unsupported-platform` code and carries the declared `platforms`; a
malformed declaration stays an operation error.

### Progress and cancellation

When the caller supplies `requestId`, the patched install emits
`plugin-manager/install-state` phases (`installing`, `applying`, `cancelling`)
and `plugin-manager/install-log` chunks with the run's argv, cwd, stream and
exit code. The `installing` phase also carries the same `attempt` field as
`plugin_manager`: the registry asked, its one-based position and the plan
size. The safe path asks exactly one registry — the caller's `registry`
option, normalized the way core normalizes it — so the attempt is
`{registry, index: 1, total: 1}` when the caller named a registry (or `null`
for pnpm's own). Without a registry choice the host's configured first
registry is unknown here, so the attempt is omitted rather than claimed.

A Git spec on GitHub gets the same bounded connection check as
`plugin_manager` before pnpm starts: `git ls-remote` for the repository,
bounded by `githubConnectionTimeoutMs`. Only a network failure or the
deadline stops the install; the check is then streamed as the installation's
only `install-log` run (its argv, cwd and output), and the call returns a
failed change whose `packageResult` carries the failure kind. Credentials and
other failures are left to pnpm's own authentication and transport handling.
A stop during the check is a cancellation, not a failure. Two details differ
from core, both because the safe path is a standalone plugin: it cannot reuse
the host's scrubbed subprocess environment, and it keeps the check's bounded
output in memory instead of writing a log file (`logPath: ''`).

`waitForInstall(requestId)` returns the active result. A non-cancellation
failure under a request id resolves as the failed `ChangeResult`, exactly as
it does in `plugin_manager` — both the install call and `waitForInstall` see
it — and the request is dropped once it settles. Without a request id the
install call keeps throwing, as the tool path always has.

`cancelInstall(requestId)` stops before pnpm starts, during the GitHub check
or while pnpm runs, restores the captured profile files, and resolves the
install as `application: 'cancelled'`. Once the bundle is applying it returns
`too-late`.

## Configuration

In the profile patch:

```yaml
- id: safe-plugin-manager
  config:
    allowedRoots:
      - /home/me/artifacts
    runScripts: false        # true passes pnpm's allow-all switch; approved builds run regardless
    installTimeoutMs: 240000
    activationTimeoutMs: 120000
    githubConnectionTimeoutMs: 5000   # pre-install GitHub check; only a network failure or this deadline stops an install
```

`allowedRoots` defaults to `$HOME`; narrow it to the directory your artifacts
live in. `githubConnectionTimeoutMs` below 1000 falls back to the default, as
core's own schema requires at least 1000 ms.

## The sidebar entry

A **Pending installs** row carries a dot only while something is pending, failed
or stale. The panel is display-only.

- `restart-required` — **Pending**; the profile is written and the recomposition
  has not confirmed it yet. Restart DSH if it stays here.
- `failed` — the verification error in red.
- `stale` — the version-mismatch error in red.

A confirmed install leaves the panel immediately. A disabled install
(`enabled: false`) installs without a bundle row and leaves no record. If an
activation stays stuck past `activationTimeoutMs`, the row fails and the
profile’s mutating manager calls stay closed until DSH restarts.

## Install this plugin

```sh
dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager
# or pack it first:
pnpm pack && dsh plugin --profile <name> add file:/path/to/dsh-safe-plugin-manager-0.1.2.tgz
```

Restart DSH and refresh the page for the sidebar row.

## Limits

- **No revert.** Once staged, the only way back is `plugin_manager` removal or a
  downgrade, or fixing the profile by hand.
- Updating a package installed as `link:` or `portal:` is allowed; the link
  stays a link to mutable host code. Prefer a packed tarball for a bundle that
  replaces a provider.
- A repacked local tarball with an unchanged path is removed and re-added, so
  pnpm rehashes the new contents; a local directory re-pack uses `--force`.
  Ordinary updates skip both.
- A legacy queued record is inert; the current path does not create new ones.
- Install scripts follow pnpm 11's `allowBuilds` policy: an unapproved script
  makes the install fail and is reported in `pendingBuilds`; approve it with
  `approvedBuilds`, or set `runScripts: true` to allow every script. This
  replaces the older blanket `--ignore-scripts` default.
- Build approvals are read from and written to a block-style `allowBuilds`
  mapping in `pnpm-workspace.yaml`; a flow-style mapping other than `{}` is
  refused rather than rewritten.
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
