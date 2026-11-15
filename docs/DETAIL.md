# Safe plugin manager

Queues a DSH plugin install that needs a restart, and writes it only when the
user asks.

`plugin_manager` is the right tool for ordinary installs. This plugin exists for
the case where live activation is the problem: a local build, a repacked
artifact, or a version swap where the running process must keep its current
code. `safe_install` queues without touching the profile; the panel's **Stage**
(or **Stage all**) writes it; DSH must then restart soon.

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

1. `safe_install` asks for approval, validates the target, and queues it. The
   profile is untouched: no dependency, no bundle row, no package files.
2. The user stages it: **Stage** on the row, or **Stage all**. Staging is a
   panel action; the Agent cannot write the profile. Queued entries persist
   across restarts until staged or dropped.
3. Staging writes the profile: pnpm runs, the dependency is saved, and a new
   bundle row is appended for a new bundle. The entry becomes
   `restart-required`.
4. Restart DSH as soon as possible. A staged install is armed: the next
   recomposition can load it, and a provider swap can break DSH.
5. The next start verifies and commits it, or records a failure. A moved
   installed version becomes `stale`; **Drop** removes the record.

## The sidebar entry

- A **Pending installs** row carries a dot while anything is pending, staged,
  failed or stale.
- `pending` → **Queued**, with **Stage** and **Drop**; the header offers
  **Stage all (n)** and **Drop all (n)**.
- `restart-required` → **Staged**; no buttons.
- `live` → **Live — no breakage detected** after a recomposition loaded it and
  HMR confirmed the module; the row stays until the next start commits it. This
  means no load error and a responsive host, not a guarantee of correct service
  behavior.
- `failed` / `stale` → the verification or version-mismatch message in red, with
  **Drop** (record only).
- A verified install is committed and leaves the panel, either at start or live
  when HMR proves the running module matches the installed files.

Stage/Drop are accepted only from this application's own origin. The Agent's
only queue actions are `safe_install` and `safe_drop`.

## Limits

- Once staged, there is no revert. Use `plugin_manager` to remove or downgrade,
  or repair the profile by hand.
- A queued local artifact must still exist when staged.
- Install scripts are skipped unless `runScripts: true`; some native packages do
  not work until their scripts run.
- Verification runs after this plugin loads; a host that cannot start keeps the
  staged entry and the dot for diagnosis.
- Updating a `link:` package is refused.
- The plugin does not restart DSH, edit session data, or manage registry
  versions.
