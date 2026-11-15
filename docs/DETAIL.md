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

1. `safe_install` asks for approval, then **queues** the target. Local
   directories and tarballs are inspected now (bundle declaration, exports
   entry, no `workspace:` specs, patch files present); the profile is not
   touched.
2. The entry waits in **Pending installs** — across restarts — until applied.
3. **Apply** installs the package, saves the dependency, appends a bundle row for
   a package that was not selected, and marks the entry applied. Profile files
   are captured first and restored if the batch fails.
4. Applied entries cannot be dropped; a restart activates them, and startup
   verification records `verified` or `failed`.
5. **Drop** deletes a pending entry; nothing was installed, so nothing is
   restored.

## The sidebar entry

- A **Pending installs** row in the left sidebar shows a dot while the queue has
  work (red when verification failed).
- **pending** rows offer **Apply** and **Drop**; **applied** rows say "restart
  DSH to finish"; **failed** rows show the verification problems.
- Apply and Drop are accepted only from this application's own origin, and the
  Agent has the same actions as `safe_apply` and `safe_drop`.

## Limits

- Apply writes the profile: an update changes only the dependency, a new bundle
  row may start loading through HMR, and the restart is still required for the
  installed module generation.
- Install scripts are skipped unless `runScripts: true`; some native packages do
  not work until their scripts run.
- Verification runs after this plugin loads; a host that cannot start keeps the
  applied entry and the dot for diagnosis.
- Several installs can queue; apply takes all pending entries or one id.
- Applied entries cannot be dropped; pending entries persist through restarts.
- The plugin does not restart DSH, edit session data, or manage registry versions.
