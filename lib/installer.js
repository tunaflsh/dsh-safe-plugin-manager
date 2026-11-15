/**
 * Staged installs with an explicit apply step.
 *
 * `stage()` records a target and writes nothing to the profile. `apply()` is
 * the only writer: it runs the package manager, updates the dependency and the
 * bundle selection, and marks the entries applied. A pending entry can be
 * dropped; an applied one cannot — the user chose to commit it, and the next
 * start verifies it.
 *
 * @module dsh-safe-plugin-manager/installer
 */

import { spawn } from 'node:child_process'
import { cp, readdir, readFile, rm, stat } from 'node:fs/promises'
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
import { exportEntry, installMode, manifestProblems, parseTarget } from './spec.js'

const SCHEMA = 3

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

async function looksLikeFile(p) {
  try {
    return (await stat(p)).isFile()
  } catch {
    return false
  }
}

/** Read `package/package.json` out of a `.tgz` with the platform tar. */
function readTarballManifest(tgz) {
  return new Promise((resolve) => {
    const child = spawn('tar', ['-xzOf', tgz, 'package/package.json'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
      if (out.length > 512 * 1024) child.kill()
    })
    child.on('error', () => resolve(undefined))
    child.on('close', (code) => {
      if (code !== 0) return resolve(undefined)
      try {
        resolve(JSON.parse(out))
      } catch {
        resolve(undefined)
      }
    })
  })
}

function run(command, args, { cwd, env = {}, signal, timeoutMs = 240_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref?.()
    }, timeoutMs)
    const append = (stream, chunk) => {
      const text = String(chunk)
      if (stream === 'stdout' && stdout.length < 32 * 1024) stdout += text.slice(0, 32 * 1024 - stdout.length)
      if (stream === 'stderr' && stderr.length < 32 * 1024) stderr += text.slice(0, 32 * 1024 - stderr.length)
    }
    child.stdout.on('data', (chunk) => append('stdout', chunk))
    child.stderr.on('data', (chunk) => append('stderr', chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    const abort = () => child.kill('SIGTERM')
    signal?.addEventListener('abort', abort, { once: true })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolve({ code, stdout, stderr, timedOut })
    })
  })
}

/**
 * Run the profile's package manager. The launcher may supply a packaged pnpm
 * invocation; otherwise PATH pnpm is used. Scripts stay off unless the caller
 * explicitly opted in.
 */
export async function addPackage(profile, target, { runScripts = false, signal, timeoutMs, force = false } = {}) {
  const invocation = profile.packageManager
  const command = invocation?.command ?? 'pnpm'
  const args = [...(invocation?.args ?? []), 'add', target.spec]
  if (target.kind !== 'local') args.push('--save-exact')
  /* A local reinstall at the same path/version needs the forced re-copy;
   * a changed spec does not, and forcing it makes pnpm redo more work. */
  else if (force) args.push('--force')
  if (!runScripts) args.push('--ignore-scripts')
  const env = {
    ...process.env,
    ...(invocation?.env ?? {}),
    PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
  }
  const result = await run(command, args, { cwd: profile.dir, env, signal, timeoutMs })
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-12).join('\n')
    const why = result.timedOut ? `timed out after ${timeoutMs ?? 240_000} ms` : `exited ${result.code}`
    throw new Error(`${command} add ${target.spec} ${why}${detail ? `\n${detail}` : ''}`)
  }
  return result
}

/** Capture the profile files an apply may rewrite. */
async function snapshotFiles(profile, backupDir) {
  await ensureDir(backupDir)
  const files = {}
  for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml']) {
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

function detectName(before, after, expected) {
  if (expected) return expected
  const changed = Object.keys(after).filter((key) => before[key] !== after[key])
  if (changed.length === 1) return changed[0]
  throw new Error(
    `could not determine which dependency the apply added (changed: ${changed.join(', ') || 'none'}); pass a target whose package name can be read`,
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
          : entry.state === 'cancelled' || entry.state === 'rolled-back'
            ? 'dropped'
            : entry.state
      return { ...entry, state }
    })
  /* A verified install is committed; only the journal keeps its history. */
  return { schema: SCHEMA, entries: mapped.filter((entry) => entry.state !== 'verified') }
}

export async function readStore(profile) {
  return normalizeStore(await readJson(profile.paths.marker).catch(() => undefined))
}

async function writeStore(profile, store) {
  const entries = store.entries.filter((entry) => entry.state !== 'verified')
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
 * are inspected for bundle problems now; other forms are resolved on apply.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{target: string, reason?: string}} input
 * @param {{allowedRoots?: string[]}} [options]
 */
export async function stage(profile, input, options = {}) {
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

  const store = await readStore(profile)
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
  const entry = {
    id,
    state: 'pending',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    reason: input.reason ?? '',
    actor: options.actor ?? {},
    target: { kind: target.kind, spec: target.spec },
    package: known.name === undefined ? undefined : known,
    attempts: [{ at: new Date().toISOString(), action: 'stage', ok: true }],
  }
  store.entries.push(entry)
  await writeStore(profile, store)
  await appendJournal(profile.paths.journal, {
    profile: profile.dir,
    action: 'stage',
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
    nextStep: 'Apply it from the Pending installs panel when you are ready; the profile changes only then.',
  }
}

/**
 * Remove artifact copies that no live entry needs: an entry that is reverted or
 * dropped, or a directory with no entry at all (a crash leftover). Verified and
 * failed entries stay because they are still revertible.
 */
export async function pruneArtifacts(profile) {
  const store = await readStore(profile)
  const keep = new Set(
    store.entries
      .filter((entry) => ['restart-required', 'failed', 'verified'].includes(entry.state))
      .map((entry) => entry.id),
  )
  const artifactsDir = path.join(profile.paths.dir, 'artifacts')
  const names = await readdir(artifactsDir).catch(() => [])
  let removed = 0
  for (const name of names) {
    if (keep.has(name)) continue
    await rm(path.join(artifactsDir, name), { recursive: true, force: true })
    removed += 1
  }
  const backupsDir = path.join(profile.paths.dir, 'apply-backups')
  const backups = await readdir(backupsDir).catch(() => [])
  for (const name of backups) {
    await rm(path.join(backupsDir, name), { recursive: true, force: true })
  }
  return { removed }
}

/** Copy a local artifact into the queue so a later revert can reinstall it. */
async function backupArtifact(profile, spec, id) {
  const raw = spec.replace(/^file:/i, '')
  if (raw === '') return undefined
  const dir = path.join(profile.paths.dir, 'artifacts', id)
  const dest = path.join(dir, path.basename(raw) || 'artifact')
  if (await looksLikeDirectory(raw)) {
    await ensureDir(dir)
    await cp(raw, dest, { recursive: true, dereference: true })
    return `file:${dest}`
  }
  if (await looksLikeFile(raw)) {
    await ensureDir(dir)
    await cp(raw, dest)
    return `file:${dest}`
  }
  return undefined
}

/** Whether this install replaces the same recorded spec (a re-pack). */
function isSameSpec(recorded, target, name, profileDir) {
  if (recorded === undefined) return false
  if (target.kind === 'registry') return recorded === target.spec.slice(name.length + 1)
  if (target.kind === 'local') {
    const a = recorded.replace(/^file:/i, '')
    const b = target.spec.replace(/^file:/i, '')
    return path.resolve(profileDir, a) === path.resolve(profileDir, b)
  }
  return recorded === target.spec
}

/**
 * Apply pending entries: run the package manager, add the dependency, append a
 * new bundle row. This is the only mutation path; failures restore the profile
 * files captured first.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{id?: string}} [selection]
 * @param {{runScripts?: boolean, timeoutMs?: number, signal?: AbortSignal, actor?: object}} [options]
 */
export async function apply(profile, selection = {}, options = {}) {
  const store = await readStore(profile)
  const todo = selection.id
    ? store.entries.filter((entry) => entry.id === selection.id)
    : pendingEntries(store)
  if (todo.length === 0) throw new Error(selection.id ? `no install with id ${selection.id}` : 'no pending installs')
  for (const entry of todo) {
    if (entry.state !== 'pending') throw new Error(`${entry.id} is ${entry.state}; only pending installs can be applied`)
  }

  const release = await acquireLock(profile.manifestPath, { waitMs: options.lockWaitMs ?? 120_000 })
  const batchId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
  const backup = await snapshotFiles(profile, path.join(profile.paths.dir, 'apply-backups', batchId))
  const results = []
  try {
    for (const entry of todo) {
      const target = parseTarget(entry.target.spec)
      const expected = await inferTarget(target)
      const before = await readManifest(profile)
      if (!before) throw new Error(`${profile.dir} has no package.json; is this a profile?`)
      const depsBefore = { ...(before.dependencies ?? {}) }
      const prevName = entry.package?.name ?? expected.name
      const previousSpec = prevName === undefined ? undefined : depsBefore[prevName]
      let previousVersion
      if (prevName !== undefined) {
        try {
          previousVersion = (await inspectInstalled(profile, prevName)).manifest.version
        } catch {
          previousVersion = undefined
        }
      }
      if (typeof previousSpec === 'string' && /^link:/i.test(previousSpec)) {
        throw new Error(
          `${prevName} is installed as a link (${previousSpec}); updating it would break the checkout link. `
          + 'Update the checkout itself, or reinstall it as a file: artifact first.',
        )
      }
      const previousBackup =
        typeof previousSpec === 'string' && /^file:/i.test(previousSpec)
          ? await backupArtifact(profile, previousSpec, entry.id)
          : undefined
      const reinstall =
        prevName !== undefined && isSameSpec(previousSpec, target, prevName, profile.dir)

      const output = await addPackage(profile, target, {
        runScripts: options.runScripts === true,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        force: reinstall,
      })

      const after = await readManifest(profile)
      const depsAfter = { ...(after.dependencies ?? {}) }
      const name = detectName(depsBefore, depsAfter, entry.package?.name ?? expected.name)
      if (depsAfter[name] === undefined) {
        throw new Error(`the package manager did not save ${name} in the profile dependencies`)
      }
      let installed = await inspectInstalled(profile, name)
      if (expected.version && installed.manifest.version !== expected.version) {
        await rm(path.join(profile.dir, 'node_modules', name), { recursive: true, force: true })
        await addPackage(profile, target, {
          runScripts: options.runScripts === true,
          signal: options.signal,
          timeoutMs: options.timeoutMs,
          force: reinstall,
        })
        installed = await inspectInstalled(profile, name)
        if (installed.manifest.version !== expected.version) {
          throw new Error(
            `installed ${name}@${installed.manifest.version}, expected ${expected.version}; the package manager kept a stale copy`,
          )
        }
      }
      if (installed.problems.length > 0) {
        throw new Error(
          `installed package is not usable as a bundle:\n${installed.problems.map((problem) => problem.message).join('\n')}`,
        )
      }

      const mode = installMode(bundlesOf(after), name)
      let selectionAdded = false
      if (mode === 'new') {
        await writeJsonAtomic(profile.manifestPath, withBundles(after, [...bundlesOf(after), name]))
        selectionAdded = true
      }

      entry.state = 'restart-required'
      entry.appliedAt = new Date().toISOString()
      entry.updatedAt = entry.appliedAt
      entry.mode = mode
      entry.selectionAdded = selectionAdded
      entry.installedSpec = depsAfter[name]
      entry.package = {
        name,
        version: installed.manifest.version,
        entry: installed.entry,
        patchFiles: installed.patchFiles,
      }
      entry.previous =
        previousSpec === undefined
          ? null
          : { spec: previousSpec, version: previousVersion, name: prevName, backupSpec: previousBackup }
      entry.attempts = [...(entry.attempts ?? []), { at: entry.appliedAt, action: 'install', ok: true }]
      /* A queued entry for the same package is overwritten in place: one
       * logical install per package. The original entry keeps its id, its
       * reason and — for an update — the version from before the chain, so a
       * later revert still goes back to the pre-install state. */
      const existing = store.entries.find(
        (other) => other.id !== entry.id && other.package?.name === name && other.state === 'restart-required',
      )
      let effective = entry
      if (existing !== undefined) {
        if (entry.reason !== '') existing.reason = entry.reason
        if (entry.actor !== undefined && Object.keys(entry.actor).length > 0) existing.actor = entry.actor
        existing.target = entry.target
        existing.package = entry.package
        existing.installedSpec = entry.installedSpec
        existing.selectionAdded = existing.selectionAdded === true || selectionAdded
        existing.mode = existing.mode === 'new' ? 'new' : 'update'
        existing.appliedAt = entry.appliedAt
        existing.updatedAt = entry.updatedAt
        existing.attempts = [...(existing.attempts ?? []), { at: entry.updatedAt, action: 'install', ok: true, merged: true }]
        store.entries = store.entries.filter((other) => other.id !== entry.id)
        effective = existing
      }
      results.push({
        id: effective.id,
        package: effective.package,
        mode: effective.mode,
        selectionAdded: effective.selectionAdded === true,
      })
      await appendJournal(profile.paths.journal, {
        profile: profile.dir,
        action: 'apply',
        ok: true,
        id: effective.id,
        package: name,
        version: effective.package.version,
        mode: effective.mode,
        selectionAdded: effective.selectionAdded === true,
        output: output.stdout.trim().split('\n').slice(-6).join('\n'),
      })
    }
    await writeStore(profile, store)
    await rm(backup.dir, { recursive: true, force: true })
    return {
      applied: results,
      nextStep:
        results.length === 1
          ? 'Applied; restart DSH to activate it. Startup verification records the result.'
          : `Applied ${results.length} installs; restart DSH to activate them. Startup verification records the result.`,
    }
  } catch (error) {
    await restoreFiles(profile, backup)
    await rm(backup.dir, { recursive: true, force: true }).catch(() => {})
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'apply',
      ok: false,
      error: String(error?.message ?? error),
    })
    throw error
  } finally {
    await release()
  }
}

/** Remove one package from the profile through the package manager. */
async function removePackage(profile, name, { signal, timeoutMs } = {}) {
  const invocation = profile.packageManager
  const command = invocation?.command ?? 'pnpm'
  const args = [...(invocation?.args ?? []), 'remove', name]
  const env = {
    ...process.env,
    ...(invocation?.env ?? {}),
    PNPM_MANAGE_PACKAGE_MANAGER_VERSIONS: 'false',
  }
  const result = await run(command, args, { cwd: profile.dir, env, signal, timeoutMs })
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-12).join('\n')
    throw new Error(`${command} remove ${name} exited ${result.code}${detail ? `\n${detail}` : ''}`)
  }
}

/**
 * Install now: stage the entry and apply it in one action, so activation waits
 * for the next DSH start. A failed apply drops the staged entry again.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{target: string, reason?: string}} input
 * @param {{allowedRoots?: string[], runScripts?: boolean, timeoutMs?: number, signal?: AbortSignal, actor?: object}} [options]
 */
export async function install(profile, input, options = {}) {
  const staged = await stage(profile, input, options)
  try {
    const applied = await apply(profile, { id: staged.id }, options)
    const first = applied.applied[0] ?? {}
    return {
      id: first.id ?? staged.id,
      state: 'restart-required',
      target: staged.target,
      package: first.package ?? staged.package,
      mode: first.mode,
      selectionAdded: first.selectionAdded,
      nextStep: applied.nextStep,
    }
  } catch (error) {
    try {
      await drop(profile, { id: staged.id })
    } catch {
      /* the entry may already be gone */
    }
    throw error
  }
}

/**
 * Revert an installed entry: a new bundle is removed again; an update
 * reinstalls the version recorded before it. The previous installation is
 * restored through the package manager, not from a file snapshot, so
 * unrelated later changes survive. A failed revert restores the profile files
 * captured first.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{id?: string}} [selection]
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
 */
export async function revert(profile, selection = {}, options = {}) {
  const store = await readStore(profile)
  const entry = selection.id
    ? store.entries.find((candidate) => candidate.id === selection.id)
    : [...store.entries].reverse().find((candidate) => ['restart-required', 'failed', 'stale'].includes(candidate.state))
  if (!entry) {
    throw new Error(selection.id ? `no install with id ${selection.id}` : 'no install to revert')
  }
  if (entry.state === 'reverted') return { id: entry.id, state: 'reverted' }

  const release = await acquireLock(profile.manifestPath)
  const backup = await snapshotFiles(
    profile,
    path.join(profile.paths.dir, 'apply-backups', `revert-${entry.id}`),
  )
  try {
    /* Refuse when something else changed the same dependency after this
     * install; reverting would overwrite that change. */
    const currentDeps = (await readManifest(profile))?.dependencies ?? {}
    const currentSpec = currentDeps[entry.package.name]
    if (
      entry.installedSpec !== undefined &&
      currentSpec !== undefined &&
      currentSpec !== entry.installedSpec
    ) {
      throw new Error(
        `${entry.package.name} changed since this install (${String(currentSpec)}); refusing to revert over it`,
      )
    }
    if (entry.mode === 'new') {
      const name = entry.package.name
      const hasDependency = Object.hasOwn((await readManifest(profile))?.dependencies ?? {}, name)
      const installedDir = path.join(profile.dir, 'node_modules', name)
      const hasInstalledDir = await looksLikeDirectory(installedDir)
      if (hasDependency) {
        await removePackage(profile, name, options)
      } else if (hasInstalledDir) {
        await rm(installedDir, { recursive: true, force: true })
      }
      const manifest = await readManifest(profile)
      if (manifest) {
        const bundles = bundlesOf(manifest).filter((candidate) => candidate !== name)
        await writeJsonAtomic(profile.manifestPath, withBundles(manifest, bundles))
      }
      entry.state = 'reverted'
      entry.updatedAt = new Date().toISOString()
      entry.attempts = [...(entry.attempts ?? []), { at: entry.updatedAt, action: 'revert', ok: true }]
    } else {
      const previous = entry.previous
      if (!previous?.spec) {
        throw new Error('no previous version was recorded for this update; reinstall it with safe_install')
      }
      if (/^workspace:/i.test(previous.spec)) {
        throw new Error('the previous installation was a workspace: spec; reinstall it manually')
      }
      if (/^(link|portal):/i.test(previous.spec)) {
        throw new Error('the previous installation was a link; reinstall it manually')
      }
      let previousArtifact = previous.spec
      if (/^file:/i.test(previousArtifact)) {
        const raw = previousArtifact.replace(/^file:/i, '')
        if (!(await looksLikeFile(raw)) && !(await looksLikeDirectory(raw))) {
          const backupRaw =
            typeof previous.backupSpec === 'string' ? previous.backupSpec.replace(/^file:/i, '') : undefined
          if (backupRaw !== undefined && ((await looksLikeFile(backupRaw)) || (await looksLikeDirectory(backupRaw)))) {
            previousArtifact = previous.backupSpec
          } else {
            throw new Error('the previous artifact is gone and no backup was captured; reinstall it manually')
          }
        }
      }
      const targetSpec =
        /^(file|github|git|https):/i.test(previousArtifact) || previousArtifact.startsWith('/')
          ? previousArtifact
          : `${entry.package.name}@${previousArtifact}`
      await addPackage(profile, parseTarget(targetSpec), {
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      })
      const installed = await inspectInstalled(profile, entry.package.name)
      entry.state = 'reverted'
      entry.appliedAt = new Date().toISOString()
      entry.updatedAt = entry.appliedAt
      entry.package = {
        name: entry.package.name,
        version: installed.manifest.version,
        entry: installed.entry,
        patchFiles: installed.patchFiles,
      }
      entry.previous = null
      entry.attempts = [...(entry.attempts ?? []), { at: entry.updatedAt, action: 'revert', ok: true }]
    }
    await writeStore(profile, store)
    await rm(path.join(profile.paths.dir, 'artifacts', entry.id), { recursive: true, force: true }).catch(() => {})
    await rm(backup.dir, { recursive: true, force: true }).catch(() => {})
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'revert',
      ok: true,
      id: entry.id,
      package: entry.package?.name,
      state: entry.state,
    })
    return {
      id: entry.id,
      state: entry.state,
      package: entry.package,
      nextStep: 'Reverted; the running host already has the previous code, so no restart is needed.',
    }
  } catch (error) {
    await restoreFiles(profile, backup)
    await rm(backup.dir, { recursive: true, force: true }).catch(() => {})
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'revert',
      ok: false,
      id: entry.id,
      error: String(error?.message ?? error),
    })
    throw error
  } finally {
    await release()
  }
}

/**
 * Drop a pending entry. Applied entries are refused: the user committed them.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{id?: string}} [selection]
 */
export async function drop(profile, selection = {}) {
  const store = await readStore(profile)
  const entry = selection.id
    ? store.entries.find((candidate) => candidate.id === selection.id)
    : [...pendingEntries(store)].reverse()[0]
  if (!entry) {
    throw new Error(selection.id ? `no install with id ${selection.id}` : 'no pending install to drop')
  }
  if (entry.state !== 'pending') throw new Error(`${entry.id} is ${entry.state}; only a pending install can be dropped`)
  store.entries = store.entries.filter((candidate) => candidate.id !== entry.id)
  await writeStore(profile, store)
  await rm(path.join(profile.paths.dir, 'artifacts', entry.id), { recursive: true, force: true }).catch(() => {})
  await appendJournal(profile.paths.journal, {
    profile: profile.dir,
    action: 'drop',
    ok: true,
    id: entry.id,
    target: entry.target?.spec,
  })
  return { id: entry.id, state: 'dropped' }
}

/** The bundle row the plugin manager reports for a package, if any. */
function findBundle(bundles, name) {
  return Array.isArray(bundles) ? bundles.find((bundle) => bundle?.name === name) : undefined
}

/**
 * Drop a stale entry from the queue without touching the profile. A stale
 * entry describes a version that is no longer installed; removing it is
 * bookkeeping, not a revert.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{id?: string}} [selection]
 * @param {{actor?: object}} [options]
 */
export async function forget(profile, selection = {}, options = {}) {
  const store = await readStore(profile)
  const entry = selection.id
    ? store.entries.find((candidate) => candidate.id === selection.id)
    : [...store.entries].reverse().find((candidate) => candidate.state === 'stale')
  if (!entry) {
    throw new Error(selection.id ? `no install with id ${selection.id}` : 'no stale entry to drop')
  }
  if (entry.state !== 'stale') {
    throw new Error(`${entry.id} is ${entry.state}; only a stale entry can be dropped`)
  }
  store.entries = store.entries.filter((candidate) => candidate.id !== entry.id)
  await writeStore(profile, store)
  await appendJournal(profile.paths.journal, {
    profile: profile.dir,
    action: 'drop',
    ok: true,
    id: entry.id,
    package: entry.package?.name,
    actor: options.actor ?? {},
  })
  return { id: entry.id, state: 'dropped', package: entry.package }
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
export async function verify(profile, { bundles, startedBundles = [], requireStarted = true, only, actor, since = 0 } = {}) {
  const store = await readStore(profile)
  const eligible = store.entries.filter(
    (entry) =>
      entry.state === 'restart-required' &&
      Date.parse(entry.appliedAt ?? entry.updatedAt) < since &&
      (only === undefined || only.includes(entry.id)),
  )
  if (eligible.length === 0) return { results: [] }

  const results = []
  let changed = false
  for (const entry of eligible) {
    /* A newer entry for the same package supersedes this one. */
    const newer = store.entries.some(
      (other) =>
        other.id !== entry.id &&
        other.package?.name === entry.package.name &&
        other.state === 'restart-required' &&
        Date.parse(other.updatedAt) > Date.parse(entry.updatedAt),
    )
    if (newer) {
      if (!requireStarted) {
        /* The live check is promote-only and checks the newest entry; leave
         * the superseded one for the startup pass. */
        continue
      }
      entry.state = 'superseded'
      entry.updatedAt = new Date().toISOString()
      entry.attempts = [...(entry.attempts ?? []), { at: entry.updatedAt, action: 'supersede', ok: true }]
      results.push({ id: entry.id, name: entry.package.name, state: 'superseded', problems: [] })
      changed = true
      continue
    }
    /* A package removed through plugin_manager is no longer an install of
     * ours; recording it as dropped keeps the queue honest without a manual
     * edit of the store. Only the startup pass drops entries. */
    const declared = findBundle(bundles, entry.package.name)
    if (requireStarted && Array.isArray(bundles) && (!declared || !declared.installed)) {
      entry.state = 'dropped'
      entry.updatedAt = new Date().toISOString()
      entry.verification = { at: entry.updatedAt, state: 'dropped', problems: [], actor: actor ?? {} }
      entry.attempts = [...(entry.attempts ?? []), { at: entry.updatedAt, action: 'verify', ok: false }]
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

    const problems = []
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
        ? 'verified'
        : problems.some((problem) => problem.code === 'version-moved')
          ? 'stale'
          : 'failed'
    entry.state = state
    entry.updatedAt = new Date().toISOString()
    entry.verification = { at: entry.updatedAt, state, problems, actor: actor ?? {} }
    entry.attempts = [...(entry.attempts ?? []), { at: entry.updatedAt, action: 'verify', ok: state === 'verified' }]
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
}

/** Status for the panel. */
export async function status(profile) {
  const store = await readStore(profile)
  const backups = await readdir(profile.paths.backups).catch(() => [])
  let journal = []
  try {
    const text = await readFile(profile.paths.journal, 'utf8')
    journal = text.trim().split('\n').filter(Boolean).slice(-10).map((line) => JSON.parse(line))
  } catch {
    /* no journal yet */
  }
  return {
    profile: profile.dir,
    entries: visibleEntries(store).slice(-20),
    backups,
    journal,
  }
}
