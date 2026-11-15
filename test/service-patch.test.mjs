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

test('apply patches installBundle, activates after the call, and restores on dispose', async (t) => {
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
  const pm = await fakePackageManager(dir)

  let installCalls = 0
  const manager = {
    installBundle() { installCalls += 1 },
    removeBundle() { return { removed: true } },
    setBundleEnabled() { return { enabled: true } },
    setPluginEnabled() { return { enabled: true } },
    setVersionExemption() { return { ok: true } },
    updateBundle() { return { updated: true } },
    listBundles: async () => [],
  }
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
  const originalInstall = manager.installBundle
  const result = await manager.installBundle(`file:${bundle}`)
  assert.equal(result.application, 'restart-required')
  assert.equal(installCalls, 0)
  await new Promise((resolve) => setTimeout(resolve, 200))
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.ok(manifest.dsh.profile.bundles.includes('dsh-service-demo'))
  const store = JSON.parse(await readFile(path.join(dir, '.safe-install', 'pending.json'), 'utf8'))
  assert.equal(store.entries[0].state, 'restart-required')
  for (const dispose of disposers.reverse()) dispose?.()
  assert.notEqual(manager.installBundle, originalInstall)
})
