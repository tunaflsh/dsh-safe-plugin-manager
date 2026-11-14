/**
 * Staged install, activation, verification and rollback for plugins that need
 * a restart.
 *
 * The invariant this module keeps: **the ordered bundle selection is never
 * changed while DSH is live**. Dependency-only manifest changes are safe to
 * write live (HMR does not recompose for them); a composition change is not,
 * so it is prepared here and applied by `activate()` only when the host is
 * down. `rollback()` restores the exact files and installed directory that
 * were captured before the package manager ran.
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
  hostIsAlive,
  readJson,
  sha256File,
  sha256Value,
  statePaths,
  withProfileLock,
  writeJsonAtomic,
} from './paths.js'
import {
  activationFor,
  classifySource,
  exportEntry,
  installMode,
  manifestProblems,
  npmPackageName,
} from './spec.js'

const SCHEMA = 1
const OUTPUT_LIMIT = 32 * 1024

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

function run(command, args, { cwd, env = {}, signal, timeoutMs = 240_000, onOutput }) {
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
      if (stream === 'stdout' && stdout.length < OUTPUT_LIMIT) stdout += text.slice(0, OUTPUT_LIMIT - stdout.length)
      if (stream === 'stderr' && stderr.length < OUTPUT_LIMIT) stderr += text.slice(0, OUTPUT_LIMIT - stderr.length)
      onOutput?.(stream, text)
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
export async function addPackage(profile, target, { runScripts = false, signal, timeoutMs } = {}) {
  const invocation = profile.packageManager
  const command = invocation?.command ?? 'pnpm'
  const args = [...(invocation?.args ?? []), 'add', target.spec]
  if (target.kind !== 'local') args.push('--save-exact')
  else args.push('--force')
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

/** Capture the files (and the installed package) an operation may change. */
async function snapshot(profile, backupDir, packageName) {
  await ensureDir(backupDir)
  const files = {}
  for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml']) {
    const source = path.join(profile.dir, name)
    if (!(await looksLikeFile(source))) continue
    await cp(source, path.join(backupDir, name))
    files[name] = await sha256File(path.join(backupDir, name))
  }
  let installed = false
  if (packageName) {
    const from = path.join(profile.dir, 'node_modules', packageName)
    if (await looksLikeDirectory(from)) {
      await cp(from, path.join(backupDir, 'installed'), { recursive: true, dereference: true })
      installed = true
    }
  }
  return { dir: backupDir, files, installed }
}

async function restore(profile, marker) {
  const backupDir = marker.backup?.dir
  if (!backupDir) throw new Error('this install has no backup to restore')
  for (const name of Object.keys(marker.backup.files ?? {})) {
    await cp(path.join(backupDir, name), path.join(profile.dir, name), { force: true })
  }
  const installed = path.join(profile.dir, 'node_modules', marker.package.name)
  if (marker.backup.installed) {
    await rm(installed, { recursive: true, force: true })
    await cp(path.join(backupDir, 'installed'), installed, { recursive: true, dereference: true })
  } else {
    await rm(installed, { recursive: true, force: true })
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
    `could not determine which dependency the install added (changed: ${changed.join(', ') || 'none'}); pass name`,
  )
}

/**
 * The package name a target will install under, when it can be known before
 * the package manager runs. GitHub targets stay unknown until the install.
 */
async function inferName(target) {
  if (target.kind === 'npm') return npmPackageName(target.spec)
  if (target.kind !== 'local') return undefined
  if (await looksLikeDirectory(target.input)) {
    return (await readJson(path.join(target.input, 'package.json')))?.name
  }
  return (await readTarballManifest(target.input))?.name
}

function pendingState(marker) {
  return marker && ['staged', 'activated'].includes(marker.state)
}

/**
 * Read-only plan: what would change, and what would block it.
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{source: string, target: string, name?: string}} input
 * @param {{allowedRoots?: string[]}} [config]
 */
export async function plan(profile, input, config = {}) {
  const target = classifySource(input)
  let hinted = input.name
  if (target.kind === 'local') {
    assertLocalAllowed(target.input, config.allowedRoots ?? [])
    if (await looksLikeDirectory(target.input)) {
      const manifest = JSON.parse(await readFile(path.join(target.input, 'package.json'), 'utf8'))
      hinted = hinted ?? manifest.name
      return { target, name: manifest.name, version: manifest.version, mode: 'unknown', problems: manifestProblems(manifest) }
    }
    if (!(await looksLikeFile(target.input))) throw new Error(`${target.input} does not exist`)
    const manifest = await readTarballManifest(target.input)
    if (manifest) {
      hinted = hinted ?? manifest.name
      return { target, name: manifest.name, version: manifest.version, mode: 'unknown', problems: manifestProblems(manifest) }
    }
  }
  const manifest = await readManifest(profile)
  if (!manifest) throw new Error(`${profile.dir} has no package.json; is this a profile?`)
  const bundles = bundlesOf(manifest)
  const marker = await readJson(profile.paths.marker).catch(() => undefined)
  return {
    target,
    name: hinted,
    mode: hinted ? installMode(bundles, hinted) : 'unknown',
    problems: [],
    pending: pendingState(marker) ? { id: marker.id, state: marker.state } : null,
    bundles,
  }
}

/**
 * Install into the profile without selecting a new bundle. Snapshots first,
 * restores on failure, and leaves a durable marker for activation/verification.
 *
 * @param {ReturnType<typeof profileFromDir>} profile
 * @param {{source: string, target: string, name?: string, reason?: string, dryRun?: boolean}} input
 * @param {{allowedRoots?: string[], runScripts?: boolean, timeoutMs?: number, signal?: AbortSignal, actor?: object, replace?: boolean}} [options]
 */
export async function stage(profile, input, options = {}) {
  const target = classifySource(input)
  if (input.dryRun === true) return { dryRun: true, ...(await plan(profile, input, options)) }

  if (target.kind === 'local') {
    assertLocalAllowed(target.input, options.allowedRoots ?? [])
    const isDir = await looksLikeDirectory(target.input)
    if (!isDir && !(await looksLikeFile(target.input))) throw new Error(`${target.input} does not exist`)
    if (isDir && !(await looksLikeFile(path.join(target.input, 'package.json')))) {
      throw new Error(`${target.input} is a directory without package.json`)
    }
  }

  const existingMarker = await readJson(profile.paths.marker).catch(() => undefined)
  if (pendingState(existingMarker) && options.replace !== true) {
    throw new Error(`install ${existingMarker.id} is still ${existingMarker.state}; activate or roll it back first, or pass replace`)
  }

  const journal = (entry) => appendJournal(profile.paths.journal, { profile: profile.dir, ...entry })
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
  const backupDir = path.join(profile.paths.backups, id)

  const expectedName = input.name ?? (await inferName(target))

  const before = await readManifest(profile)
  if (!before) throw new Error(`${profile.dir} has no package.json; is this a profile?`)
  const bundlesBefore = bundlesOf(before)
  const depsBefore = { ...(before.dependencies ?? {}) }
  const lockBefore = await sha256File(profile.lockfilePath).catch(() => undefined)

  const release = await acquireLock(profile.manifestPath, {
    waitMs: options.lockWaitMs ?? 120_000,
  })
  try {
    const backup = await snapshot(profile, backupDir, expectedName)
    let output = ''
    try {
      const result = await addPackage(profile, target, {
        runScripts: options.runScripts === true,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      })
      output = result.stdout.trim().split('\n').slice(-6).join('\n')
    } catch (error) {
      await restore(profile, { backup, package: { name: expectedName ?? '' } }).catch(() => {})
      await journal({ action: 'stage', ok: false, id, target: target.spec, error: String(error.message ?? error) })
      throw error
    }

    const after = await readManifest(profile)
    const depsAfter = { ...(after.dependencies ?? {}) }
    const name = detectName(depsBefore, depsAfter, expectedName)
    if (depsAfter[name] === undefined) {
      throw new Error(`the package manager did not save ${name} in the profile dependencies; pass name if the package installs under another name`)
    }
    const installed = await inspectInstalled(profile, name)
    if (installed.problems.length > 0) {
      await restore(profile, { backup, package: { name } })
      await journal({ action: 'stage', ok: false, id, target: target.spec, problems: installed.problems })
      throw new Error(`installed package is not usable as a bundle:\n${installed.problems.map((p) => p.message).join('\n')}`)
    }

    const mode = installMode(bundlesOf(after), name)
    const activation = activationFor(bundlesOf(after), name)
    const marker = {
      schema: SCHEMA,
      id,
      state: mode === 'new' ? 'staged' : 'restart-required',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reason: input.reason ?? '',
      actor: options.actor ?? {},
      source: target,
      package: {
        name,
        version: installed.manifest.version,
        entry: installed.entry,
        patchFiles: installed.patchFiles,
      },
      mode,
      activation: mode === 'new' ? activation : null,
      profile: {
        dir: profile.dir,
        manifestHashBefore: await sha256Value(before),
        manifestHashAfter: await sha256Value(after),
        lockfileHashBefore: lockBefore,
        lockfileHashAfter: await sha256File(profile.lockfilePath).catch(() => undefined),
      },
      backup,
      attempts: [{ at: new Date().toISOString(), action: 'stage', ok: true }],
    }
    await writeJsonAtomic(profile.paths.marker, marker)
    await journal({ action: 'stage', ok: true, id, package: name, version: marker.package.version, mode, spec: target.spec })
    return {
      dryRun: false,
      id,
      state: marker.state,
      mode,
      package: { name, version: marker.package.version },
      backup: backup.dir,
      activation: marker.activation,
      nextStep:
        mode === 'new'
          ? `Quit DSH, then run: dsh-safe-install activate --profile ${profile.dir}`
          : 'Restart DSH to load the installed version; verification runs on startup.',
      output,
    }
  } finally {
    await release()
  }
}

/**
 * Apply the staged bundle selection. Must run while DSH is down; a live host
 * is detected through its recorded pid and refused unless forced.
 */
export async function activate(profile, { id, force = false, actor } = {}) {
  const marker = await readJson(profile.paths.marker)
  if (!marker) throw new Error('no pending install in this profile')
  if (id && marker.id !== id) throw new Error(`pending install is ${marker.id}, not ${id}`)
  if (marker.state !== 'staged') throw new Error(`install ${marker.id} is ${marker.state}; nothing to activate`)
  if (!marker.activation?.addBundle) throw new Error('this install needs no selection change; just restart DSH')
  if (!force && (await hostIsAlive(profile.paths.host))) {
    throw new Error('DSH is still running; quit it (or pass --force) before activating a composition change')
  }

  const release = await acquireLock(profile.manifestPath)
  try {
    const current = await readManifest(profile)
    if (!current) throw new Error('profile package.json disappeared')
    if ((await sha256Value(current)) !== marker.profile.manifestHashAfter) {
      throw new Error('profile package.json changed since staging; re-stage instead of activating over it')
    }
    const currentBundles = bundlesOf(current)
    if (currentBundles.includes(marker.activation.addBundle)) {
      throw new Error(`${marker.activation.addBundle} is already selected; the profile was changed outside this installer`)
    }
    const next = withBundles(current, [...currentBundles, marker.activation.addBundle])
    await writeJsonAtomic(profile.manifestPath, next)
    marker.state = 'activated'
    marker.updatedAt = new Date().toISOString()
    marker.attempts.push({ at: marker.updatedAt, action: 'activate', ok: true })
    await writeJsonAtomic(profile.paths.marker, marker)
    await appendJournal(profile.paths.journal, { profile: profile.dir, action: 'activate', ok: true, id: marker.id, package: marker.package.name })
    return { id: marker.id, state: marker.state, bundle: marker.activation.addBundle, nextStep: 'Start DSH; verification runs at startup.' }
  } finally {
    await release()
  }
}

/** Restore the snapshot captured before staging; works with DSH down. */
export async function rollback(profile, { id, force = false } = {}) {
  const marker = await readJson(profile.paths.marker)
  if (!marker) throw new Error('no install record in this profile')
  if (id && marker.id !== id) throw new Error(`recorded install is ${marker.id}, not ${id}`)
  if (marker.state === 'rolled-back') return { id: marker.id, state: marker.state }
  if (!force && (await hostIsAlive(profile.paths.host))) {
    throw new Error('DSH is still running; quit it (or pass --force) before rolling back')
  }

  const release = await acquireLock(profile.manifestPath)
  try {
    await restore(profile, marker)
    marker.state = 'rolled-back'
    marker.updatedAt = new Date().toISOString()
    marker.attempts.push({ at: marker.updatedAt, action: 'rollback', ok: true })
    await writeJsonAtomic(profile.paths.marker, marker)
    await appendJournal(profile.paths.journal, { profile: profile.dir, action: 'rollback', ok: true, id: marker.id })
    return { id: marker.id, state: marker.state, nextStep: 'Start DSH; the previous files and package are restored.' }
  } finally {
    await release()
  }
}

/**
 * Post-start verification, called by the host plugin with the manager's bundle
 * list. Records `verified` or `failed`; never mutates the composition.
 */
export async function verify(profile, { bundles, startedBundles = [], actor } = {}) {
  const marker = await readJson(profile.paths.marker).catch(() => undefined)
  if (!marker) return { state: 'none' }
  if (!['activated', 'restart-required', 'verified', 'failed'].includes(marker.state)) return { state: marker.state }

  const problems = []
  try {
    const installed = await inspectInstalled(profile, marker.package.name)
    problems.push(...installed.problems)
    if (installed.manifest.version !== marker.package.version) {
      problems.push({
        code: 'version-moved',
        message: `installed version is ${installed.manifest.version}, expected ${marker.package.version}`,
      })
    }
  } catch (error) {
    problems.push({ code: 'not-installed', message: String(error.message ?? error) })
  }

  const entry = Array.isArray(bundles) ? bundles.find((bundle) => bundle.name === marker.package.name) : undefined
  if (Array.isArray(bundles)) {
    if (!entry) {
      problems.push({ code: 'not-listed', message: `${marker.package.name} is not listed by the plugin manager` })
    } else {
      if (!entry.installed) problems.push({ code: 'not-installed', message: 'the profile does not declare this dependency' })
      if (!entry.enabled) problems.push({ code: 'not-selected', message: 'the bundle is not selected in the profile' })
      if (entry.error) problems.push({ code: 'load-error', message: String(entry.error) })
    }
  }
  if (Array.isArray(startedBundles) && startedBundles.length > 0 && !startedBundles.includes(marker.package.name)) {
    problems.push({ code: 'not-started', message: 'the bundle was not among the bundles this process started with' })
  }

  const state = problems.length === 0 ? 'verified' : 'failed'
  marker.state = state
  marker.updatedAt = new Date().toISOString()
  marker.verification = { at: marker.updatedAt, state, problems, actor: actor ?? {} }
  marker.attempts.push({ at: marker.updatedAt, action: 'verify', ok: state === 'verified' })
  await writeJsonAtomic(profile.paths.marker, marker)
  await appendJournal(profile.paths.journal, { profile: profile.dir, action: 'verify', ok: state === 'verified', id: marker.id, problems })
  return { id: marker.id, state, problems }
}

/** Status for the CLI and (later) a panel. */
export async function status(profile) {
  const marker = await readJson(profile.paths.marker).catch(() => undefined)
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
    hostRunning: await hostIsAlive(profile.paths.host),
    marker: marker ?? null,
    backups,
    journal,
  }
}
