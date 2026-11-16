import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'
import { approveBuilds, readPolicy, recordPendingBuilds } from '../lib/build-approval.js'
import { addPackage, drop, profileFromDir, queue, readStore, stage } from '../lib/installer.js'

/**
 * A stand-in for pnpm. It always saves the dependency and copies a local
 * directory into node_modules. With `FAKE_BLOCKED_BUILD` naming the package,
 * it instead reports an ignored build script and exits 1 unless the profile's
 * `allowBuilds` policy has approved that package; an approved run writes
 * `FAKE_BUILD_MARKER` to prove the script actually ran.
 */
function fakePackageManager(dir) {
  const script = path.join(dir, 'fake-pm.mjs')
  return writeFile(script, String.raw`import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
const args = process.argv.slice(2)
const add = args.indexOf('add')
if (add < 0) process.exit(0)
const spec = args[add + 1]
const local = spec.startsWith('file:')
const source = spec.replace(/^file:/, '')
const manifest = local
  ? JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'))
  : { name: process.env.FAKE_REGISTRY_NAME ?? 'registry-demo', version: '1.0.0' }
const profile = process.cwd()
await writeFile(path.join(profile, 'pm-argv.json'), JSON.stringify(args))
const name = manifest.name
if (process.env.FAKE_FAIL_EXIT !== undefined) {
  process.stderr.write('ERR_PNPM_FETCH_404 not found\n')
  process.exit(Number(process.env.FAKE_FAIL_EXIT))
}
const blocked = process.env.FAKE_BLOCKED_BUILD
if (blocked !== undefined && blocked === name) {
  let policy = ''
  try { policy = await readFile(path.join(profile, 'pnpm-workspace.yaml'), 'utf8') } catch {}
  const approved = policy.split('\n').some((line) => {
    const trimmed = line.trim()
    return trimmed === name + ': true' || trimmed === '"' + name + '": true'
  })
  if (!approved) {
    process.stderr.write('\nIgnored build scripts: ' + name + '\n')
    process.exit(1)
  }
  const marker = process.env.FAKE_BUILD_MARKER
  if (marker !== undefined) await writeFile(marker, 'ran\n')
}
const pkgPath = path.join(profile, 'package.json')
const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
pkg.dependencies = pkg.dependencies ?? {}
pkg.dependencies[name] = spec
await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
const dest = path.join(profile, 'node_modules', name)
await mkdir(dest, { recursive: true })
if (local) await cp(source, dest, { recursive: true })
else await writeFile(path.join(dest, 'package.json'), JSON.stringify({ name, version: manifest.version }))
`).then(() => script)
}

async function makeBundle(t, name = 'dsh-build-demo') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      exports: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
  )
  await writeFile(path.join(dir, 'index.js'), 'export {}\n')
  await writeFile(path.join(dir, 'cordis.patch.yml'), '[]\n')
  return dir
}

async function makeProfile(t, pmDir, env = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-profile-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'p', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {} }),
  )
  const profile = profileFromDir(dir)
  profile.packageManager = { command: process.execPath, args: [await fakePackageManager(pmDir)], env }
  return { profile, dir }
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

async function managerHarness(t, { dir, pm }, config = {}) {
  const raw = {
    installBundle() { return { original: true } },
    removeBundle() { return { removed: true } },
    setBundleEnabled() { return { enabled: true } },
    setPluginEnabled() { return { enabled: true } },
    setVersionExemption() { return { ok: true } },
    updateBundle() { return { updated: true } },
    listBundles: async () => [],
  }
  const manager = traceable(raw)
  const disposers = []
  const managerCtx = {
    pluginManager: manager,
    logger: { warn() {} },
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
  }
  const ctx = {
    profileContext: { dir, name: 'profile', packageManager: pm },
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
  apply(ctx, { allowedRoots: [os.tmpdir()], ...config })
  t.after(() => {
    for (const dispose of disposers.reverse()) dispose?.()
  })
  return { manager, raw }
}

test('a failed stage records blocked builds and a later approved stage runs the script', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const marker = path.join(pmDir, 'build-script-ran')
  const { profile, dir } = await makeProfile(t, pmDir, {
    FAKE_BLOCKED_BUILD: 'dsh-build-demo',
    FAKE_BUILD_MARKER: marker,
  })
  const bundle = await makeBundle(t)
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  const queued = await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })

  let failure
  await assert.rejects(
    () => stage(profile, { id: queued.id }),
    (error) => {
      failure = error
      return error.packageManagerFailure === true && /Ignored build scripts/.test(error.message)
    },
  )
  assert.deepEqual(failure.pendingBuilds, ['dsh-build-demo'])
  assert.equal(failure.exitCode, 1)
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
  const policy = await readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')
  assert.match(policy, /^  dsh-build-demo: set this to true or false$/m)
  let argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.ok(!argv.includes('--ignore-scripts'))
  assert.ok(!argv.includes('--dangerously-allow-all-builds'))
  await assert.rejects(() => readFile(marker), /ENOENT/)

  await drop(profile, { id: queued.id })
  await approveBuilds(profile.dir, ['dsh-build-demo'])
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const result = await stage(profile, {})
  assert.equal(result.staged.length, 1)
  assert.equal(result.staged[0].state, 'restart-required')
  argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.ok(!argv.includes('--ignore-scripts'))
  assert.equal((await readFile(marker, 'utf8')).trim(), 'ran')
  assert.equal((await readStore(profile)).entries[0].state, 'restart-required')
})

test('the patched installBundle surfaces pendingBuilds and accepts approvedBuilds', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const marker = path.join(pmDir, 'build-script-ran')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-service-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'profile', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {} }),
  )
  const pm = {
    command: process.execPath,
    args: [await fakePackageManager(pmDir)],
    env: { FAKE_BLOCKED_BUILD: 'dsh-build-demo', FAKE_BUILD_MARKER: marker },
  }
  const { manager } = await managerHarness(t, { dir, pm })
  const bundle = await makeBundle(t)
  const spec = `file:${bundle}`

  const first = await manager.installBundle(spec)
  assert.equal(first.application, 'failed')
  assert.deepEqual(first.pendingBuilds, ['dsh-build-demo'])
  assert.equal(first.packageResult.kind, 'build-blocked')
  assert.equal(first.error.code, 'operation-error')
  assert.equal(first.changed, true)
  assert.equal(first.target, spec)
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies['dsh-build-demo'], undefined)
  assert.match(await readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'), /dsh-build-demo: set this to true or false/)

  const second = await manager.installBundle(spec, { approvedBuilds: ['dsh-build-demo'] })
  assert.equal(second.application, 'restart-required')
  assert.deepEqual(second.approvedBuilds, ['dsh-build-demo'])
  assert.equal(second.bundle, 'dsh-build-demo')
  assert.equal(second.changed, true)
  assert.equal((await readFile(marker, 'utf8')).trim(), 'ran')
  const argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.ok(!argv.includes('--ignore-scripts'))
  assert.ok(!argv.includes('--dangerously-allow-all-builds'))
  assert.match(await readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'), /^  dsh-build-demo: true$/m)
  assert.deepEqual((await readPolicy(dir)).pending, [])

  const third = await manager.installBundle(spec, { approvedBuilds: ['dsh-build-demo'] })
  assert.equal(third.application, 'failed')
  assert.equal(third.error.code, 'stale-approval')
  assert.equal(third.changed, false)
  assert.equal(third.pendingBuilds, undefined)
  assert.equal(third.approvedBuilds, undefined)
})

test('approvedBuilds names that are not pending refuse the install before pnpm runs', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const { manager } = await managerHarness(t, { dir, pm: profile.packageManager })
  const bundle = await makeBundle(t, 'dsh-build-stale')
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')

  const result = await manager.installBundle(`file:${bundle}`, { approvedBuilds: ['not-pending'] })
  assert.equal(result.application, 'failed')
  assert.equal(result.error.code, 'stale-approval')
  assert.equal(result.changed, false)
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
  await assert.rejects(() => readFile(path.join(dir, 'pm-argv.json')), /ENOENT/)
  assert.deepEqual((await readStore(profile)).entries, [])
})

test('a persisted approval lets a later install run without approvedBuilds', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const { manager } = await managerHarness(t, { dir, pm: profile.packageManager })
  await recordPendingBuilds(dir, 'Ignored build scripts: some-native-dep\n')
  await approveBuilds(dir, ['some-native-dep'])

  const bundle = await makeBundle(t, 'dsh-build-other')
  const result = await manager.installBundle(`file:${bundle}`)
  assert.equal(result.application, 'restart-required')
  const argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.ok(!argv.includes('--ignore-scripts'))
})

test('a failed run reports earlier pending builds without claiming a change', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir, { FAKE_FAIL_EXIT: '1' })
  await recordPendingBuilds(dir, 'Ignored build scripts: earlier-native\n')
  const { manager } = await managerHarness(t, { dir, pm: profile.packageManager })
  const bundle = await makeBundle(t, 'dsh-build-unreachable')

  const result = await manager.installBundle(`file:${bundle}`)
  assert.equal(result.application, 'failed')
  assert.deepEqual(result.pendingBuilds, ['earlier-native'])
  assert.equal(result.changed, false)
  assert.equal(result.packageResult.kind, undefined)
  assert.equal(result.packageResult.exitCode, 1)
  assert.equal(result.error.code, 'operation-error')
})

test('runScripts passes pnpm\'s allow-all switch and the default leaves the policy alone', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  const target = { kind: 'local', spec: `file:${bundle}` }

  await addPackage(profile, target, {})
  let argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.ok(!argv.includes('--ignore-scripts'))
  assert.ok(!argv.includes('--dangerously-allow-all-builds'))

  await addPackage(profile, target, { runScripts: true })
  argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.ok(argv.includes('--dangerously-allow-all-builds'))
  assert.ok(!argv.includes('--ignore-scripts'))
})

test('a recorded approval survives a later non-package failure without looking stale', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  await recordPendingBuilds(dir, 'Ignored build scripts: registry-demo\n')
  const { manager } = await managerHarness(t, { dir, pm: profile.packageManager })

  const result = await manager.installBundle('registry-demo@1.0.0', { approvedBuilds: ['registry-demo'] })
  assert.equal(result.application, 'failed')
  assert.deepEqual(result.approvedBuilds, ['registry-demo'])
  assert.equal(result.changed, true)
  assert.match(result.error.diagnostic, /not an installable bundle/)
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies['registry-demo'], undefined)

  await assert.rejects(
    () => manager.installBundle('registry-demo@1.0.0'),
    (error) => error.code !== 'stale-approval' && /not an installable bundle/.test(error.message),
  )
})
