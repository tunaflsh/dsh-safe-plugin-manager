# Safe local plugin installation — requirements

Status: handoff brief (superseded in part — rollback and pre-boot activation
are not implemented; see DESIGN.md for the current stage/drop policy)
Date: 2026-11-14
Workspace: `/home/tunaflsh/dsh/dsh-safe-plugin-manager`
Audience: a dedicated design/implementation agent

This is a requirements brief, not a design. The design agent chooses the component split,
interfaces, storage format and rollout plan. Keep the constraints and acceptance criteria.

---

## 1. Problem

Installing a locally built DSH plugin/bundle into a profile is currently a manual, multi-step
procedure: build, pack, verify the tarball, back up the installed package, refresh the profile
lockfile integrity, unpack and swap the installed directory, then restart to activate.

Pain points observed in this deployment:

- Profile writes and the pnpm store need sandbox escalations on almost every step.
- Repacking the same version changes the tarball hash; the profile lockfile integrity goes stale,
  and a later frozen install fails or resolves the old artifact.
- There is no preflight: a missing `dist` export, `workspace:` spec, bad manifest, incompatible
  peer/engine or unloadable composition is discovered only after a restart.
- There is no transaction: a failed move can leave a partial copy, and a failure halfway leaves
  the profile in an unknown state.
- A broken provider import can leave services pending and the session list looking empty.
- The live `plugin_manager` recompose path has deadlocked this desktop app
  (`package.json.lock` held, `TOOL_OUTCOME_UNKNOWN`). A safe installer must not trigger live
  recomposition.
- There is no durable "installed but not yet active" state, no post-restart verification, and no
  one-command rollback.
- The bundle and its capability are two tarballs; the profile manifest, lockfile and installed
  tree must stay mutually consistent.

## 2. Goal

Provide a safe, repeatable, reversible way to install a locally built DSH plugin/bundle into a
profile, activated by a DSH restart, with a clear status and a tested rollback.

A dedicated plugin is a reasonable delivery form, but the design must account for the fact that a
plugin running inside the profile cannot safely change the profile composition from the live app,
and may not be loadable if the profile is broken. The design agent should decide what must live
outside the plugin (CLI, pre-boot helper, launcher hook, etc.).

## 3. Users and workflows

- **W1 — update an existing local bundle/capability.** Build, install, restart, verify; roll back
  if needed. This is the motivating case.
- **W2 — install a new local bundle.** Likely requires DSH to be stopped or a pre-boot step.
- **W3 — rollback.** Restore the exact previous state and leave the profile bootable.
- **W4 — status/audit.** Show active artifact, pending install, restart-required state, last
  verification, available backups.

## 4. Scope

### In scope

- Local build artifacts (tarball or package directory) for DSH bundles and their capability
  dependencies.
- Updating an already-installed bundle/capability.
- Installing a new local bundle (with the necessary stopped/pre-boot handling).
- Artifact validation, staging, activation, verification, rollback, status and audit.

### Out of scope

- Registry/git installs, version listings and build-script approval — use the existing
  `plugin_manager` / `dsh plugin` flow.
- Publishing, tagging or pushing.
- Live hot reload; activation is on restart.
- Automatic app restart in the MVP.
- Bypassing approvals or the profile writer lock.
- Modifying the DSH installation, `vendor/**`, upstream packages, session data or transcripts.

## 5. Hard constraints

The design must respect these; they are the reason a naive installer is unsafe.

1. **No live recomposition.** HMR watches the profile `package.json` bundle list and the user patch
   files; the live `plugin_manager` recompose path has deadlocked this app. Do not call mutating
   `plugin_manager` methods while the app is live, and do not change watched files while HMR is
   running.
2. **Activation only after restart.** The current desktop shell exposes no plugin restart/relaunch
   API; the user restarts. Do not kill or quit the app.
3. **Use profile facts, not hard-coded paths.** Read the profile directory, patch path, install
   anchor, home and package-manager invocation from the launcher's profile context
   (`profileContext`), not `~/.config/dsh` literals.
4. **Artifacts are immutable.** No same-path overwrite by default; content-addressed artifacts or
   an explicit replacement flag. Lockfile integrity and the installed tree must agree.
5. **The profile must remain bootable.** A failed install must be recoverable without the installer
   plugin loading. The design must say how a broken composition is rolled back.
6. **Explicit user action.** Installing host code is arbitrary code execution. No model-callable
   install/activate tool in the MVP unless it is gated by explicit approval and a user-supplied,
   allowlisted path.
7. **Sessions are sacred.** Never modify session directories; a failed install must not look like
   lost sessions.

## 6. Required capabilities

Outcome-level; the design agent owns the mechanism.

1. **Inspect and validate before touching the profile.** Manifest name/version, `dsh.bundle`
   declaration, dist/export resolution, absence of `workspace:` specs, peer/engine compatibility,
   platform, and safe archive extraction (no traversal, escaping symlinks, device files).
2. **Plan (read-only).** Show current vs target artifact, files that would change, restart
   requirement, and refusals, without writing.
3. **Install safely.** Single-writer lock, backup, atomic replacement, crash recovery. While DSH
   is live, the live code must not change; the install is staged or otherwise deferred to restart.
4. **Restart-required state.** A durable marker that survives a crash and tells the user what to
   do. Activation is an explicit step after the app stops or before the next start.
5. **Verify after restart.** Check the installed hashes, bundle selection/loading, absence of
   skipped bundles for the target, expected rows/services, and session readability. Record active
   or failed.
6. **Rollback.** Restore the exact previous manifest, lockfile and installed directories; work
   without the plugin loaded; be one command.
7. **Consistency.** After install, a frozen offline lockfile check must pass; the profile
   manifest, lockfile and installed tree must describe the same artifacts.
8. **Status and audit.** Human and JSON output; stable exit codes; append-only audit of
   plan/stage/activate/rollback/refusal with artifact hashes and actor; redact secrets.
9. **UX.** One clear action for the user, a restart banner, a status page/section, and copyable
   recovery commands.
10. **Compatibility.** Do not duplicate registry/git management; interoperate with the existing
    profile writer lock and package-manager facts. Do not update the installer itself in the same
    run.

## 7. Non-functional requirements

- Crash-safe and idempotent: every step can be retried; an interrupted install either completes or
  rolls back.
- Testable in a temporary `DSH_HOME` and a disposable profile; never use the live desktop profile
  for destructive tests.
- No secrets in logs; scrub child-process environments where practical.
- Linux is the reference platform; macOS and Windows must be explicitly assessed, not assumed.
- Documentation: README/runbook with install, restart, verify and rollback drills.

## 8. Questions the design must answer

1. Component split: pure host plugin, plugin + CLI, or plugin + pre-boot helper? How does the
   activation/rollback work when the plugin cannot load?
2. Default mode: staged-until-restart, or in-place update with restart-required? What are the
   trade-offs?
3. Versioning policy: content-addressed filenames, semver build metadata, patch bump, or an
   explicit replace flag?
4. How to detect a running DSH/HMR instance reliably, and how to choose the safe path when unsure?
5. Activation integration: manual command, desktop shell hook, or both? What is fail-open?
6. Auto-rollback scope: on the next `doctor`/start, or only after a detected boot failure? Who
   owns the boot-attempt marker?
7. Where do staging, backups and journals live, and what is the retention policy?
8. Is any model-facing tool allowed, and under what approval/allowlist?
9. Windows/macOS handling for file locks and atomic replace.
10. How to handle the bundle + capability pair and the profile manifest/lockfile without
    duplicating the existing plugin manager?

## 9. Success criteria

- The motivating pair can be updated with one action, with no live code change and no live
  recomposition; after a restart, verification passes and the new behaviour is present.
- A frozen offline lockfile check passes after the install.
- Killing the process at any step leaves a recoverable state; `recover`/`rollback` restores a
  bootable profile and the exact previous hashes; session counts and a sample transcript are
  unchanged.
- A bad artifact is refused before any write; a bad build that reaches activation is rolled back.
- A same-version/different-hash install is refused or explicitly and safely recorded.
- No mutating `plugin_manager` call and no watched-file edit while the app is live; the app does
  not deadlock.
- Status/audit clearly answer: what is installed, what is active, what changed, what to do next.

## 10. References

Verify these on the implementing machine; they are version-specific.

- `vendor/deepseek-harness/packages/boot/app-boot/src/profile-context.ts` — profile facts.
- `vendor/deepseek-harness/packages/boot/app-boot/src/profile.ts` — profile loading and
  `skippedBundles`.
- `vendor/deepseek-harness/packages/boot/plugin-manager/src/index.ts` and its `README.md` —
  install/remove/enable, lockfile restore, `ChangeResult`, restart behavior.
- `/opt/dsh-desktop-linux-bin/resources/app/dsh/node_modules/@deepseek-ai/dsh-hmr/README.md` —
  watched files and recomposition behavior.
- `/home/tunaflsh/dsh/dsh-sandbox-local/AGENTS.md` — this deployment's manual procedure, profile
  paths, package-manager quirks and the live recompose deadlock.
- `/home/tunaflsh/dsh/dsh-sandbox-local/packages/bundles/sandbox-profile/README.md` — the
  bundle/capability pair shape.
- `/home/tunaflsh/.config/dsh/profiles/desktop/` — the live profile; read-only for tests.
- `packages/desktop/dsh-desktop-shell/src/index.ts` — how the desktop host starts and quits.

---

## Appendix — current manual procedure (baseline to replace)

```sh
# 1. build the capability package
(cd packages/sandbox/dsh-sandbox-local && ../../../node_modules/.bin/tsdown)

# 2. pack the tarball (needs the pnpm store; escalate in a sandboxed agent)
PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS=false pnpm pack --ignore-scripts \
  --pack-destination ../../../.local/artifacts

# 3. verify package.json exports/dist and expected strings
# 4. back up the installed dir, profile package.json, lockfile and old tarball
# 5. refresh the profile lockfile integrity (profile write + store; escalate)
cd /home/tunaflsh/.config/dsh/profiles/desktop
pnpm install --lockfile-only --offline --no-frozen-lockfile --ignore-scripts

# 6. unpack into staging and rename over node_modules/@morlay/<capability>
# 7. do not restart; verify the installed files; activate on the next start
```
