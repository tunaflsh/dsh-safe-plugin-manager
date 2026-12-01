import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'

async function fakePackageManager(dir) {
  const script = path.join(dir, 'fake-pm.mjs')
  await writeFile(script, `import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
const args = process.argv.slice(2)
const add = args.indexOf('add')
if (add < 0) process.exit(0)
const spec = args[add + 1]
const source = spec.replace(/^file:/, '')
const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'))
const profile = process.cwd()
const pkgPath = path.join(profile, 'package.json')
const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
pkg.dependencies = pkg.dependencies ?? {}
pkg.dependencies[manifest.name] = spec
await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\\n')
const dest = path.join(profile, 'node_modules', manifest.name)
await mkdir(dest, { recursive: true })
await cp(source, dest, { recursive: true })
`)
  return { command: process.execPath, args: [script] }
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

test('apply patches installBundle through a traceable proxy and restores it', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-service-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'profile', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {},
  }))
  const bundle = path.join(dir, 'bundle')
  await mkdir(bundle)
  await writeFile(path.join(bundle, 'package.json'), JSON.stringify({
    name: 'dsh-service-demo', version: '1.0.0', exports: './index.js',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(path.join(bundle, 'index.js'), 'export {}\n')
  await writeFile(path.join(bundle, 'cordis.patch.yml'), '[]\n')
  const bundle2 = path.join(dir, 'bundle2')
  await mkdir(bundle2)
  await writeFile(path.join(bundle2, 'package.json'), JSON.stringify({
    name: 'dsh-service-demo2', version: '1.0.0', exports: './index.js',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(path.join(bundle2, 'index.js'), 'export {}\n')
  await writeFile(path.join(bundle2, 'cordis.patch.yml'), '[]\n')
  const pm = await fakePackageManager(dir)

  let removeCalls = 0
  const raw = {
    installBundle() { return { original: true } },
    removeBundle() { removeCalls += 1; return { removed: true } },
    setBundleEnabled() { return { enabled: true } },
    setPluginEnabled() { return { enabled: true } },
    setVersionExemption() { return { ok: true } },
    updateBundle: async function () {
      await this.removeBundle('dsh-service-demo')
      return this.installBundle(`file:${bundle2}`, { requestId: 'update-1' })
    },
    listBundles: async () => [],
  }
  const manager = traceable(raw)
  const originals = Object.fromEntries(Object.keys(raw).map((name) => [name, raw[name]]))
  const disposers = []
  const managerCtx = {
    pluginManager: manager,
    logger: { warn() {} },
    effect(fn) { const dispose = fn(); disposers.push(dispose); return dispose },
  }
  const ctx = {
    profileContext: { dir, name: 'profile', packageManager: pm },
    inject(names, callback) {
      if (names.includes('pluginManager')) return callback(managerCtx)
      return undefined
    },
    get(name) {
      if (name === 'pluginManager') return manager
      return undefined
    },
    emit() {},
    logger: { warn() {} },
  }

  apply(ctx, { allowedRoots: [os.tmpdir()] })
  assert.notEqual(raw.installBundle, originals.installBundle)
  const result = await manager.installBundle(`file:${bundle}`)
  assert.equal(result.application, 'applied')
  assert.equal(result.pending, true)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.ok(manifest.dsh.profile.bundles.includes('dsh-service-demo'))
  const store = JSON.parse(await readFile(path.join(dir, '.safe-install', 'pending.json'), 'utf8'))
  assert.equal(store.entries[0].state, 'restart-required')
  assert.deepEqual(await manager.setVersionExemption('x', '1', true), { ok: true })
  const updated = await manager.updateBundle('dsh-service-demo', '2.0.0')
  assert.equal(updated.application, 'applied')
  assert.equal(removeCalls, 0)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const afterUpdate = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.ok(afterUpdate.dsh.profile.bundles.includes('dsh-service-demo2'))
  for (const dispose of disposers.reverse()) dispose?.()
  for (const name of Object.keys(originals)) assert.equal(raw[name], originals[name])
})

test('two patch layers restore correctly when the lower layer unloads first', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-service-layer-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'profile', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {},
  }))
  const pm = await fakePackageManager(dir)
  let removeCalls = 0
  const raw = {
    installBundle() { return { original: true } },
    removeBundle() { removeCalls += 1; return { removed: true } },
    setBundleEnabled() { return { enabled: true } },
    setPluginEnabled() { return { enabled: true } },
    setVersionExemption() { return { ok: true } },
    updateBundle() { return { updated: true } },
    listBundles: async () => [],
  }
  const manager = traceable(raw)
  const original = raw.installBundle
  const make = () => {
    const disposers = []
    const managerCtx = {
      pluginManager: manager,
      logger: { warn() {} },
      effect(fn) { const dispose = fn(); disposers.push(dispose); return dispose },
    }
    const ctx = {
      profileContext: { dir, name: 'profile', packageManager: pm },
      inject(names, callback) {
        if (names.includes('pluginManager')) return callback(managerCtx)
        return undefined
      },
      get(name) { return name === 'pluginManager' ? manager : undefined },
      emit() {},
      logger: { warn() {} },
    }
    apply(ctx, { allowedRoots: [os.tmpdir()] })
    return disposers
  }
  const first = make()
  const firstWrapper = raw.installBundle
  const second = make()
  const secondWrapper = raw.installBundle
  assert.notEqual(firstWrapper, secondWrapper)
  for (const dispose of first.reverse()) dispose?.()
  assert.equal(raw.installBundle, secondWrapper)
  for (const dispose of second.reverse()) dispose?.()
  assert.equal(raw.installBundle, original)
})

test('cleanup does not clobber an external writer', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-service-external-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'profile', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {},
  }))
  const pm = await fakePackageManager(dir)
  const raw = {
    installBundle() { return { original: true } },
    removeBundle() { return {} },
    setBundleEnabled() { return {} },
    setPluginEnabled() { return {} },
    setVersionExemption() { return {} },
    updateBundle() { return {} },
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
    profileContext: { dir, name: 'profile', packageManager: pm },
    inject(names, callback) { if (names.includes('pluginManager')) return callback(managerCtx); return undefined },
    get(name) { return name === 'pluginManager' ? manager : undefined },
    emit() {},
    logger: { warn() {} },
  }
  apply(ctx, { allowedRoots: [os.tmpdir()] })
  const external = () => ({ external: true })
  raw.installBundle = external
  for (const dispose of disposers.reverse()) dispose?.()
  assert.equal(raw.installBundle, external)
})

test('an unsupported platform is reported with the declared platforms', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-service-platform-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'profile', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {},
  }))
  const bundle = path.join(dir, 'bundle-platform')
  await mkdir(bundle)
  await writeFile(path.join(bundle, 'package.json'), JSON.stringify({
    name: 'dsh-platform-demo', version: '1.0.0', exports: './index.js',
    dsh: { bundle: { patch: './cordis.patch.yml', platforms: ['darwin'] } },
  }))
  await writeFile(path.join(bundle, 'index.js'), 'export {}\n')
  await writeFile(path.join(bundle, 'cordis.patch.yml'), '[]\n')
  const pm = await fakePackageManager(dir)
  const raw = {
    installBundle() { return { original: true } },
    removeBundle() { return {} },
    setBundleEnabled() { return {} },
    setPluginEnabled() { return {} },
    setVersionExemption() { return {} },
    updateBundle() { return {} },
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
    profileContext: { dir, name: 'profile', packageManager: pm },
    inject(names, callback) { if (names.includes('pluginManager')) return callback(managerCtx); return undefined },
    get(name) { return name === 'pluginManager' ? manager : undefined },
    emit() {},
    logger: { warn() {} },
  }
  apply(ctx, { allowedRoots: [os.tmpdir()] })
  const result = await manager.installBundle(`file:${bundle}`)
  assert.equal(result.application, 'failed')
  assert.equal(result.error?.code, 'unsupported-platform')
  assert.deepEqual(result.error?.platforms, ['darwin'])
  /* The failed stage restores the profile files it captured. */
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies?.['dsh-platform-demo'], undefined)
  for (const dispose of disposers.reverse()) dispose?.()
})
