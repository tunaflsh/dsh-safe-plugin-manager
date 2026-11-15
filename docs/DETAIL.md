# Safe plugin manager

Installs a DSH plugin bundle that needs a restart — and only that.

`plugin_manager` is the right tool for ordinary installs. This plugin exists for the
case where live activation is the problem: a local build, an artifact you repacked,
or a version swap where the running process must keep its current code. It stages
the package and the manifest dependency, records what is pending, and leaves the
new bundle unselected until DSH is down.

## Target forms

Same `target` grammar as `plugin_manager install_bundle`; `link:`, `portal:` and
`workspace:` are refused.

| Form | Example |
|---|---|
| local path | `/home/me/artifacts/my-plugin-0.2.0.tgz`, `/home/me/src/my-plugin`, `file:/…` |
| registry | `my-plugin@0.2.0`, `@scope/my-plugin` |
| git | `github:owner/repo#ref`, a GitHub/GitLab HTTPS repository URL |
| tarball URL | `https://host/my-plugin-0.2.0.tgz` |

## What happens on a call

1. `safe_install` asks for approval, then installs immediately: the package
   manager runs, the dependency is saved, and a new bundle is appended to the
   profile selection. Local artifacts are validated first.
2. For an update, the previous spec and version are recorded.
3. The entry waits as `restart-required` until the next start verifies it.
4. **Revert** removes a new bundle again (selection, dependency, package) or
   reinstalls the version an update replaced. The running host already has that
   version, so a reverted update needs no restart; a local artifact is copied at
   install time so the revert survives its deletion.

## The sidebar entry

- A **Pending installs** row in the left sidebar shows a dot while an entry is
  `restart-required` or `failed` (red).
- `restart-required` → "restart DSH to finish"; `failed` → the verification
  problems; `stale` → the installed version changed, with **Drop** to remove the
  record. A verified install is committed and leaves the queue, either at start
  or live when HMR proves the running module matches the installed files.
- Every entry has **Revert**, accepted only from this application's own origin;
  the Agent has the same action as `safe_revert`.

## Limits

- Apply writes the profile: an update changes only the dependency, a new bundle
  row may start loading through HMR, and the restart is still required for the
  installed module generation.
- Install scripts are skipped unless `runScripts: true`; some native packages do
  not work until their scripts run.
- Verification runs after this plugin loads; a host that cannot start keeps the
  applied entry and the dot for diagnosis.
- Revert of an update reinstalls the previous version; revert of a new bundle
  removes it. Updating a `link:` package is refused, and a revert refuses when
  the dependency changed after the install.
- The plugin does not restart DSH, edit session data, or manage registry versions.
