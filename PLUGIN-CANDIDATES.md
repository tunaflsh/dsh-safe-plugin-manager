# Existing plugins vs. the safe-local-install brief

Survey of the community plugin market for plugins that fit the criteria in
[DESIGN-REQUIREMENTS.md](DESIGN-REQUIREMENTS.md). Read-only: nothing was installed,
the live profile was not modified, and (as instructed) installed state was not scored.

- Source, first pass: [`dsh-plugin-catalog` index](https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json)
  (the index configured for this profile's plugin market), fetched 2026-11-14 —
  **5,643 entries**, 75 in `market`, 155 in `security`, 337 in `dev`.
- Source, second pass (outside that index): the same publisher's full registry
  (`plugins.json`, **10,974 entries**, including GitHub-only plugins with no npm
  release), npm registry search, and GitHub. Results in
  [Second pass](#second-pass--outside-the-curated-index).
- Method: keyword scan over name/title/description in both languages for the brief's
  vocabulary (local tarball, plugin install, profile, lockfile, integrity, rollback,
  backup, restart-required, staged, atomic, preflight, dry-run, audit, journal, lock),
  then a full README read of the strongest hits.
- Target runtime: DSH `0.2.2-rc.3` (this desktop build); Linux is the reference platform
  in the brief.

## Verdict

**No existing plugin implements the brief end to end.** The closest are partial: one
strong pre-install validation gate, one snapshot/verify/repair updater, two
out-of-plugin rescue CLIs, one supervised-launcher rescue stack, and one local-`.tgz`
installer that does the unsafe thing.

Nothing on the market does the combination the brief asks for: *immutable local
artifact → validate → stage → activate on restart → verify after restart →
one-command rollback that works when the plugin cannot load*, with lockfile
integrity kept consistent and no live recomposition.

Two structural reasons the ecosystem cannot cover it today:

1. Every installer found performs the write **inside the live app** (`pluginManager`
   install/remove or an in-process `dsh plugin add`). That is exactly hard constraint 1.
2. The rollout/verify half lives in boot-time plugins that write watched files
   (`cordis.patch.yml`) — the HMR surface the brief says not to touch while live.

## Fit against the brief

Criteria are §6 of the design file: C1 inspect/validate, C2 plan, C3 install safely,
C4 restart-required, C5 verify after restart, C6 rollback, C7 consistency, C8 status/audit.
`✗` = absent, `~` = partial, `✓` = present.

| Plugin | Version | C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| [dsh-plugin-precheck](https://github.com/BaqiF2/dsh-plugin-precheck) | 0.2.0 | ✓ | ~ | ~ | ✗ | ✗ | ~ | ✗ | ~ | **Closest. Reusable validation core** |
| [dsh-plugin-update-center](https://github.com/darkings/dsh-plugin-update-center) | 1.0.7 | ~ | ✗ | ~ | ~ | ✓ | ~ | ~ | ~ | **Best rollback/repair prior art** |
| [dsh-rescue-guard](https://github.com/1250589385/dsh-rescue-guard) | 0.5.3 | ✗ | ✗ | ✗ | ~ | ✗ | ~ | ✗ | ~ | **Best "works without the plugin" rescue** |
| [dsh-recency-guard](https://github.com/xuanyuanchumo/dsh-recency-guard) | 0.19.0 | ✗ | ✗ | ✗ | ~ | ~ | ~ | ✗ | ✓ | Durable-journal + offline-CLI precedent |
| [dsh-local-installer](https://github.com/ljh257110/dsh-local-installer) | 0.1.3 | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | Does W1/W2, but live — anti-pattern |
| [dsh-provenance](https://github.com/Darren-Tang/dsh-provenance) | 0.1.0 | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | Artifact-vs-source check only |
| [dsh-compat-vet](https://github.com/liujianqiao701/dsh-compat-vet) | 0.3.2 | ~ | ✗ | ✗ | ✗ | ✗ | ~ | ✗ | ✗ | Peer/engine pre-boot check |
| [dsh-plugin-snapshot](https://github.com/Uesccda/dsh-plugin-snapshot) | 0.3.6 | ~ | ✗ | ✗ | ✗ | ✗ | ~ | ✗ | ~ | Snapshot + upgrade + rollback |
| [@noob-stupid/dsh-plugin-console](https://github.com/Noob-stupid/dsh-plugin-gating-hub) | 0.5.110 | ~ | ✗ | ✗ | ✗ | ✗ | ~ | ✗ | ✗ | Upgrade gating + quarantine |
| [dsh-plugin-resolver](https://github.com/sakikoTGW/dsh-plugin-resolver) | 0.1.6 | ~ | ✗ | ~ | ✗ | ~ | ✗ | ✗ | ✗ | Model-callable install + entry check |
| [dsh-plugin-shop](https://github.com/LivXue/dsh-plugin-shop) | 0.9.4 | ~ | ✗ | ✗ | ✗ | ✗ | ~ | ✗ | ✗ | Pre-install refusal reasons |
| [@springbrand/dsh-plugin-marketplace](https://github.com/springbrand-lab/dsh-plugin-market) | 1.0.8 | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | Auto-restarts DSH — violates constraints 1–2 |

Scores describe fitness for *this* brief, not plugin quality. One adjacent signal is
worth knowing: the most popular manager ([`zhu1090093659/dsh-web`](https://github.com/zhu1090093659/dsh-web),
~10k stars in the catalog) advertises "enable/disable switches effective at next
startup" and "conflict reconciliation with undo" — deferred activation exists in the
ecosystem, but for toggles, not for installing a local artifact, and it still installs
through the live plugin manager.

## The six that matter

### 1. dsh-plugin-precheck — the validation half, nearly as specified

Settings → Plugins tab: enter an npm name → resolve and **lock** the version →
check peer deps, Node engines and bundle declaration (missing facts report
"cannot confirm", they do not pass) → composition check against
`dsh --dump-config` (duplicate insert ids, dangling/duplicated patch targets) →
**isolated `DSH_HOME` dry install** of the profile's text files, `pnpm add` of the
locked version, `--dump-config`, then a timed trial boot (`--port 0 --no-open`,
readiness line + 401 probe, 180 s, tree-kill) → only then the real install, with
the four profile files backed up and auto-restored (`pnpm install` + re-dump) if
the real install fails. Optionally intercepts `dsh-market` install clicks in the
same browser tab.

- Fits: C1 (validation incl. an isolated trial boot — better than the brief's
  "validate before touching the profile"), part of C2 (it *is* a gate, but shows no
  diff/plan), C6 partially (automatic restore on failure, not a user-run command).
- Gaps: npm-name sources only — no local `.tgz`/directory path; no lockfile
  integrity or frozen-offline assertion; the real install still runs **live**
  (constraint 1); no restart-required marker; no post-restart verification;
  interception is a `window.fetch` patch scoped to one tab and one market, by its
  own admission fragile. Declares no `engines.dsh`; verified against 0.2.0-rc.2, Node ≥ 22.

### 2. dsh-plugin-update-center — the snapshot/verify/repair half

Registry-only updater. Before a batch it snapshots `package.json`,
`pnpm-lock.yaml`, `pnpm-workspace.yaml`, `cordis.patch.yml`, `cordis.yml` under
`$DSH_HOME/plugin-updates/snapshots/<ts>/` and refuses to start if that fails.
Per plugin: `removeBundle` → `installBundle` with the original enabled state and
exact version, then verifies installed version, error flags, host `fiberPhase`,
`node_modules/<pkg>/package.json`, entry file and bundle patch file — any miss
rolls that plugin back. `repair.cmd` restores the newest snapshot and re-installs
offline when DSH will not start. Queues updates while turns/jobs run; it does not
restart on its own, but offers the user an explicit "full restart" button.

- Fits: C5's verification checklist and C6's snapshot/restore mechanics almost
  verbatim; C4 partially (it tells the user to do a **full restart**, and treats
  client plugins as restart-required).
- Violates: constraint 1 — live `pluginManager` recomposition is the whole engine.
  Windows-shaped recovery (`repair.cmd`, EPERM retries); registry sources only, so
  the brief's local artifacts are out of scope.

### 3. dsh-rescue-guard — proves the out-of-plugin rescue split

A zero-dependency CLI (`dsh-rescue`) that runs **without DSH**: classifies crash
logs, preflights command-name collisions and files read at plugin construction,
arms a **safe mode** that boots only `@deepseek-ai/*` bundles and auto-restores
the third-party list after a healthy boot, keeps manifest snapshots
(`.rescue/snapshots/`, last 10) with restore, edits the bundle list atomically
(`.tmp` + rename), and emits `--json` output. Its README states the constraint
the brief also names: 12 of 21 real crashes happened *during plugin loading*, so a
plugin cannot rescue itself — the CLI is the only path.

- Fits: hard constraint 5 (bootable profile, recovery without the installer);
  C4/C6 partially (safe mode is a durable pre-boot state, snapshots restore the
  manifest); C8 partially (`--json` plus human output, no audit trail).
- Gaps: **Windows only** (crash logs from `%APPDATA%`, Startup-folder watcher) —
  fails the brief's Linux reference platform; no install, validation or lockfile
  work; snapshots are manifest-level, not artifact hashes.

### 4. dsh-recency-guard — durable journal and a two-phase offline CLI

Records install/update recency into an append-only `journal.jsonl`, writes a
`decision.json` that a guarded loader row evaluates *before* importing suspect
packages, quarantines the top suspect after a crash, restores the rest after a
healthy boot, and backs up configuration per version. Offline `bin/rescue.mjs`:
read-only by default, `apply`/`restore` are two-phase (`prepared` record with
before/after hashes + original bundle indexes → atomic `package.json` edit →
`applied`), `--resume` decides by hash which step landed, refuses with exit code
`3` when the on-disk state drifted, and uses `0/1/2/3` for ok/usage/pending-crash/refused.

- Fits: C6/C8 mechanics the brief should copy (hash-guarded two-phase writes,
  append-only journal, honest exit codes, dry-run default); C4 partially
  (`decision.json` is a durable restart marker of sorts).
- Gaps: writes `cordis.patch.yml` guarded rows — a **watched file** (constraint 1);
  tested on Windows only; `engines.dsh` pinned to narrow 0.2.x ranges; no
  install path or artifact validation.

### 5. dsh-local-installer — exactly W1/W2, exactly the unsafe way

Settings → 本地插件: pick `.tgz` file(s) or type a path, and the host half runs
`dsh plugin --profile <detected> add <tgz>` **inside the running process**, streaming
CLI output. Auto-detects the profile from its own install location; same-origin
guarded; uploads go to a temp file deleted afterwards.

- Fits: the W1/W2 user story only (a local `.tgz` into a profile).
- Misses everything else: no validation, no plan, no staging, no lockfile handling,
  no restart marker, no verification, no rollback, no audit; a repack of the same
  version is accepted as-is (constraint 4); live write (constraint 1). This is the
  plugin the brief exists to replace, with a UI.

### 6. dsh-provenance — the artifact check the brief wants, in isolation

Pre-install supply-chain check: verify the tarball you are about to install matches
the source you read, before any code runs. Useful as a component of C1; nothing else.

## Second pass — outside the curated index

The index this profile's market serves is a subset. The same npm package also
publishes `plugins.json` with **10,974 entries** (GitHub-only plugins included), and
npm search plus GitHub add more. The end-to-end conclusion stands, but the shortlist
changes:

- **[@linxin666/dsh-doctor](https://www.npmjs.com/package/@linxin666/dsh-doctor)**
  (npm only, absent from both catalogs, v0.3.24) — the closest architectural
  precedent found. A **Doctor Launcher** wraps every `dsh` invocation (relays argv,
  stdio and signals, records exit facts), a per-user **Supervisor** classifies exits
  and drives a crash-loop circuit breaker, and a **Rescue Capsule** provisions a
  pinned runtime plus an isolated `DSH_HOME` so a broken profile cannot block the
  recovery console. Repairs are transactions: snapshot → staged candidate →
  isolated health gates → atomic promote or rollback, with append-only journals and
  redacted secrets. Profile edits go through the official `dsh plugin` CLI with
  manifest/lockfile backups and a `--dump-config` gate.
- **[dsh-plugin-health](https://github.com/EasonMWS/dsh-plugin-health)**
  (17.9k downloads/30 d) — rehearses each rejected plugin in a throwaway DSH data
  directory, then grants a reversible exact-version exemption or refuses; standalone
  CLI plus a settings page. The same "isolated trial boot" idea as precheck, aimed
  at post-upgrade breakage.
- **[dsh-plugin-upgrader](https://github.com/zuwenyin/dsh-plugin-upgrader)**
  (6.8k/30 d) — in-place replace with enabled state preserved; falls back to
  remove+reinstall **when the profile writer lock is busy** and logs why; checks
  every version against the running DSH; separates "rollback installed but could
  not activate" from "package lost"; takes manifest writes under the harness writer
  lock. The only candidate that names the writer lock.
- **[dsh-plugin-install](https://github.com/qinyre/dsh-plugin-install)** (3.6k/30 d)
  — Settings tab that installs npm specs, `github:` and **local paths** through
  `dsh plugin add`; restarts the service via the Desktop shell or a relay process
  under standalone `dsh web`. Another live installer.
- **[dsh-upgrade-guard](https://github.com/zzy6-a/dsh-upgrade-guard)** (GitHub only)
  — out-of-host supervisor that rescues boot failures and rolls back to the previous
  host snapshot; same shape as rescue-guard, unverified.
- **[dsh-plugin-steward](https://github.com/lihao178/dsh-plugin-steward)** (GitHub
  only) — snapshot before install, auto-rollback when the post-update health check
  regresses, risky-code scan before install, and it restarts the host by itself
  (constraint 2 violation).
- **[dsh-nuke-plugin](https://github.com/beijingwahw/dsh-nuke-plugin)** (GitHub only)
  — transactional uninstall: validate/preview/execute/undo, Saga rollback, WAL crash
  recovery, hash-chain audit. Useful mechanics, wrong operation.
- **[dsh-composition-doctor](https://github.com/lemonxiny55/dsh-composition-doctor)**
  — read-only offline composition diagnosis from a standalone CLI.

So the "plugin + out-of-host helper" split the brief asks about is not novel:
dsh-doctor already ships a launcher/supervisor/capsule triple with transactional
promote and rollback. What is still unbuilt is the **install half over local
artifacts**: content-addressed staging, lockfile integrity, post-restart
verification of that specific artifact, and install-scoped audit.

## Auto-restart: why it is disqualifying, not just aggressive

`@springbrand/dsh-plugin-marketplace` restarts DSH automatically ~1.5 s after a
change to the current profile (`restartDelayMs`, 500–30000). Consequences:

- **It moves activation from the user to the installer.** Hard constraint 2 says the
  user restarts; the stock desktop shell has no restart API. The restart happens
  mid-turn, with no cancel window.
- **The recovery path disappears exactly when needed.** If the new composition does
  not boot, the process is gone and the plugin that would roll back lives inside
  it. The README notes there is no seamless port handoff, so the relaunch can also
  leave the Web UI pointing at a dead port.
- **In-flight work is destroyed**: the current turn, streamed output, bash jobs and
  PTYs, terminals, browser tabs, the WebSocket. Results land as
  `TOOL_OUTCOME_UNKNOWN` — the brief's deadlock symptom.
- **It races the write it just made**: relaunching during `pnpm install` or the
  lockfile refresh can leave `package.json.lock` held or a partial tree, which is
  the documented failure of this deployment. HMR is watching the profile
  `package.json`, so write, relaunch and reload can interleave.
- **No pending-state record survives it.** There is no durable "install in progress
  / needs verification" marker, so a crash during the restart leaves the next boot
  with no knowledge of what was happening and no automatic rollback.
- **Batches restart repeatedly**, with no circuit breaker; crash-loop protection is
  what dsh-recency-guard and dsh-doctor exist to add.


## Applying this to the sandbox-local reinstall deadlock

This deployment's own record (`dsh-sandbox-local/AGENTS.md`, known issue 1) is that a
live `plugin_manager` install/remove deadlocks the app (`package.json.lock`,
`TOOL_OUTCOME_UNKNOWN`); the working procedure is quit → edit profile → start.

- Live installs that change the **composition** reproduce it: HMR recomposes when the
  ordered `dsh.profile.bundles` list or a patch file changes, and the manager's
  `installBundle`/`removeBundle` stop and evict the running plugins first. A
  dependency-only manifest change does **not** trigger a reload — the HMR README
  ("dependency-only manifest changes") and the plugin-manager README ("dependency-only
  changes do not trigger configuration reloads") both say so.
- Evidence from this deployment: the 2026-11-14 live operation in
  `.plugin-manager/logs/operation-gZ3yXk/pnpm.log` (remove `0.0.15-alpha.0`, add
  `0.0.14`, 1.2 s) completed and the app kept the old pair in memory (`AGENTS.md`),
  and the hostPid session recorded a live delta install — "The app didn't die … the
  patch wasn't touched, so no hot-reload trigger". No session records a bare file
  write crashing the host; the deadlock record is one plugin_manager prescription.
- A gate cannot help: precheck validates before the write, then performs the same
  live write.
- Auto-restart cannot be relied on: the restart is scheduled after the write, and a
  deadlocked host may never run the timer; there is no seamless handoff either.
- Rescue plugins do not prevent it. recency-guard needs a process crash or sentinel;
  rescue-guard needs a crash log; both are Windows-tested. `@linxin666/dsh-doctor` is
  the only one whose failure model includes heartbeat loss on a still-running host
  (probes, then forced rescue with byte-exact rollback), but only once its launcher
  is already the entry point — installing it is itself a live install.
- So nothing on the market turns this reinstall into a safe operation. The
  stopped-host install or the staged delta swap in the deployment notes remains the
  only prevention.

## What the market does not have

Checked against the brief and confirmed absent across both passes (10,974 catalogued
entries plus npm search and GitHub):

- A **staged-until-restart** install state: artifact written to a staging area, a
  durable "restart required" marker, activation performed by a pre-boot step, then
  verified (C3/C4/C5). No candidate writes plugin code only for the next boot.
- **Lockfile integrity / frozen-offline consistency** after installing a local
  artifact (C7). The only lockfile-aware entries are backup/sync tools.
- **Content-addressed or immutable local artifacts** — no plugin fingerprints the
  `.tgz` and refuses same-path/same-version replacement (constraint 4).
- **Archive safety** (traversal, escaping symlinks, device files) for local
  artifacts. `dsh-repot` mentions traversal checks for environment sync, not install.
- **Rollback as a copyable command** that restores manifest + lockfile + installed
  dirs to exact previous hashes (C6). Snapshot/restore exists; exact-hash restore of
  the installed tree does not.
- **Single-writer lock interop** beyond the one case: only `dsh-plugin-upgrader`
  even names the profile writer lock (it falls back and logs when busy). Nothing
  stages an install under it.
- **Linux** support for the rescue half: the two rescue CLIs I read are Windows-tested
  (recency-guard says Linux/macOS unverified; rescue-guard is Windows-only).

## Recommendation for the design

Build the installer; do not adopt any of these wholesale. Reuse, in this order:

1. **dsh-plugin-precheck's gate design** for C1: locked version, isolated
   `DSH_HOME` copy, `--dump-config`, timed trial boot, tree-kill, "cannot confirm"
   instead of pass. Extend it to local `.tgz`/directory artifacts and add archive safety.
2. **@linxin666/dsh-doctor's split** for the out-of-host half — launcher that owns
   the process boundary, supervisor that classifies exits, isolated rescue capsule,
   and a snapshot → staged candidate → gates → atomic promote/rollback transaction.
   It is the working precedent for "recover when the plugin cannot load"; extend it
   from repair to install.
3. **dsh-plugin-update-center's** snapshot layout, post-install verification list
   (installed version, entry file, patch file, host phase) and offline `repair`
   script — but run the write from the pre-boot step, not `pluginManager` live.
4. **dsh-rescue-guard / dsh-recency-guard** for write discipline: standalone CLI,
   two-phase hash-guarded writes, append-only journal, `--json` and explicit exit codes.
5. **dsh-plugin-upgrader** for the writer-lock contract (wait/fallback, log why) and
   for reporting "installed but not activated" separately from "package lost".
6. **dsh-provenance** as the artifact-vs-source check inside validation.

Do not take `@springbrand/dsh-plugin-marketplace` as a model: its auto-restart is
disqualifying for the reasons above.

## Sources

- Curated index: <https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json> (5,643)
- Full registry (second pass): <https://unpkg.com/dsh-plugin-catalog@2026.1114.20961/plugins.json> (10,974)
- npm registry search: <https://registry.npmjs.org/-/v1/search?text=dsh%20plugin>
- Per-plugin pages and npm records are linked above; `@linxin666/dsh-doctor` is npm-only
  (<https://www.npmjs.com/package/@linxin666/dsh-doctor>) and appears in neither catalog.
- Adjacent, checked but not shortlisted: `@xiaoyuyu6420/dsh-backup` (backup/restore
  of `~/.dsh` with sha256, settings panel), `dsh-update-safe` (source-install updater
  with isolated build, trial boot, supervisor switch and rollback — macOS/Linux,
  updates DSH itself, not plugins), `dsh-repot` (machine-to-machine environment carry,
  tarball or version reinstall, per-file diff and pre-replace backup).
