/**
 * Queue + stage installs.
 *
 * `queue()` records a target and writes nothing to the profile. `stage()` is
 * the only writer: it runs the package manager, updates the dependency and the
 * bundle selection, and marks the entries `restart-required`. `install()` is
 * `queue()` + `stage()`, the path `safe_install` uses. A queued entry can be
 * dropped; a staged one cannot — the next start verifies it.
 *
 * @module dsh-safe-plugin-manager/installer
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  acquireLock,
  appendJournal,
  ensureDir,
  readJson,
  sha256File,
  statePaths,
  writeJsonAtomic,
} from './paths.js'
import { exportEntry, installMode, manifestProblems, parseTarget, platformRefusal } from './spec.js'
import { approveBuilds, recordPendingBuilds } from './build-approval.js'
import { checkManifest, incompatibleError, openCompatibility, readTarballManifest, readTargetManifest } from './compat.js'

const SCHEMA = 3

/** The profile files an install may rewrite; a cancelled install puts these back. */
const RESTORED_FILES = ['package.json', 'pnpm-lock.yaml']

/** @param {string} dir @param {{patchPath?: string}} [facts] */
export function profileFromDir(dir, facts = {}) {
  const abs = path.resolve(dir)
  return {
    dir: abs,
    name: facts.name,
    patchPath: facts.patchPath ?? path.join(abs, 'cordis.patch.yml'),
    manifestPath: path.join(abs, 'package.json'),
    lockfilePath: path.join(abs, 'pnpm-lock.yaml'),
    workspacePath: path.join(abs, 'pnpm-workspace.yaml'),
    paths: statePaths(abs),
  }
}

export function readManifest(profile) {
  return readJson(profile.manifestPath)
}

export function bundlesOf(manifest) {
  return manifest?.dsh?.profile?.bundles ?? []
}

export function withBundles(manifest, bundles) {
  const next = JSON.parse(JSON.stringify(manifest))
  next.dsh ??= {}
  next.dsh.profile ??= {}
  next.dsh.profile.bundles = bundles
  return next
}

function inside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Local sources must stay under a configured root. Symlinks are resolved so a
 * link cannot smuggle a path outside the allowlist.
 */
export function assertLocalAllowed(target, allowedRoots = []) {
  const roots = (allowedRoots.length > 0 ? allowedRoots : [process.env.HOME ?? '/']).map((root) => path.resolve(root))
  if (!roots.some((root) => inside(root, target))) {
    throw new Error(`local path is outside the allowed roots (${roots.join(', ')}); add it to config.allowedRoots`)
  }
}

async function looksLikeDirectory(p) {
  try {
    return (await stat(p)).isDirectory()
  } catch {
    return false
  }
}

/** The workspace file's text, or undefined when the profile has none. */
async function workspaceText(profile) {
  try {
    return await readFile(profile.workspacePath, 'utf8')
  } catch {
    return undefined
  }
}

async function looksLikeFile(p) {
  try {
    return (await stat(p)).isFile()
  } catch {
    return false
  }
}

function run(command, args, { cwd, env = {}, signal, timeoutMs = 240_000, onOutput }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let killTimer = null
    const kill = () => {
      child.kill('SIGTERM')
      /* A child that traps SIGTERM still goes away; the timer does not keep the loop alive. */
      if (killTimer === null) {
        killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000)
        killTimer.unref?.()
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    const append = (stream, chunk) => {
      const text = String(chunk)
      if (stream === 'stdout' && stdout.length < 32 * 1024) stdout += text.slice(0, 32 * 1024 - stdout.length)
      if (stream === 'stderr' && stderr.length < 32 * 1024) stderr += text.slice(0, 32 * 1024 - stderr.length)
      try {
        onOutput?.(text, stream)
      } catch {
        /* a listener must not break the run */
      }
    }
    child.stdout.on('data', (chunk) => append('stdout', chunk))
    child.stderr.on('data', (chunk) => append('stderr', chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      if (killTimer !== null) clearTimeout(killTimer)
      signal?.removeEventListener('abort', abort)
      reject(error)
    })
    const abort = () => kill()
    signal?.addEventListener('abort', abort, { once: true })
    /* A signal that aborted before the listener was attached still stops the run. */
    if (signal?.aborted === true) abort()
    child.on('close', (code) => {
      clearTimeout(timer)
      if (killTimer !== null) clearTimeout(killTimer)
      signal?.removeEventListener('abort', abort)
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

/** The error a staged install throws when its caller cancels it. */
function cancellationError() {
  return Object.assign(new Error('installation cancelled'), { name: 'AbortError', code: 'ABORT_ERR' })
}

/** Stop before the next write when the caller cancelled the install. */
function throwIfCancelled(signal) {
  if (signal?.aborted === true) throw cancellationError()
}

/**
 * Run the profile's package manager. The launcher may supply a packaged pnpm
 * invocation; otherwise PATH pnpm is used. Like the core manager, the run
 * leaves build-script decisions to pnpm's `allowBuilds` policy: unapproved
 * scripts fail under `strictDepBuilds`, and `runScripts` passes pnpm's
 * allow-all switch for a profile that trusts every script.
 */
export async function addPackage(profile, target, {
  runScripts = false,
  signal,
  timeoutMs,
  force = false,
  saveExact = false,
  registry,
  onOutput,
} = {}) {
  const invocation = profile.packageManager
  const command = invocation?.command ?? 'pnpm'
  const args = [...(invocation?.args ?? []), 'add', target.spec]
  /* A workspace spec keeps pnpm's own range; a local path is saved as given. */
  if ((target.kind !== 'local' && target.kind !== 'workspace') || saveExact) args.push('--save-exact')
  /* A local reinstall at the same path/version needs the forced re-copy;
   * a changed spec does not, and forcing it makes pnpm redo more work. */
  else if (force) args.push('--force')
  if (typeof registry === 'string' && registry !== '') args.push(`--registry=${registry}`)
  if (runScripts) args.push('--dangerously-allow-all-builds')
  const env = {
    ...process.env,
    ...(invocation?.env ?? {}),
    PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
  }
  /* The run identity matches core's install-log payload: jobId per command,
   * argv labelled `pnpm` like the manager's own runner, cwd the profile. */
  const jobId = randomUUID()
  const argv = ['pnpm', ...args]
  const report = typeof onOutput === 'function'
    ? (stream, text, extra) => onOutput({ jobId, argv, cwd: profile.dir, stream, text, ...extra })
    : undefined
  let result
  try {
    result = await run(command, args, {
      cwd: profile.dir,
      env,
      signal,
      timeoutMs,
      onOutput: report === undefined ? undefined : (text, stream) => report(stream, text),
    })
  } catch (error) {
    report?.('stderr', String(error?.message ?? error), { exitCode: null })
    throw error
  }
  /* Core closes every run with an empty stdout chunk carrying the exit code;
   * a run the caller stopped reports no usable status. */
  report?.('stdout', '', { exitCode: signal?.aborted === true ? null : result.code })
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-12).join('\n')
    const why = result.timedOut ? `timed out after ${timeoutMs ?? 240_000} ms` : `exited ${result.code}`
    const error = new Error(`${command} add ${target.spec} ${why}${detail ? `\n${detail}` : ''}`)
    error.packageManagerFailure = true
    error.exitCode = result.code
    error.timedOut = result.timedOut
    error.output = `${result.stdout}\n${result.stderr}`
    error.packageResult = {
      exitCode: result.code ?? 1,
      output: [result.stdout, result.stderr].filter((text) => text !== '').join('\n'),
      truncated: false,
      logPath: '',
      ...(result.timedOut ? { timedOut: true } : {}),
    }
    throw error
  }
  return result
}

/** Remove one dependency with the profile's package manager. */
export async function removePackage(profile, name, { signal, timeoutMs, onOutput } = {}) {
  const invocation = profile.packageManager
  const command = invocation?.command ?? 'pnpm'
  const args = [...(invocation?.args ?? []), 'remove', name]
  const env = {
    ...process.env,
    ...(invocation?.env ?? {}),
    PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
  }
  const jobId = randomUUID()
  const argv = ['pnpm', ...args]
  const report = typeof onOutput === 'function'
    ? (stream, text, extra) => onOutput({ jobId, argv, cwd: profile.dir, stream, text, ...extra })
    : undefined
  let result
  try {
    result = await run(command, args, {
      cwd: profile.dir,
      env,
      signal,
      timeoutMs,
      onOutput: report === undefined ? undefined : (text, stream) => report(stream, text),
    })
  } catch (error) {
    report?.('stderr', String(error?.message ?? error), { exitCode: null })
    throw error
  }
  report?.('stdout', '', { exitCode: signal?.aborted === true ? null : result.code })
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-12).join('\n')
    const why = result.timedOut ? `timed out after ${timeoutMs ?? 240_000} ms` : `exited ${result.code}`
    throw Object.assign(new Error(`${command} remove ${name} ${why}${detail ? `\n${detail}` : ''}`), {
      exitCode: result.code,
      timedOut: result.timedOut,
      output: `${result.stdout}\n${result.stderr}`,
    })
  }
  return result
}

/** Capture the profile files a stage may rewrite. */
async function snapshotFiles(profile, backupDir) {
  await ensureDir(backupDir)
  const files = {}
  for (const name of RESTORED_FILES) {
    const source = path.join(profile.dir, name)
    if (!(await looksLikeFile(source))) continue
    await cp(source, path.join(backupDir, name))
    files[name] = await sha256File(path.join(backupDir, name))
  }
  return { dir: backupDir, files }
}

async function restoreFiles(profile, backup) {
  for (const name of Object.keys(backup.files ?? {})) {
    await cp(path.join(backup.dir, name), path.join(profile.dir, name), { force: true })
  }
}

/**
 * The profile files as text, for a caller that has to put them back after a
 * cancellation that landed once staging itself had committed.
 * @param {ReturnType<typeof profileFromDir>} profile
 */
export async function readRestorableProfileFiles(profile) {
  const files = {}
  for (const name of RESTORED_FILES) {
    try {
      files[name] = await readFile(path.join(profile.dir, name), 'utf8')
    } catch {
      files[name] = undefined
    }
  }
  return files
}

/**
 * Put back what `readRestorableProfileFiles` captured; `undefined` means the
 * file was absent before the install.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {Record<string, string | undefined>} files
 */
export async function restoreRestorableProfileFiles(profile, files = {}) {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(profile.dir, name)
    if (content === undefined) await rm(file, { force: true })
    else await writeFile(file, content, { mode: 0o600 })
  }
}

/** Inspect the installed tree after the package manager ran. */
export async function inspectInstalled(profile, name) {
  const dir = path.join(profile.dir, 'node_modules', name)
  const manifestPath = path.join(dir, 'package.json')
  if (!(await looksLikeFile(manifestPath))) throw new Error(`${name} is not installed under ${dir}`)
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const problems = manifestProblems(manifest)
  const entry = exportEntry(manifest)
  if (entry) {
    const entryPath = path.join(dir, entry)
    if (!(await looksLikeFile(entryPath))) {
      problems.push({ code: 'missing-entry', message: `exports "." points at ${entry}, which is missing in the package` })
    }
  }
  const patch = manifest.dsh?.bundle?.patch
  const patchFiles = Array.isArray(patch) ? patch : patch ? [patch] : []
  for (const file of patchFiles) {
    if (!(await looksLikeFile(path.join(dir, file)))) {
      problems.push({ code: 'missing-patch', message: `dsh.bundle.patch names ${file}, which is missing in the package` })
    }
  }
  return { dir, manifest, problems, patchFiles, entry }
}

function detectName(before, after, expected, target, profileDir) {
  if (expected) return expected
  const changed = Object.keys(after).filter((key) => before[key] !== after[key])
  if (changed.length === 1) return changed[0]
  /* A reinstall of the same spec (a branch-tracking git dependency, a
   * registry range, a linked path) changes no dependency entry. Match the
   * saved spec the way core's specPackageName does. */
  if (changed.length === 0 && target !== undefined) {
    const matched = Object.keys(after).find((key) => isSameSpec(after[key], target, key, profileDir))
    if (matched !== undefined) return matched
  }
  throw new Error(
    `could not determine which dependency the install added (changed: ${changed.join(', ') || 'none'}); pass a target whose package name can be read`,
  )
}

/** The package name/version a local target declares before the install. */
async function inferTarget(target) {
  if (target.kind === 'registry') return { name: target.name }
  if (target.kind !== 'local') return {}
  if (await looksLikeDirectory(target.path)) {
    const manifest = await readJson(path.join(target.path, 'package.json'))
    return { name: manifest?.name, version: manifest?.version }
  }
  const manifest = await readTarballManifest(target.path)
  return { name: manifest?.name, version: manifest?.version }
}

/**
 * The queue: `{ schema, entries }`. Entries written by the earlier single-state
 * format are mapped to the new state names.
 */
function normalizeStore(raw) {
  if (!raw) return { schema: SCHEMA, entries: [] }
  const entries = Array.isArray(raw.entries) ? raw.entries : raw.id ? [raw] : []
  const mapped = entries.map((entry) => {
      const state =
        entry.state === 'applied' || entry.state === 'restart-required'
          ? 'restart-required'
          : entry.state === 'cancelled' ||
              entry.state === 'rolled-back' ||
              entry.state === 'reverted' ||
              entry.state === 'superseded'
            ? 'dropped'
            : entry.state
      return { ...entry, state }
    })
  /* Verified is committed and terminal records are history; the journal keeps them. */
  return { schema: SCHEMA, entries: mapped.filter((entry) => !TERMINAL.has(entry.state)) }
}

export async function readStore(profile) {
  return normalizeStore(await readJson(profile.paths.marker).catch(() => undefined))
}

const TERMINAL = new Set(['verified', 'dropped'])

async function writeStore(profile, store) {
  const entries = store.entries.filter((entry) => !TERMINAL.has(entry.state))
  await writeJsonAtomic(profile.paths.marker, { schema: SCHEMA, entries })
}

function pendingEntries(store) {
  return store.entries.filter((entry) => entry.state === 'pending')
}

/** Visible entries for the panel. */
function visibleEntries(store) {
  return store.entries.filter((entry) => ['restart-required', 'failed', 'stale'].includes(entry.state))
}

/**
 * Record a target without touching the profile. Local directories and tarballs
 * are inspected for bundle problems now; other forms are resolved when staged.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{target: string, reason?: string}} input
 * @param {{allowedRoots?: string[]}} [options]
 */
export async function queue(profile, input, options = {}) {
  const target = parseTarget(input?.target)
  let known = {}
  if (target.kind === 'local') {
    assertLocalAllowed(target.path, options.allowedRoots ?? [])
    if (await looksLikeDirectory(target.path)) {
      const manifestPath = path.join(target.path, 'package.json')
      if (!(await looksLikeFile(manifestPath))) throw new Error(`${target.path} is a directory without package.json`)
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      const problems = manifestProblems(manifest)
      if (problems.length > 0) {
        throw new Error(`not usable as a bundle:\n${problems.map((problem) => problem.message).join('\n')}`)
      }
      known = { name: manifest.name, version: manifest.version }
    } else if (await looksLikeFile(target.path)) {
      const manifest = await readTarballManifest(target.path)
      if (manifest) {
        const problems = manifestProblems(manifest)
        if (problems.length > 0) {
          throw new Error(`not usable as a bundle:\n${problems.map((problem) => problem.message).join('\n')}`)
        }
        known = { name: manifest.name, version: manifest.version }
      }
    } else {
      throw new Error(`${target.path} does not exist`)
    }
  }

  const release = await acquireLock(profile.manifestPath, { waitMs: 30_000 })
  try {
    const store = await readStore(profile)
    const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
    let mode
    if (known.name !== undefined) {
      try {
        mode = installMode(bundlesOf(await readManifest(profile)), known.name)
      } catch {
        /* an unreadable manifest is a problem for stage, not the queue record */
      }
    }
    const entry = {
      id,
      state: 'pending',
      updatedAt: new Date().toISOString(),
      reason: input.reason ?? '',
      actor: options.actor ?? {},
      target: { kind: target.kind, spec: target.spec },
      package: known.name === undefined ? undefined : known,
      ...(mode === undefined ? {} : { mode }),
    }
    store.entries.push(entry)
    await writeStore(profile, store)
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'queue',
      ok: true,
      id,
      target: target.spec,
      package: known.name,
    })
    return {
      id,
      state: 'pending',
      target: target.spec,
      package: known.name === undefined ? undefined : known,
    }
  } finally {
    await release()
  }
}

/** Queue a target and stage it immediately; the caller gets a staged entry. */
export async function install(profile, input, options = {}) {
  const queued = await queue(profile, input, options)
  try {
    const result = await stage(profile, { id: queued.id }, options)
    const first = result.staged?.[0] ?? {}
    return {
      id: first.id ?? queued.id,
      state: options.select === false ? 'selecting' : 'restart-required',
      target: queued.target,
      package: first.package ?? queued.package,
      mode: first.mode,
      ...(Array.isArray(result.warnings) && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
      nextStep: result.nextStep,
    }
  } catch (error) {
    try {
      await drop(profile, { id: queued.id })
    } catch {
      /* the entry may already be gone */
    }
    throw error
  }
}

/** Record an activation failure without touching the profile. */
export async function fail(profile, id, error, options = {}) {
  const release = await acquireLock(profile.manifestPath, { waitMs: options.lockWaitMs ?? 30_000 })
  try {
    const store = await readStore(profile)
    const entry = store.entries.find((candidate) => candidate.id === id)
    if (!entry) return
    entry.state = 'failed'
    entry.updatedAt = new Date().toISOString()
    entry.verification = {
      state: 'failed',
      problems: [{ code: 'activation-failed', message: String(error?.message ?? error) }],
    }
    await writeStore(profile, store)
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'verify',
      ok: false,
      id,
      package: entry.package?.name,
      problems: entry.verification.problems,
    })
  } finally {
    await release()
  }
}

/** Select an already-installed entry without taking the profile lock. */
export async function selectUnlocked(profile, selection = {}, options = {}) {
    const store = await readStore(profile)
    const todo = selection.id
      ? store.entries.filter((entry) => entry.id === selection.id)
      : store.entries.filter((entry) => entry.state === 'selecting' || entry.state === 'installed')
    if (todo.length === 0) throw new Error(selection.id ? `no installed entry with id ${selection.id}` : 'no installed entries')
    const manifest = await readManifest(profile)
    if (!manifest) throw new Error(`${profile.dir} has no package.json; is this a profile?`)
    for (const entry of todo) {
      if (entry.state !== 'selecting' && entry.state !== 'installed' && entry.state !== 'restart-required') {
        throw new Error(`${entry.id} is ${entry.state}; only an installed entry can be selected`)
      }
      const name = entry.package?.name
      if (typeof name !== 'string') throw new Error(`${entry.id} has no package name`)
      const mode = installMode(bundlesOf(manifest), name)
      if (mode === 'new') {
        await writeJsonAtomic(profile.manifestPath, withBundles(manifest, [...bundlesOf(manifest), name]))
      }
      entry.state = 'restart-required'
      entry.mode = mode
      entry.appliedAt = new Date().toISOString()
      entry.updatedAt = entry.appliedAt
      await appendJournal(profile.paths.journal, {
        profile: profile.dir,
        action: 'select',
        ok: true,
        id: entry.id,
        package: name,
        version: entry.package.version,
      })
    }
    await writeStore(profile, store)
    return { selected: todo.map((entry) => ({ id: entry.id, package: entry.package })) }
}

/** Select an already-installed entry under the profile lock. */
export async function select(profile, selection = {}, options = {}) {
  const release = await acquireLock(profile.manifestPath, { waitMs: options.lockWaitMs ?? 120_000 })
  try {
    return await selectUnlocked(profile, selection, options)
  } finally {
    await release()
  }
}

/** Whether this install replaces the same recorded spec (a re-pack). */
function isSameSpec(recorded, target, name, profileDir) {
  if (recorded === undefined) return false
  if (target.kind === 'registry') return recorded === target.spec.slice(name.length + 1)
  if (target.kind === 'local') {
    const localPath = (value) => value.replace(/^(?:file|link|portal):/i, '')
    return path.resolve(profileDir, localPath(recorded)) === path.resolve(profileDir, localPath(target.spec))
  }
  return recorded === target.spec
}

/**
 * Stage pending entries: run the package manager, add the dependency, append a
 * new bundle row. This is the only mutation path; failures restore the profile
 * files captured first.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{id?: string}} [selection]
 * @param {{runScripts?: boolean, approvedBuilds?: string[], timeoutMs?: number, signal?: AbortSignal, onOutput?: Function, actor?: object}} [options]
 */
export async function stage(profile, selection = {}, options = {}) {
  const release = await acquireLock(profile.manifestPath, { waitMs: options.lockWaitMs ?? 120_000 })
  let backup
  const results = []
  const warnings = []
  let buildPolicyChanged = false
  try {
    /* A cancellation that landed while the lock was awaited starts no stage. */
    throwIfCancelled(options.signal)
    const batchId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
    backup = await snapshotFiles(profile, path.join(profile.paths.dir, 'stage-backups', batchId))
    const store = await readStore(profile)
    const todo = selection.id
      ? store.entries.filter((entry) => entry.id === selection.id)
      : pendingEntries(store)
    if (todo.length === 0) throw new Error(selection.id ? `no install with id ${selection.id}` : 'no pending installs')
    for (const entry of todo) {
      if (entry.state !== 'pending') throw new Error(`${entry.id} is ${entry.state}; only pending installs can be staged`)
    }
    /* The host owns engines.dsh/DSH-peer policy. Preflight every target before
     * the package manager runs or an approval touches the workspace, so an
     * incompatible install writes nothing; a host module this app cannot
     * resolve is surfaced as a warning on the result, not a failure. */
    const compatibilityOptions = options.compatibility ?? {}
    const compatibility = await openCompatibility(profile, {
      ...compatibilityOptions,
      onWarning: (message) => {
        warnings.push(message)
        try {
          compatibilityOptions.onWarning?.(message)
        } catch {
          /* a listener must not break the install */
        }
      },
    })
    for (const entry of todo) {
      const checked = checkManifest(compatibility, await readTargetManifest(parseTarget(entry.target.spec)))
      if (checked?.warning !== undefined) warnings.push(checked.warning)
      if (checked?.issue !== undefined) throw incompatibleError(checked.issue)
    }
    if (options.approvedBuilds !== undefined) {
      const before = await workspaceText(profile)
      await approveBuilds(profile.dir, options.approvedBuilds)
      buildPolicyChanged = before !== await workspaceText(profile)
    }
    const runScripts = options.runScripts === true
    for (const entry of todo) {
      throwIfCancelled(options.signal)
      const target = parseTarget(entry.target.spec)
      const expected = await inferTarget(target)
      const before = await readManifest(profile)
      if (!before) throw new Error(`${profile.dir} has no package.json; is this a profile?`)
      const depsBefore = { ...(before.dependencies ?? {}) }
      const prevName = entry.package?.name ?? expected.name
      const previousSpec = prevName === undefined ? undefined : depsBefore[prevName]
      const reinstall =
        prevName !== undefined && isSameSpec(previousSpec, target, prevName, profile.dir)
      const localTarball =
        target.kind === 'local' && typeof target.path === 'string' && /\.(?:tgz|tar\.gz)$/i.test(target.path)
      /* pnpm keeps the old lockfile integrity for a local tarball whose path
       * did not change, so --force alone reuses the cached contents. Remove the
       * dependency first to make pnpm resolve and hash the new tarball. */
      if (reinstall && localTarball) {
        await removePackage(profile, prevName, {
          signal: options.signal,
          timeoutMs: options.timeoutMs,
          onOutput: options.onOutput,
        })
        throwIfCancelled(options.signal)
      }

      const output = await addPackage(profile, target, {
        runScripts,
        saveExact: options.saveExact === true,
        registry: options.registry,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        force: reinstall,
        onOutput: options.onOutput,
      })
      /* pnpm has exited; a stop that landed before this point restores the files below. */
      throwIfCancelled(options.signal)

      const after = await readManifest(profile)
      const depsAfter = { ...(after.dependencies ?? {}) }
      const changed = [...new Set([...Object.keys(depsBefore), ...Object.keys(depsAfter)])]
        .filter((key) => depsBefore[key] !== depsAfter[key])
      if (options.expected?.name !== undefined) {
        const unexpected = changed.filter((key) => key !== options.expected.name)
        if (unexpected.length > 0) {
          for (const extra of unexpected) {
            await rm(path.join(profile.dir, 'node_modules', extra), { recursive: true, force: true }).catch(() => {})
          }
          throw Object.assign(new Error(`unexpected dependency change: ${unexpected.join(', ')}`), { code: 'unexpected-package' })
        }
        if (depsAfter[options.expected.name] === undefined) {
          throw Object.assign(new Error(`the package manager did not save ${options.expected.name}`), { code: 'unexpected-package' })
        }
      }
      const name = detectName(
        depsBefore,
        depsAfter,
        options.expected?.name ?? entry.package?.name ?? expected.name,
        target,
        profile.dir,
      )
      if (depsAfter[name] === undefined) {
        throw new Error(`the package manager did not save ${name} in the profile dependencies`)
      }
      let installed = await inspectInstalled(profile, name)
      if (expected.version && installed.manifest.version !== expected.version) {
        await rm(path.join(profile.dir, 'node_modules', name), { recursive: true, force: true })
        await addPackage(profile, target, {
          runScripts,
          saveExact: options.saveExact === true,
          registry: options.registry,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
          force: reinstall,
          onOutput: options.onOutput,
        })
        throwIfCancelled(options.signal)
        installed = await inspectInstalled(profile, name)
        if (installed.manifest.version !== expected.version) {
          throw new Error(
            `installed ${name}@${installed.manifest.version}, expected ${expected.version}; the package manager kept a stale copy`,
          )
        }
      }
      if (options.expected?.name !== undefined && name !== options.expected.name) {
        throw Object.assign(new Error(`installed ${name}, expected ${options.expected.name}`), { code: 'unexpected-package' })
      }
      if (options.expected?.version !== undefined && installed.manifest.version !== options.expected.version) {
        await rm(path.join(profile.dir, 'node_modules', name), { recursive: true, force: true }).catch(() => {})
        throw Object.assign(new Error(`installed ${name}@${installed.manifest.version}, expected ${options.expected.version}`), { code: 'unexpected-package' })
      }
      /* The installed manifest is authoritative: a registry or Git target had
       * no manifest to read before staging, and a tarball's packed manifest can
       * differ from its file name. It is also the manifest of `options.expected`
       * once the name/version checks above accepted the installed copy. */
      const checked = checkManifest(compatibility, installed.manifest)
      if (checked?.warning !== undefined) warnings.push(checked.warning)
      if (checked?.issue !== undefined) throw incompatibleError(checked.issue)
      if (installed.problems.length > 0) {
        throw new Error(
          `installed package is not usable as a bundle:\n${installed.problems.map((problem) => problem.message).join('\n')}`,
        )
      }
      const refusal = platformRefusal(installed.manifest.dsh?.bundle?.platforms)
      if (refusal !== undefined) {
        throw Object.assign(
          new Error(refusal.message),
          refusal.platforms === undefined
            ? {}
            : { code: 'unsupported-platform', platforms: refusal.platforms },
        )
      }

      const mode = installMode(bundlesOf(after), name)
      const select = options.select !== false
      /* Last stop before the profile is written: a cancellation that landed
       * while the package was inspected still restores the captured files. */
      throwIfCancelled(options.signal)
      if (mode === 'new' && select) {
        await writeJsonAtomic(profile.manifestPath, withBundles(after, [...bundlesOf(after), name]))
      }

      entry.state = select ? 'restart-required' : 'selecting'
      entry.appliedAt = new Date().toISOString()
      entry.updatedAt = entry.appliedAt
      entry.mode = mode
      entry.package = {
        name,
        version: installed.manifest.version,
        entry: installed.entry,
        patchFiles: installed.patchFiles,
      }
      /* A staged entry for the same package is overwritten in place: one
       * logical install per package. The existing entry keeps its id and the
       * mode it started with; reason, actor, target and package follow the
       * newest stage. */
      const existing = store.entries.find(
        (other) => other.id !== entry.id && other.package?.name === name && other.state === 'restart-required',
      )
      let effective = entry
      if (existing !== undefined) {
        if (entry.reason !== '') existing.reason = entry.reason
        if (entry.actor !== undefined && Object.keys(entry.actor).length > 0) existing.actor = entry.actor
        existing.target = entry.target
        existing.package = entry.package
        existing.mode = existing.mode === 'new' ? 'new' : 'update'
        existing.appliedAt = entry.appliedAt
        existing.updatedAt = entry.updatedAt
        store.entries = store.entries.filter((other) => other.id !== entry.id)
        effective = existing
      }
      results.push({
        id: effective.id,
        state: effective.state,
        package: effective.package,
        mode: effective.mode,
      })
      await appendJournal(profile.paths.journal, {
        profile: profile.dir,
        action: 'stage',
        ok: true,
        id: effective.id,
        package: name,
        version: effective.package.version,
        mode: effective.mode,
        output: output.stdout.trim().split('\n').slice(-6).join('\n'),
      })
    }
    throwIfCancelled(options.signal)
    await writeStore(profile, store)
    await rm(backup.dir, { recursive: true, force: true })
    return {
      staged: results,
      ...(warnings.length === 0 ? {} : { warnings }),
      nextStep:
        results.length === 1
          ? results[0].state === 'selecting'
            ? 'Installed without selecting the bundle.'
            : 'Staged; restart DSH as soon as possible — the next recomposition may activate it and break DSH.'
          : `Staged ${results.length} installs; restart DSH as soon as possible — the next recomposition may break DSH.`,
    }
  } catch (error) {
    if (backup !== undefined) {
      await restoreFiles(profile, backup)
      await rm(backup.dir, { recursive: true, force: true }).catch(() => {})
    }
    if (error?.packageManagerFailure === true) {
      try {
        const before = await workspaceText(profile)
        error.pendingBuilds = await recordPendingBuilds(profile.dir, String(error.output ?? ''))
        error.buildPolicyChanged = buildPolicyChanged || before !== await workspaceText(profile)
      } catch (policyError) {
        error.buildPolicyChanged = buildPolicyChanged
        error.buildPolicyError = String(policyError?.message ?? policyError)
      }
    } else if (buildPolicyChanged) {
      error.buildPolicyChanged = true
    }
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'stage',
      ok: false,
      cancelled: options.signal?.aborted === true,
      error: String(error?.message ?? error),
      ...(Array.isArray(error?.pendingBuilds) ? { pendingBuilds: error.pendingBuilds } : {}),
      ...(error?.buildPolicyError === undefined ? {} : { buildPolicyError: error.buildPolicyError }),
    })
    throw error
  } finally {
    await release()
  }
}

/**
 * Drop a pending, failed or stale entry. Staged entries are refused: the user
 * committed them.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{id?: string}} [selection]
 */
export async function drop(profile, selection = {}) {
  const release = await acquireLock(profile.manifestPath, { waitMs: 30_000 })
  try {
    const store = await readStore(profile)
    const droppable = (entry) => entry.state === 'pending' || entry.state === 'failed' || entry.state === 'stale'

    if (selection.all === true) {
      const entries = store.entries.filter(droppable)
      if (entries.length === 0) throw new Error('nothing to drop')
      store.entries = store.entries.filter((entry) => !droppable(entry))
      await writeStore(profile, store)
      for (const entry of entries) {
        await appendJournal(profile.paths.journal, {
          profile: profile.dir,
          action: 'drop',
          ok: true,
          id: entry.id,
          target: entry.target?.spec,
          package: entry.package?.name,
        })
      }
      return { state: 'dropped', dropped: entries.map((entry) => ({ id: entry.id, package: entry.package })) }
    }

    const entry = selection.id
      ? store.entries.find((candidate) => candidate.id === selection.id)
      : [...store.entries].reverse().find(droppable)
    if (!entry) {
      throw new Error(selection.id ? `no install with id ${selection.id}` : 'no droppable install to drop')
    }
    if (!droppable(entry)) {
      throw new Error(`${entry.id} is ${entry.state}; only a queued, failed or stale entry can be dropped`)
    }
    store.entries = store.entries.filter((candidate) => candidate.id !== entry.id)
    await writeStore(profile, store)
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'drop',
      ok: true,
      id: entry.id,
      target: entry.target?.spec,
      package: entry.package?.name,
    })
    return { id: entry.id, state: 'dropped', package: entry.package }
  } finally {
    await release()
  }
}

/** Record a failed install attempt for the panel without writing the profile. */
export async function recordFailure(profile, input, message, options = {}) {
  const queued = await queue(profile, input, options)
  await fail(profile, queued.id, new Error(message), { lockWaitMs: 30_000 })
  return queued.id
}

/** Clear failed/stale records for one package after a successful retry. */
export async function clearFailures(profile, name, targetSpec) {
  const release = await acquireLock(profile.manifestPath, { waitMs: 30_000 })
  try {
    const store = await readStore(profile)
    const before = store.entries.length
    store.entries = store.entries.filter((entry) => {
      if (entry.state !== 'failed' && entry.state !== 'stale') return true
      if (name !== undefined && entry.package?.name === name) return false
      if (targetSpec !== undefined && entry.target?.spec === targetSpec) return false
      return true
    })
    if (store.entries.length !== before) await writeStore(profile, store)
  } finally {
    await release()
  }
}

/** Remove one record without touching the profile. */
export async function forget(profile, id) {
  const release = await acquireLock(profile.manifestPath, { waitMs: 30_000 })
  try {
    const store = await readStore(profile)
    store.entries = store.entries.filter((entry) => entry.id !== id)
    await writeStore(profile, store)
  } finally {
    await release()
  }
}

/** Drop records whose bundle is no longer installed or selected. */
export async function dropRemoved(profile, bundles) {
  const release = await acquireLock(profile.manifestPath, { waitMs: 30_000 })
  try {
    const store = await readStore(profile)
    const dropped = []
    for (const entry of store.entries) {
      const unconditional = entry.state === 'pending' || entry.state === 'selecting'
      const removable = ['restart-required', 'failed', 'stale', 'installed', 'live'].includes(entry.state)
      if (!unconditional && !removable) continue
      const name = entry.package?.name
      if (!unconditional) {
        if (typeof name !== 'string') {
          /* A failed Git install records no package name; it cannot be matched
           * to a bundle and would otherwise stay forever. */
          if (entry.state !== 'failed' && entry.state !== 'stale') continue
        } else {
          if (!Array.isArray(bundles)) continue
          const bundle = bundles.find((candidate) => candidate?.name === name)
          if (bundle !== undefined && bundle.installed) continue
        }
      }
      entry.state = 'dropped'
      entry.updatedAt = new Date().toISOString()
      entry.verification = { at: entry.updatedAt, state: 'dropped', problems: [] }
      dropped.push({ id: entry.id, package: entry.package })
      await appendJournal(profile.paths.journal, {
        profile: profile.dir,
        action: 'drop',
        ok: true,
        id: entry.id,
        package: name,
        state: 'dropped',
      })
    }
    if (dropped.length > 0) await writeStore(profile, store)
    return { dropped }
  } finally {
    await release()
  }
}

/** The bundle row the plugin manager reports for a package, if any. */
function findBundle(bundles, name) {
  return Array.isArray(bundles) ? bundles.find((bundle) => bundle?.name === name) : undefined
}

/**
 * Verify queued entries. Never mutates the composition; records `verified` or
 * `failed`.
 *
 * Two callers share this:
 * - startup verification (the defaults) only considers entries applied before
 *   `since` and requires the bundle to be one this process started with;
 * - the live check behind the status route passes `requireStarted: false` and a
 *   `since` just after now so every queued entry is eligible, including one
 *   installed after this process started. A live check is promote-only: an
 *   entry is committed when its bundle demonstrably runs, and any problem
 *   leaves it `restart-required` for the next start (never `failed` on a
 *   transient state, and never written back unless an entry was committed).
 */
export async function verify(profile, { bundles, startedBundles = [], requireStarted = true, runtimeProblems = [], only, actor, since = 0, commit = false, lockWaitMs = 30_000 } = {}) {
  const release = await acquireLock(profile.manifestPath, { waitMs: lockWaitMs })
  try {
  const store = await readStore(profile)
  const eligible = store.entries.filter(
    (entry) =>
      (entry.state === 'restart-required' ||
        entry.state === 'live' ||
        entry.state === 'failed' ||
        entry.state === 'stale') &&
      Date.parse(entry.appliedAt ?? entry.updatedAt) < since &&
      (only === undefined || only.includes(entry.id)),
  )
  if (eligible.length === 0) return { results: [] }

  const results = []
  let changed = false
  for (const entry of eligible) {
    /* A package removed through plugin_manager is no longer an install of
     * ours; recording it as dropped keeps the queue honest without a manual
     * edit of the store. Only the startup pass drops entries. */
    if (typeof entry.package?.name !== 'string') {
      entry.state = 'dropped'
      results.push({ id: entry.id, name: undefined, state: 'dropped', problems: [] })
      changed = true
      continue
    }
    const declared = findBundle(bundles, entry.package.name)
    if (requireStarted && Array.isArray(bundles) && (!declared || !declared.installed)) {
      entry.state = 'dropped'
      entry.updatedAt = new Date().toISOString()
      entry.verification = { at: entry.updatedAt, state: 'dropped', problems: [], actor: actor ?? {} }
      results.push({ id: entry.id, name: entry.package.name, state: 'dropped', problems: [] })
      changed = true
      await appendJournal(profile.paths.journal, {
        profile: profile.dir,
        action: 'verify',
        ok: false,
        id: entry.id,
        package: entry.package.name,
        state: 'dropped',
      })
      continue
    }

    const problems = [...runtimeProblems]
    try {
      const installed = await inspectInstalled(profile, entry.package.name)
      problems.push(...installed.problems)
      if (installed.manifest.version !== entry.package.version) {
        problems.push({
          code: 'version-moved',
          message: `installed version is ${installed.manifest.version}, expected ${entry.package.version}`,
        })
      }
    } catch (error) {
      problems.push({ code: 'not-installed', message: String(error.message ?? error) })
    }

    const found = findBundle(bundles, entry.package.name)
    if (Array.isArray(bundles)) {
      if (!found) {
        problems.push({ code: 'not-listed', message: `${entry.package.name} is not listed by the plugin manager` })
      } else {
        if (!found.installed) problems.push({ code: 'not-installed', message: 'the profile does not declare this dependency' })
        if (!found.enabled) problems.push({ code: 'not-selected', message: 'the bundle is not selected in the profile' })
        if (found.error) problems.push({ code: 'load-error', message: String(found.error) })
      }
    }
    if (requireStarted && Array.isArray(startedBundles) && startedBundles.length > 0 && !startedBundles.includes(entry.package.name)) {
      problems.push({ code: 'not-started', message: 'the bundle was not among the bundles this process started with' })
    }

    if (!requireStarted && problems.length > 0) {
      /* The live check only commits; a miss stays queued for the next start. */
      results.push({ id: entry.id, name: entry.package.name, state: entry.state, problems })
      continue
    }

    /* A version moved under us is not a failed install: the entry no longer
     * describes the installed artifact, so it is stale rather than broken. */
    const state =
      problems.length === 0
        ? requireStarted || commit
          ? 'verified'
          : 'live'
        : runtimeProblems.length > 0
          ? 'failed'
          : problems.some((problem) => problem.code === 'version-moved')
            ? 'stale'
            : 'failed'
    entry.state = state
    entry.updatedAt = new Date().toISOString()
    entry.verification = { at: entry.updatedAt, state, problems, actor: actor ?? {} }
    results.push({ id: entry.id, name: entry.package.name, state, problems })
    changed = true
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'verify',
      ok: state === 'verified',
      id: entry.id,
      package: entry.package.name,
      problems,
    })
  }
  if (changed) await writeStore(profile, store)
  return { results }
  } finally {
    await release()
  }
}

/** Status for the panel. */
export async function status(profile) {
  const store = await readStore(profile)
  return { entries: visibleEntries(store) }
}
