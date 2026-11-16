import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'
import {
  HOST_MODULE,
  INCOMPATIBLE_CODE,
  checkManifest,
  hostModuleCandidates,
  incompatibleError,
  loadHostModule,
  openCompatibility,
  readTargetManifest,
} from '../lib/compat.js'
import { install, profileFromDir, queue, readStore, stage } from '../lib/installer.js'

const RUNNING = '0.2.2'
/* The fake host module's app-boot-shaped decision: engines.dsh first. */
const HOST_EXPORTS = `const running = ${JSON.stringify(RUNNING)}
function satisfies(version, range) {
  if (range === '^0.2.0') return version.startsWith('0.2.')
  if (range === '>=0.2.0') return version.localeCompare('0.2.0', undefined, { numeric: true }) >= 0
  return false
}
export function getDshRuntimeVersion() { return running }
export function readProfileVersionExemptions() { return {} }
export function evaluatePluginCompatibility(manifest, exemptions = {}, runtimeVersion = running) {
  const range = manifest?.engines?.dsh
  if (typeof range !== 'string' || satisfies(runtimeVersion, range)) return undefined
  const key = manifest.name + '@' + manifest.version
  return {
    name: manifest.name,
    version: manifest.version,
    runtimeVersion,
    requirements: { 'engines.dsh': range },
    exempted: (exemptions[key] ?? []).includes(runtimeVersion),
  }
}
`

/** The subset of semver ranges these tests declare; the real decision lives in app-boot. */
function satisfies(version, range) {
  if (range === '^0.2.0') return version.startsWith('0.2.')
  if (range === '^99.0.0') return false
  if (range === '>=0.2.0') return version.localeCompare('0.2.0', undefined, { numeric: true }) >= 0
  return false
}

/** A host stand-in with app-boot's shape: engines.dsh decides alone, then DSH peers. */
function compatibilityIssue(manifest, exemptions = {}, runtimeVersion = RUNNING) {
  const key = `${manifest?.name}@${manifest?.version}`
  const requirements = {}
  const engines = manifest?.engines
  if (engines !== undefined && Object.hasOwn(engines, 'dsh')) {
    if (!satisfies(runtimeVersion, engines.dsh)) requirements['engines.dsh'] = engines.dsh
  } else {
    for (const [name, range] of Object.entries(manifest?.peerDependencies ?? {})) {
      if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
      if (!satisfies(runtimeVersion, range)) requirements[name] = range
    }
  }
  if (Object.keys(requirements).length === 0) return undefined
  return {
    name: manifest.name,
    version: manifest.version,
    runtimeVersion,
    requirements,
    exempted: (exemptions[key] ?? []).includes(runtimeVersion),
  }
}

function fakeHost({ exemptions = {}, runtimeVersion = RUNNING } = {}) {
  return {
    getDshRuntimeVersion: () => runtimeVersion,
    readProfileVersionExemptions: () => exemptions,
    evaluatePluginCompatibility: (manifest, map = exemptions, version = runtimeVersion) =>
      compatibilityIssue(manifest, map, version),
  }
}

/** A stand-in for pnpm: saves the dependency and copies a local or fixture registry package. */
function fakePackageManager(dir) {
  const script = path.join(dir, 'fake-pm.mjs')
  return writeFile(
    script,
    `import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
const args = process.argv.slice(2)
const add = args.indexOf('add')
if (add < 0) process.exit(0)
const spec = args[add + 1]
const local = spec.startsWith('file:')
const source = local ? spec.replace(/^file:/, '') : process.env.FAKE_REGISTRY_SOURCE
const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'))
const profile = process.cwd()
await writeFile(path.join(profile, 'pm-argv.json'), JSON.stringify(args))
const pkgPath = path.join(profile, 'package.json')
const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
pkg.dependencies = pkg.dependencies ?? {}
pkg.dependencies[manifest.name] = spec
await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\\n')
const dest = path.join(profile, 'node_modules', manifest.name)
await mkdir(dest, { recursive: true })
await cp(source, dest, { recursive: true })
`,
  ).then(() => script)
}

async function makeBundle(t, facts = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-compat-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: facts.name ?? 'dsh-compat-demo',
      version: facts.version ?? '1.0.0',
      exports: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      ...(facts.engines === undefined ? {} : { engines: facts.engines }),
      ...(facts.peerDependencies === undefined ? {} : { peerDependencies: facts.peerDependencies }),
    }),
  )
  await writeFile(path.join(dir, 'index.js'), 'export {}\n')
  await writeFile(path.join(dir, 'cordis.patch.yml'), '[]\n')
  return dir
}

async function makeProfile(t, pmDir) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-compat-profile-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'p', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {} }),
  )
  const profile = profileFromDir(dir)
  profile.packageManager = { command: process.execPath, args: [await fakePackageManager(pmDir)] }
  return { profile, dir }
}

async function makePmDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-compat-pm-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function makeApp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-compat-app-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const pkg = path.join(dir, 'node_modules', HOST_MODULE)
  await mkdir(pkg, { recursive: true })
  await writeFile(
    path.join(pkg, 'package.json'),
    JSON.stringify({ name: HOST_MODULE, version: RUNNING, type: 'module', exports: './index.js' }),
  )
  await writeFile(path.join(pkg, 'index.js'), HOST_EXPORTS)
  return dir
}

test('hostModuleCandidates prefers the install anchor and includes the app path', () => {
  const candidates = hostModuleCandidates({
    installAnchor: '/app/node_modules/@deepseek-ai/dsh/package.json',
    argv: ['/usr/bin/node', '/app/dsh-desktop-host/lib/index.js', '/app'],
    cwd: '/work/profile',
    env: {},
    moduleUrl: 'file:///work/profile/node_modules/plugin/index.js',
  })
  assert.equal(candidates[0], '/app/node_modules/@deepseek-ai/dsh/package.json')
  assert.ok(candidates.includes('/app/dsh-desktop-host/lib/index.js'))
  assert.ok(candidates.includes('/app'))
  assert.ok(candidates.includes(path.join('/work/profile', 'package.json')))
})

test('loadHostModule resolves the host package and reports a partial one', async (t) => {
  const app = await makeApp(t)
  const loaded = await loadHostModule({ candidates: [app] })
  assert.equal(typeof loaded.host?.evaluatePluginCompatibility, 'function')
  assert.match(loaded.path ?? '', /dsh-app-boot/)

  const partial = await makeApp(t)
  await rm(path.join(partial, 'node_modules', HOST_MODULE, 'index.js'))
  await writeFile(path.join(partial, 'node_modules', HOST_MODULE, 'index.js'), 'export function getDshRuntimeVersion() { return "0.2.2" }\n')
  const unavailable = await loadHostModule({ candidates: [partial] })
  assert.equal(unavailable.host, undefined)
  assert.match(unavailable.warning ?? '', /missing export evaluatePluginCompatibility/)
})

test('loadHostModule skips with a warning when nothing resolves', async () => {
  const loaded = await loadHostModule({ candidates: ['/nonexistent/app/package.json'] })
  assert.equal(loaded.host, undefined)
  assert.match(loaded.warning ?? '', new RegExp(`cannot resolve ${HOST_MODULE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(loaded.warning ?? '', /the install continues/)
})

test('readTargetManifest reads a local directory and a tarball', async (t) => {
  const bundle = await makeBundle(t, { engines: { dsh: '^0.2.0' } })
  assert.equal((await readTargetManifest({ kind: 'local', path: bundle }))?.engines?.dsh, '^0.2.0')

  const stage = await mkdtemp(path.join(os.tmpdir(), 'dsh-compat-tar-'))
  t.after(() => rm(stage, { recursive: true, force: true }))
  await cp(bundle, path.join(stage, 'package'), { recursive: true })
  const tgz = path.join(stage, 'bundle.tgz')
  try {
    execFileSync('tar', ['-czf', tgz, '-C', stage, 'package'], { stdio: 'ignore' })
  } catch {
    t.skip('tar is not available')
    return
  }
  assert.equal((await readTargetManifest({ kind: 'local', path: tgz }))?.engines?.dsh, '^0.2.0')
  assert.equal(await readTargetManifest({ kind: 'registry', spec: 'x' }), undefined)
})

test('openCompatibility and checkManifest keep the host decision and its exemptions', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-compat-unit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const met = { name: 'pkg', version: '1.0.0', engines: { dsh: '^0.2.0' } }
  const unmet = { name: 'pkg', version: '1.0.0', engines: { dsh: '^99.0.0' } }

  const compat = await openCompatibility({ dir }, { host: fakeHost() })
  assert.equal(compat.available, true)
  assert.equal(compat.runtimeVersion, RUNNING)
  assert.equal(checkManifest(compat, met), undefined)
  const refused = checkManifest(compat, unmet)
  assert.deepEqual(refused?.issue?.requirements, { 'engines.dsh': '^99.0.0' })

  const exempt = await openCompatibility(
    { dir },
    { host: fakeHost({ exemptions: { 'pkg@1.0.0': [RUNNING] } }) },
  )
  assert.equal(checkManifest(exempt, unmet), undefined)

  const peer = { name: 'peer-pkg', version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh': '^99.0.0' } }
  assert.deepEqual(checkManifest(compat, peer)?.issue?.requirements, { '@deepseek-ai/dsh': '^99.0.0' })
})

test('openCompatibility resolves the host from the profile install anchor', async (t) => {
  const app = await makeApp(t)
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-compat-anchor-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const compat = await openCompatibility({
    dir,
    installAnchor: path.join(app, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  })
  assert.equal(compat.available, true)
  assert.equal(compat.runtimeVersion, RUNNING)
  assert.deepEqual(
    checkManifest(compat, { name: 'pkg', version: '1.0.0', engines: { dsh: '^99.0.0' } })?.issue?.requirements,
    { 'engines.dsh': '^99.0.0' },
  )
})

test('an unresolvable host skips the check with a warning', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-compat-skip-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const warnings = []
  const compat = await openCompatibility(
    { dir },
    { loadHost: async () => ({ host: undefined, warning: 'cannot resolve host; the install continues' }), onWarning: (m) => warnings.push(m) },
  )
  assert.equal(compat.available, false)
  assert.deepEqual(warnings, ['cannot resolve host; the install continues'])
  assert.equal(checkManifest(compat, { name: 'pkg', version: '1.0.0', engines: { dsh: '^99.0.0' } }), undefined)

  const thrown = await openCompatibility({ dir }, { loadHost: async () => { throw new Error('broken loader') } })
  assert.equal(thrown.available, false)
  assert.match(thrown.warning ?? '', /broken loader/)
})

test('incompatibleError carries the refusal code and package details', () => {
  const error = incompatibleError({
    name: 'pkg',
    version: '1.0.0',
    runtimeVersion: RUNNING,
    requirements: { 'engines.dsh': '^99.0.0' },
    exempted: false,
  })
  assert.equal(error.code, INCOMPATIBLE_CODE)
  assert.deepEqual(error.incompatible, [
    { name: 'pkg', version: '1.0.0', runtimeVersion: RUNNING, requirements: { 'engines.dsh': '^99.0.0' } },
  ])
  assert.match(error.message, /^Plugin pkg@1\.0\.0 is incompatible with dsh 0\.2\.2/)
  assert.match(error.message, /exact-version exemption/)
})

test('stage refuses an incompatible local bundle before pnpm writes anything', async (t) => {
  const pmDir = await makePmDir(t)
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t, { engines: { dsh: '^99.0.0' } })
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  await assert.rejects(
    () => stage(profile, {}, { compatibility: { host: fakeHost() } }),
    (error) => error.code === INCOMPATIBLE_CODE,
  )
  await assert.rejects(() => readFile(path.join(dir, 'pm-argv.json'), 'utf8'), { code: 'ENOENT' })
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
  const store = await readStore(profile)
  assert.equal(store.entries.length, 1)
  assert.equal(store.entries[0].state, 'pending')
})

test('stage installs a bundle whose engines.dsh range is met', async (t) => {
  const pmDir = await makePmDir(t)
  const { profile } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t, { engines: { dsh: '^0.2.0' } })
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const result = await stage(profile, {}, { compatibility: { host: fakeHost() } })
  assert.equal(result.staged[0].state, 'restart-required')
  assert.equal(result.warnings, undefined)
})

test('stage installs an incompatible range when the exact pair is exempted', async (t) => {
  const pmDir = await makePmDir(t)
  const { profile } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t, { engines: { dsh: '^99.0.0' } })
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const result = await stage(profile, {}, {
    compatibility: { host: fakeHost({ exemptions: { 'dsh-compat-demo@1.0.0': [RUNNING] } }) },
  })
  assert.equal(result.staged[0].state, 'restart-required')
})

test('stage skips the check and reports a warning when the host cannot be resolved', async (t) => {
  const pmDir = await makePmDir(t)
  const { profile } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t, { engines: { dsh: '^99.0.0' } })
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const result = await stage(profile, {}, {
    compatibility: {
      loadHost: async () => ({ host: undefined, warning: 'dsh version compatibility was not checked: cannot resolve host; the install continues' }),
    },
  })
  assert.equal(result.staged[0].state, 'restart-required')
  assert.deepEqual(result.warnings, [
    'dsh version compatibility was not checked: cannot resolve host; the install continues',
  ])
})

test('stage reads a local tarball manifest before pnpm runs', async (t) => {
  const pmDir = await makePmDir(t)
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t, { engines: { dsh: '^99.0.0' } })
  const parent = await mkdtemp(path.join(os.tmpdir(), 'dsh-compat-pack-'))
  t.after(() => rm(parent, { recursive: true, force: true }))
  await cp(bundle, path.join(parent, 'package'), { recursive: true })
  const tgz = path.join(parent, 'bundle.tgz')
  try {
    execFileSync('tar', ['-czf', tgz, '-C', parent, 'package'], { stdio: 'ignore' })
  } catch {
    t.skip('tar is not available')
    return
  }
  await queue(profile, { target: tgz }, { allowedRoots: [os.tmpdir()] })
  await assert.rejects(
    () => stage(profile, {}, { compatibility: { host: fakeHost() } }),
    (error) => error.code === INCOMPATIBLE_CODE
      && error.incompatible?.[0]?.requirements?.['engines.dsh'] === '^99.0.0',
  )
  await assert.rejects(() => readFile(path.join(dir, 'pm-argv.json'), 'utf8'), { code: 'ENOENT' })
})

test('stage checks the installed manifest for a registry target after pnpm', async (t) => {
  const pmDir = await makePmDir(t)
  const { profile, dir } = await makeProfile(t, pmDir)
  const source = await makeBundle(t, { name: 'dsh-registry-demo', engines: { dsh: '^99.0.0' } })
  profile.packageManager.env = { FAKE_REGISTRY_SOURCE: source }
  await queue(profile, { target: 'dsh-registry-demo' }, { allowedRoots: [os.tmpdir()] })
  await assert.rejects(
    () => stage(profile, {}, { compatibility: { host: fakeHost() } }),
    (error) => error.code === INCOMPATIBLE_CODE
      && error.incompatible?.[0]?.name === 'dsh-registry-demo',
  )
  /* pnpm did run, but the profile dependency it saved went back. */
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies['dsh-registry-demo'], undefined)
  const store = await readStore(profile)
  assert.equal(store.entries[0].state, 'pending')
})

test('install forwards the skipped-check warning to the change result', async (t) => {
  const pmDir = await makePmDir(t)
  const { profile } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  const warning = 'dsh version compatibility was not checked: cannot resolve host; the install continues'
  const result = await install(profile, { target: bundle }, {
    allowedRoots: [os.tmpdir()],
    compatibility: { loadHost: async () => ({ host: undefined, warning }) },
  })
  assert.deepEqual(result.warnings, [warning])
})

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

test('installBundle returns a failed ChangeResult with incompatible details', async (t) => {
  const app = await makeApp(t)
  const pmDir = await makePmDir(t)
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t, { engines: { dsh: '^99.0.0' } })
  const raw = {
    installBundle() { return { original: true } },
    removeBundle() { return { removed: true } },
    setBundleEnabled() { return { enabled: true } },
    setPluginEnabled() { return { enabled: true } },
    setVersionExemption() { return { ok: true } },
    listBundles: async () => [],
  }
  const manager = traceable(raw)
  const disposers = []
  const managerCtx = {
    pluginManager: manager,
    logger: { warn() {} },
    effect(fn) { const dispose = fn(); disposers.push(dispose); return dispose },
  }
  const ctx = {
    profileContext: { dir, name: 'profile', packageManager: profile.packageManager },
    inject(names, callback) {
      if (names.includes('pluginManager')) return callback(managerCtx)
      return undefined
    },
    get(name) {
      return name === 'pluginManager' ? manager : undefined
    },
    emit() {},
    logger: { warn() {} },
  }
  /* The index has no injection point for the host module: resolve it the way
   * the app does, from a path in argv. */
  process.argv.push(app)
  t.after(() => {
    const index = process.argv.lastIndexOf(app)
    if (index >= 0) process.argv.splice(index, 1)
  })
  apply(ctx, { allowedRoots: [os.tmpdir()] })
  const result = await manager.installBundle(`file:${bundle}`)
  assert.equal(result.application, 'failed')
  assert.equal(result.changed, false)
  assert.equal(result.error.code, 'incompatible-version')
  assert.deepEqual(result.error.incompatible, [
    { name: 'dsh-compat-demo', version: '1.0.0', runtimeVersion: RUNNING, requirements: { 'engines.dsh': '^99.0.0' } },
  ])
  await assert.rejects(() => readFile(path.join(dir, 'pm-argv.json'), 'utf8'), { code: 'ENOENT' })
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies['dsh-compat-demo'], undefined)
  const store = await readStore(profile)
  assert.equal(store.entries.length, 0)
  for (const dispose of disposers.reverse()) dispose?.()
})
