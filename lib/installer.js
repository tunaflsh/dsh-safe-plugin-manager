/**
 * Install, verification and cancellation for plugins that need a restart.
 *
 * The install is written dependency-only first (HMR does not recompose for a
 * dependency-only manifest change), then — for a bundle that is not selected
 * yet — the package is appended to `dsh.profile.bundles`. The running host may
 * pick that row up live; the contract is still "restart to finish", because
 * the installed module generation only becomes current after a restart.
 * `cancel()` restores the exact files and installed directory captured
 * before the package manager ran.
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
  sha256Value,
  statePaths,
  writeJsonAtomic,
} from './paths.js'
import {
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
 * The package name and version a target will install, when they can be known
 * before the package manager runs. GitHub targets stay unknown until install.
 */
async function inferTarget(target) {
  if (target.kind === 'npm') return { name: npmPackageName(target.spec) }
  if (target.kind !== 'local') return {}
  if (await looksLikeDirectory(target.input)) {
    const manifest = await readJson(path.join(target.input, 'package.json'))
    return { name: manifest?.name, version: manifest?.version }
  }
  const manifest = await readTarballManifest(target.input)
  return { name: manifest?.name, version: manifest?.version }
}

/**
 * The install record is a list: several bundles can wait for the same restart.
 * The previous single-marker format (`{ id, state, ... }`) is wrapped on read.
 */
function normalizeStore(raw) {
  if (!raw) return { schema: 2, entries: [] }
  if (Array.isArray(raw.entries)) return { schema: 2, entries: raw.entries }
  if (raw.id) return { schema: 2, entries: [raw] }
  return { schema: 2, entries: [] }
}

export async function readStore(profile) {
  return normalizeStore(await readJson(profile.paths.marker).catch(() => undefined))
}

async function writeStore(profile, store) {
  await writeJsonAtomic(profile.paths.marker, { schema: 2, entries: store.entries })
}

function pendingEntries(store) {
  return store.entries.filter((entry) => entry.state === 'restart-required')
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
  const store = await readStore(profile)
  return {
    target,
    name: hinted,
    mode: hinted ? installMode(bundles, hinted) : 'unknown',
    problems: [],
    pending: pendingEntries(store).map((entry) => ({ id: entry.id, name: entry.package?.name, state: entry.state })),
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

  const journal = (entry) => appendJournal(profile.paths.journal, { profile: profile.dir, ...entry })
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
  const backupDir = path.join(profile.paths.backups, id)

  const expected = await inferTarget(target)
  const expectedName = input.name ?? expected.name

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
    const store = await readStore(profile)
    const duplicate = pendingEntries(store).find((entry) => entry.package?.name === name)
    if (duplicate && options.replace !== true) {
      await restore(profile, { backup, package: { name } })
      throw new Error(`${name} already has an install waiting for a restart (${duplicate.id}); finish or roll it back first, or pass replace`)
    }
    let installed = await inspectInstalled(profile, name)
    if (expected.version && installed.manifest.version !== expected.version) {
      /* pnpm can keep a stale copy for a file: directory dependency when the
       * package name is unchanged. Drop it and retry once from the same spec. */
      await rm(path.join(profile.dir, 'node_modules', name), { recursive: true, force: true })
      await addPackage(profile, target, {
        runScripts: options.runScripts === true,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      })
      installed = await inspectInstalled(profile, name)
      if (installed.manifest.version !== expected.version) {
        await restore(profile, { backup, package: { name } })
        throw new Error(
          `installed ${name}@${installed.manifest.version}, expected ${expected.version}; the package manager kept a stale copy`,
        )
      }
    }
    if (installed.problems.length > 0) {
      await restore(profile, { backup, package: { name } })
      await journal({ action: 'stage', ok: false, id, target: target.spec, problems: installed.problems })
      throw new Error(`installed package is not usable as a bundle:\n${installed.problems.map((p) => p.message).join('\n')}`)
    }

    const mode = installMode(bundlesOf(after), name)
    let manifestAfter = after
    let selectionAdded = false
    if (mode === 'new') {
      /* Selecting a new bundle is the one composition change this install
       * makes. It is written after the package is on disk so a skipped or
       * failed load still names an installed package. */
      manifestAfter = withBundles(after, [...bundlesOf(after), name])
      await writeJsonAtomic(profile.manifestPath, manifestAfter)
      selectionAdded = true
    }

    const marker = {
      schema: SCHEMA,
      id,
      state: 'restart-required',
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
      selectionAdded,
      profile: {
        dir: profile.dir,
        manifestHashBefore: await sha256Value(before),
        manifestHashAfter: await sha256Value(manifestAfter),
        lockfileHashBefore: lockBefore,
        lockfileHashAfter: await sha256File(profile.lockfilePath).catch(() => undefined),
      },
      backup,
      attempts: [{ at: new Date().toISOString(), action: 'install', ok: true }],
    }
    if (duplicate) store.entries = store.entries.filter((entry) => entry.id !== duplicate.id)
    store.entries.push(marker)
    await writeStore(profile, store)
    await journal({
      action: 'install',
      ok: true,
      id,
      package: name,
      version: marker.package.version,
      mode,
      selectionAdded,
      spec: target.spec,
    })
    return {
      dryRun: false,
      id,
      state: marker.state,
      restartRequired: true,
      mode,
      selectionAdded,
      package: { name, version: marker.package.version },
      backup: backup.dir,
      nextStep: selectionAdded
        ? 'Restart DSH to activate the new bundle; the sidebar dot clears after verification.'
        : 'Restart DSH to load the installed version; the sidebar dot clears after verification.',
      output,
    }
  } finally {
    await release()
  }
}

/** Cancel one pending install: restore the snapshot captured before it. Safe to
 * run live; the sidebar row keeps asking for a restart afterwards. */
export async function cancel(profile, { id } = {}) {
  const store = await readStore(profile)
  if (store.entries.length === 0) throw new Error('no install record in this profile')
  const target = id
    ? store.entries.find((entry) => entry.id === id)
    : [...store.entries].reverse().find((entry) => entry.state !== 'cancelled' && entry.state !== 'rolled-back')
  if (!target) throw new Error(id ? `no install with id ${id}` : 'no install to cancel')
  if (target.state === 'cancelled' || target.state === 'rolled-back') return { id: target.id, state: 'cancelled' }

  const release = await acquireLock(profile.manifestPath)
  try {
    await restore(profile, target)
    target.state = 'cancelled'
    target.updatedAt = new Date().toISOString()
    target.attempts = [...(target.attempts ?? []), { at: target.updatedAt, action: 'cancel', ok: true }]
    const newer = store.entries.filter(
      (entry) => entry.id !== target.id && entry.state === 'restart-required' && entry.createdAt > target.createdAt,
    )
    await writeStore(profile, store)
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'cancel',
      ok: true,
      id: target.id,
      package: target.package?.name,
    })
    return {
      id: target.id,
      state: target.state,
      warning:
        newer.length > 0
          ? `${newer.length} newer install(s) are still pending; their snapshots overlap this one, so cancel them too`
          : undefined,
      nextStep: 'Cancelled; the previous files and package are restored.',
    }
  } finally {
    await release()
  }
}

/**
 * Post-start verification for every install that was pending before this host
 * started. Records `verified` or `failed` per entry; never mutates composition.
 */
export async function verify(profile, { bundles, startedBundles = [], actor, since = 0 } = {}) {
  const store = await readStore(profile)
  const eligible = store.entries.filter(
    (entry) => entry.state === 'restart-required' && Date.parse(entry.createdAt) < since,
  )
  if (eligible.length === 0) return { results: [] }

  const results = []
  for (const entry of eligible) {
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

    const found = Array.isArray(bundles) ? bundles.find((bundle) => bundle.name === entry.package.name) : undefined
    if (Array.isArray(bundles)) {
      if (!found) {
        problems.push({ code: 'not-listed', message: `${entry.package.name} is not listed by the plugin manager` })
      } else {
        if (!found.installed) problems.push({ code: 'not-installed', message: 'the profile does not declare this dependency' })
        if (!found.enabled) problems.push({ code: 'not-selected', message: 'the bundle is not selected in the profile' })
        if (found.error) problems.push({ code: 'load-error', message: String(found.error) })
      }
    }
    if (Array.isArray(startedBundles) && startedBundles.length > 0 && !startedBundles.includes(entry.package.name)) {
      problems.push({ code: 'not-started', message: 'the bundle was not among the bundles this process started with' })
    }

    const state = problems.length === 0 ? 'verified' : 'failed'
    entry.state = state
    entry.updatedAt = new Date().toISOString()
    entry.verification = { at: entry.updatedAt, state, problems, actor: actor ?? {} }
    entry.attempts = [...(entry.attempts ?? []), { at: entry.updatedAt, action: 'verify', ok: state === 'verified' }]
    results.push({ id: entry.id, name: entry.package.name, state, problems })
    await appendJournal(profile.paths.journal, {
      profile: profile.dir,
      action: 'verify',
      ok: state === 'verified',
      id: entry.id,
      package: entry.package.name,
      problems,
    })
  }
  await writeStore(profile, store)
  return { results }
}

/** Status for the sidebar panel. */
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
    entries: store.entries.slice(-20),
    backups,
    journal,
  }
}
