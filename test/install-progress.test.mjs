import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'
import { profileFromDir, queue, readStore, stage } from '../lib/installer.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check, { timeoutMs = 8_000, intervalMs = 10 } = {}) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for a condition')
    await sleep(intervalMs)
  }
}

/**
 * A stand-in for pnpm. It prints a resolving line, optionally sleeps, then
 * copies a local bundle into the profile and saves the dependency — a slow run
 * that cancellation has to interrupt.
 */
async function fakePackageManager(dir) {
  const script = path.join(dir, 'fake-slow-pm.mjs')
  await writeFile(script, `import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
const args = process.argv.slice(2)
const add = args.indexOf('add')
if (add < 0) process.exit(0)
const spec = args[add + 1]
const source = spec.replace(/^file:/, '')
const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'))
process.stdout.write('resolving ' + manifest.name + '\\n')
const delay = Number(process.env.FAKE_SLOW_MS ?? 0)
if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
process.stderr.write('installing ' + manifest.name + '\\n')
const profile = process.cwd()
const pkgPath = path.join(profile, 'package.json')
const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
pkg.dependencies = pkg.dependencies ?? {}
pkg.dependencies[manifest.name] = spec
await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\\n')
const dest = path.join(profile, 'node_modules', manifest.name)
await mkdir(dest, { recursive: true })
await cp(source, dest, { recursive: true })
process.stdout.write('added ' + manifest.name + '\\n')
`)
  return script
}

/**
 * A stand-in for `git`: it records its command line, prints the configured
 * failure text on stderr, optionally waits, then exits with the configured
 * status. Prepending its directory to PATH is the only way to make the check's
 * `git ls-remote` find it, and the test restores PATH afterwards.
 */
async function fakeGit(t, { exitCode = 1, stderr = '', sleepMs = 0 } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-progress-git-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const argvLog = path.join(dir, 'git-argv.log')
  const script = path.join(dir, 'git')
  const lines = ['#!/bin/sh', `printf '%s\\n' "$*" >> "$FAKE_GIT_LOG"`]
  if (sleepMs > 0) lines.push(`sleep ${Math.ceil(sleepMs / 1000)}`)
  if (stderr !== '') lines.push(`printf '%s' "$FAKE_GIT_STDERR" >&2`)
  lines.push(`exit ${exitCode}`)
  await writeFile(script, `${lines.join('\n')}\n`)
  await chmod(script, 0o755)
  const previousPath = process.env.PATH
  process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ''}`
  t.after(() => {
    process.env.PATH = previousPath
  })
  return { dir, argvLog, env: { FAKE_GIT_LOG: argvLog, FAKE_GIT_STDERR: stderr } }
}

async function makeBundle(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-progress-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-progress-demo',
    version: '1.0.0',
    exports: './index.js',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(path.join(dir, 'index.js'), 'export {}\n')
  await writeFile(path.join(dir, 'cordis.patch.yml'), '[]\n')
  return dir
}

/** A proxy with the Cordis traceable-service identity behavior. */
function traceable(raw) {
  let proxy
  proxy = new Proxy(raw, {
    get(target, prop) {
      if (prop === Symbol.for('cordis.original')) return target
      const value = target[prop]
      return typeof value === 'function' ? (...args) => value.apply(proxy, args) : value
    },
    set(target, prop, value) {
      target[prop] = value
      return true
    },
    getOwnPropertyDescriptor(target, prop) {
      return Object.getOwnPropertyDescriptor(target, prop)
    },
  })
  return proxy
}

async function harness(t, { slowMs = 0, activationTimeoutMs = 5_000, pmEnv = {}, config = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-progress-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profileDir = path.join(dir, 'profile')
  await mkdir(profileDir)
  const initialManifest = JSON.stringify({
    name: 'profile',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    dependencies: {},
  })
  await writeFile(path.join(profileDir, 'package.json'), initialManifest)
  const bundle = await makeBundle(t)
  const pmScript = await fakePackageManager(dir)
  const events = []
  const disposers = []
  const raw = {
    installBundle() { return { original: true } },
    removeBundle() { return { removed: true } },
    setBundleEnabled() { return { enabled: true } },
    setPluginEnabled() { return { enabled: true } },
    setVersionExemption() { return { ok: true } },
    updateBundle() { return { updated: true } },
    waitForInstall() { return null },
    cancelInstall() { return { status: 'not-running' } },
    listBundles: async () => [],
  }
  const manager = traceable(raw)
  const managerCtx = {
    pluginManager: manager,
    logger: { warn() {} },
    effect(fn) { const dispose = fn(); disposers.push(dispose); return dispose },
  }
  const ctx = {
    profileContext: {
      dir: profileDir,
      name: 'profile',
      packageManager: {
        command: process.execPath,
        args: [pmScript],
        env: { FAKE_SLOW_MS: String(slowMs), ...pmEnv },
      },
    },
    inject(names, callback) {
      if (names.includes('pluginManager')) return callback(managerCtx)
      return undefined
    },
    get(name) {
      return name === 'pluginManager' ? manager : undefined
    },
    emit(event, payload) {
      events.push({ event, payload })
    },
    logger: { warn() {} },
  }
  apply(ctx, { allowedRoots: [os.tmpdir()], activationTimeoutMs, ...config })
  t.after(() => {
    for (const dispose of [...disposers].reverse()) dispose?.()
  })
  return {
    dir,
    profileDir,
    bundle,
    manager,
    raw,
    events,
    initialManifest,
    logs: () => events.filter((item) => item.event === 'plugin-manager/install-log').map((item) => item.payload),
    states: () => events.filter((item) => item.event === 'plugin-manager/install-state').map((item) => item.payload),
  }
}

test('an install streams pnpm output and announces installing then applying', async (t) => {
  const h = await harness(t, { slowMs: 30 })
  const requestId = 'request-progress'
  const resultPromise = h.manager.installBundle(`file:${h.bundle}`, { requestId })
  const waiting = h.manager.waitForInstall(requestId)
  assert.equal(typeof waiting?.then, 'function')
  const result = await resultPromise
  assert.equal(result.application, 'applied')
  assert.equal(result.pending, true)
  assert.equal(result.bundle, 'dsh-progress-demo')

  const settled = await waiting
  assert.equal(settled.application, 'applied')
  assert.equal(settled.bundle, 'dsh-progress-demo')

  assert.deepEqual(h.states().map((state) => state.phase), ['installing', 'applying'])
  assert.ok(h.states().every((state) => state.requestId === requestId))
  /* No registry was chosen, so no attempt is claimed. */
  assert.equal(h.states()[0].attempt, undefined)

  const logs = h.logs()
  assert.ok(logs.length > 0)
  assert.ok(logs.every((chunk) => chunk.requestId === requestId))
  assert.ok(logs.every((chunk) => typeof chunk.jobId === 'string' && chunk.jobId !== ''))
  assert.ok(logs.every((chunk) => Array.isArray(chunk.argv) && chunk.argv[0] === 'pnpm' && chunk.argv.includes('add')))
  assert.ok(logs.every((chunk) => chunk.cwd === h.profileDir))
  assert.ok(logs.some((chunk) => chunk.stream === 'stdout' && chunk.text.includes('resolving dsh-progress-demo')))
  assert.ok(logs.some((chunk) => chunk.stream === 'stderr' && chunk.text.includes('installing dsh-progress-demo')))
  const terminal = logs.filter((chunk) => chunk.exitCode !== undefined)
  assert.equal(terminal.length, 1)
  assert.equal(terminal[0].exitCode, 0)
  assert.equal(terminal[0].text, '')
  /* One run means one job id. */
  assert.equal(new Set(logs.map((chunk) => chunk.jobId)).size, 1)

  /* The request stays visible while the activation runs, then is forgotten. */
  await until(() => h.manager.waitForInstall(requestId) === null)
})

test('cancelInstall stops a running pnpm, restores the profile and reports cancelled', async (t) => {
  const h = await harness(t, { slowMs: 60_000 })
  const requestId = 'request-cancel'
  const before = await readFile(path.join(h.profileDir, 'package.json'), 'utf8')
  const startedAt = Date.now()
  const resultPromise = h.manager.installBundle(`file:${h.bundle}`, { requestId })
  await until(() => h.logs().some((chunk) => chunk.stream === 'stdout' && chunk.text.includes('resolving')))

  const cancellation = await h.manager.cancelInstall(requestId)
  assert.deepEqual(cancellation, { status: 'cancelled' })
  assert.ok(Date.now() - startedAt < 10_000, 'cancellation waits for pnpm to exit')
  const result = await resultPromise
  assert.equal(result.application, 'cancelled')
  assert.equal(result.changed, false)
  assert.equal(result.stage, 'install')
  assert.equal(result.target, `file:${h.bundle}`)
  assert.equal(result.bundle, undefined)

  /* The files snapshot went back; nothing of the run remains selected. */
  assert.equal(await readFile(path.join(h.profileDir, 'package.json'), 'utf8'), before)
  const storePath = path.join(h.profileDir, '.safe-install', 'pending.json')
  const store = await readFile(storePath, 'utf8').then((text) => JSON.parse(text), () => undefined)
  assert.deepEqual(store?.entries ?? [], [])

  const phases = h.states().map((state) => state.phase)
  assert.deepEqual(phases, ['installing', 'cancelling'])
  const terminal = h.logs().filter((chunk) => chunk.exitCode !== undefined)
  assert.equal(terminal.length, 1)
  assert.equal(terminal[0].exitCode, null)
  /* A cancelled request is no longer active. */
  assert.equal(await h.manager.waitForInstall(requestId), null)
})

test('cancelInstall before pnpm starts settles without waiting for the queued install', async (t) => {
  const h = await harness(t, { slowMs: 60_000 })
  const first = h.manager.installBundle(`file:${h.bundle}`, { requestId: 'request-first' })
  await until(() => h.logs().some((chunk) => chunk.requestId === 'request-first'))

  const secondId = 'request-second'
  const second = h.manager.installBundle(`file:${h.bundle}`, { requestId: secondId })
  const startedAt = Date.now()
  const cancellation = await h.manager.cancelInstall(secondId)
  assert.deepEqual(cancellation, { status: 'cancelled' })
  assert.ok(Date.now() - startedAt < 2_000, 'a queued install cancels without waiting for the active run')
  assert.equal((await second).application, 'cancelled')
  assert.deepEqual(
    h.states().filter((state) => state.requestId === secondId).map((state) => state.phase),
    ['installing', 'cancelling'],
  )
  /* The second call never wrote, and never ran pnpm. */
  const before = await readFile(path.join(h.profileDir, 'package.json'), 'utf8')
  assert.equal(before, h.initialManifest)

  assert.deepEqual(await h.manager.cancelInstall('request-first'), { status: 'cancelled' })
  assert.equal((await first).application, 'cancelled')
  assert.equal(await readFile(path.join(h.profileDir, 'package.json'), 'utf8'), h.initialManifest)
})

test('cancelInstall is too late once the bundle is applying', async (t) => {
  const h = await harness(t, { slowMs: 0 })
  const requestId = 'request-applying'
  const result = await h.manager.installBundle(`file:${h.bundle}`, { requestId })
  assert.equal(result.application, 'applied')
  assert.equal(result.pending, true)
  const cancellation = await h.manager.cancelInstall(requestId)
  assert.deepEqual(cancellation, { status: 'too-late' })
  await until(() => h.manager.waitForInstall(requestId) === null)
  assert.ok(!h.states().some((state) => state.phase === 'cancelling'))
})

test('cancelInstall reports not-running for an unknown request id', async (t) => {
  const h = await harness(t, { slowMs: 0 })
  assert.deepEqual(await h.manager.cancelInstall('no-such-request'), { status: 'not-running' })
  assert.equal(await h.manager.waitForInstall('no-such-request'), null)
})

test('a stage whose signal is already aborted restores the profile and leaves the entry queued', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-progress-stage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const initial = JSON.stringify({
    name: 'profile',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    dependencies: {},
  })
  await writeFile(path.join(dir, 'package.json'), initial)
  const bundle = await makeBundle(t)
  const pmScript = await fakePackageManager(dir)
  const profile = profileFromDir(dir)
  profile.packageManager = { command: process.execPath, args: [pmScript], env: { FAKE_SLOW_MS: '0' } }
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => stage(profile, {}, { signal: controller.signal }), /installation cancelled/)
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), initial)
  const store = await readStore(profile)
  assert.equal(store.entries[0].state, 'pending')
})

test('installing names the one registry attempt when the caller chose one', async (t) => {
  const h = await harness(t, { slowMs: 0 })
  const requestId = 'request-attempt'
  const result = await h.manager.installBundle(`file:${h.bundle}`, {
    requestId,
    registry: 'https://Registry.Example.com/mirror',
  })
  assert.equal(result.application, 'applied')
  assert.deepEqual(h.states(), [
    {
      requestId,
      phase: 'installing',
      /* Core announces a normalized registry; the safe path asks this one registry once. */
      attempt: { registry: 'https://registry.example.com/mirror/', index: 1, total: 1 },
    },
    { requestId, phase: 'applying' },
  ])
  await until(() => h.manager.waitForInstall(requestId) === null)
})

test('waitForInstall resolves the failed result of a non-cancellation failure', async (t) => {
  const h = await harness(t, { slowMs: 0 })
  const requestId = 'request-failed'
  const spec = `file:${path.join(h.dir, 'missing-bundle')}`
  const call = h.manager.installBundle(spec, { requestId })
  /* The control is registered synchronously, so this sees the active request. */
  const waiting = h.manager.waitForInstall(requestId)
  assert.equal(typeof waiting?.then, 'function')

  const [result, recovered] = await Promise.all([call, waiting])
  assert.equal(result.application, 'failed')
  assert.equal(result.stage, 'install')
  assert.equal(result.target, spec)
  assert.equal(result.changed, false)
  assert.equal(result.error.code, 'operation-error')
  assert.match(result.error.diagnostic, /does not exist/)
  /* The active request reports the same failed change result the call returns. */
  assert.equal(recovered, result)
  /* The result is visible for the active request, which is dropped once it settles. */
  assert.equal(await h.manager.waitForInstall(requestId), null)
  assert.deepEqual(h.states().map((state) => state.phase), ['installing'])
  assert.equal(await readFile(path.join(h.profileDir, 'package.json'), 'utf8'), h.initialManifest)
})

test('a GitHub install streams the failed connection check instead of running pnpm', async (t) => {
  const stderr = "fatal: unable to access 'https://github.com/owner/repo/': Could not resolve host: github.com\n"
  const git = await fakeGit(t, { stderr })
  const h = await harness(t, { slowMs: 0, pmEnv: git.env })
  const requestId = 'request-github'
  const result = await h.manager.installBundle('github:owner/repo#0123456789abcdef0123456789abcdef01234567', { requestId })

  assert.equal(result.application, 'failed')
  assert.equal(result.changed, false)
  assert.equal(result.failedAt, 'spec-host')
  assert.equal(result.error.code, 'operation-error')
  assert.match(result.error.diagnostic, /Could not resolve host: github\.com/)
  assert.equal(result.packageResult.kind, 'network')
  assert.equal(result.packageResult.exitCode, 1)
  assert.equal(result.packageResult.logPath, '')
  assert.deepEqual(h.states().map((state) => state.phase), ['installing'])

  const logs = h.logs()
  assert.equal(logs.length, 1)
  assert.equal(logs[0].requestId, requestId)
  assert.equal(logs[0].cwd, h.profileDir)
  assert.equal(logs[0].stream, 'stderr')
  assert.equal(logs[0].exitCode, 1)
  assert.match(logs[0].text, /Could not resolve host: github\.com/)
  assert.deepEqual(logs[0].argv, [
    'git', '-c', 'credential.helper=', 'ls-remote', '--', 'https://github.com/owner/repo', 'HEAD',
  ])
  assert.equal(typeof logs[0].jobId, 'string')

  /* pnpm never ran and the profile was not written. */
  assert.equal(await readFile(path.join(h.profileDir, 'package.json'), 'utf8'), h.initialManifest)
  assert.match(await readFile(git.argvLog, 'utf8'), /ls-remote -- https:\/\/github\.com\/owner\/repo HEAD/)
})

test('a GitHub check that outlives its deadline fails as a timeout', async (t) => {
  const git = await fakeGit(t, { sleepMs: 5_000 })
  const h = await harness(t, { slowMs: 0, pmEnv: git.env, config: { githubConnectionTimeoutMs: 1_000 } })
  const startedAt = Date.now()
  const requestId = 'request-github-timeout'
  const result = await h.manager.installBundle('github:owner/repo', { requestId })

  assert.equal(result.application, 'failed')
  assert.equal(result.packageResult.kind, 'timeout')
  assert.equal(result.packageResult.timedOut, true)
  assert.match(result.error.diagnostic, /timed out after 1000ms/)
  assert.ok(Date.now() - startedAt >= 900)
  const [chunk] = h.logs()
  assert.equal(chunk.exitCode, null)
  assert.match(chunk.text, /timed out after 1000ms/)
  assert.deepEqual(h.states().map((state) => state.phase), ['installing'])
})

test('cancelInstall stops a running GitHub check as a cancellation', async (t) => {
  const git = await fakeGit(t, { sleepMs: 60_000 })
  const h = await harness(t, { slowMs: 0, pmEnv: git.env })
  const requestId = 'request-github-cancel'
  const call = h.manager.installBundle('github:owner/repo', { requestId })
  await until(() => existsSync(git.argvLog))

  const startedAt = Date.now()
  assert.deepEqual(await h.manager.cancelInstall(requestId), { status: 'cancelled' })
  assert.ok(Date.now() - startedAt < 10_000, 'cancelling the check waits for git to exit')
  const result = await call
  assert.equal(result.application, 'cancelled')
  assert.equal(result.changed, false)
  assert.deepEqual(h.states().map((state) => state.phase), ['installing', 'cancelling'])
  /* A stopped check is not a failure, so it streams no run. */
  assert.deepEqual(h.logs(), [])
  assert.equal(await readFile(path.join(h.profileDir, 'package.json'), 'utf8'), h.initialManifest)
})
