import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile, cp } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { addPackage, install, profileFromDir, queue, readStore, select, stage } from '../lib/installer.js'

/** A stand-in for pnpm: it copies a local directory into node_modules and saves the dependency. */
function fakePackageManager(dir) {
  const script = path.join(dir, 'fake-pm.mjs')
  return writeFile(
    script,
    `import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
const args = process.argv.slice(2)
const profile = process.cwd()
await writeFile(path.join(profile, 'pm-calls.jsonl'), JSON.stringify(args) + '\\n', { flag: 'a' })
const add = args.indexOf('add')
const remove = args.indexOf('remove')
const pkgPath = path.join(profile, 'package.json')
const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
pkg.dependencies = pkg.dependencies ?? {}
if (remove >= 0) {
  const name = args[remove + 1]
  delete pkg.dependencies[name]
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\\n')
  await rm(path.join(profile, 'node_modules', name), { recursive: true, force: true })
  process.exit(0)
}
if (add < 0) process.exit(0)
const spec = args[add + 1]
const local = /^(?:file|link|portal):/.test(spec)
const source = spec.replace(/^(?:file|link|portal):/, '')
let packageDir = source
if (local && /\\.(?:tgz|tar\\.gz)$/i.test(source)) {
  packageDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-fake-tar-'))
  await promisify(execFile)('tar', ['-xzf', source, '-C', packageDir])
  packageDir = path.join(packageDir, 'package')
}
const manifest = local
  ? JSON.parse(await readFile(path.join(packageDir, 'package.json'), 'utf8'))
  : { name: 'registry-demo', version: '1.0.0' }
await writeFile(path.join(profile, 'pm-argv.json'), JSON.stringify(args))
pkg.dependencies[manifest.name] = spec
if (process.env.FAKE_EXTRA_DEP) pkg.dependencies[process.env.FAKE_EXTRA_DEP] = '1.0.0'
await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\\n')
if (local) {
  const dest = path.join(profile, 'node_modules', manifest.name)
  await mkdir(dest, { recursive: true })
  await cp(packageDir, dest, { recursive: true })
}
`,
  ).then(() => script)
}

async function makeBundle(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'dsh-apply-demo',
      version: '1.0.0',
      exports: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
  )
  await writeFile(path.join(dir, 'index.js'), 'export {}\n')
  await writeFile(path.join(dir, 'cordis.patch.yml'), '[]\n')
  return dir
}

async function makeProfile(t, pmDir) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'p', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {} }),
  )
  const profile = profileFromDir(dir)
  profile.packageManager = { command: process.execPath, args: [await fakePackageManager(pmDir)] }
  return { profile, dir }
}

test('stage writes the dependency and the bundle row, and marks the entry restart-required', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const result = await stage(profile, {})
  assert.equal(result.staged.length, 1)
  assert.equal(result.staged[0].mode, 'new')
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies['dsh-apply-demo'], `file:${bundle}`)
  assert.deepEqual(manifest.dsh.profile.bundles, ['@deepseek-ai/dsh-base', 'dsh-apply-demo'])
  const store = await readStore(profile)
  assert.equal(store.entries[0].state, 'restart-required')
})

test('staging the same target again takes the re-pack path', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  await stage(profile, {})
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const result = await stage(profile, {})
  assert.equal(result.staged.length, 1)
})

test('a same-spec git reinstall finds its dependency instead of failing', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'p',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'registry-demo'] } },
    dependencies: { 'registry-demo': 'github:tunaflsh/dsh-safe-plugin-manager' },
  }))
  const installed = path.join(dir, 'node_modules', 'registry-demo')
  await mkdir(installed, { recursive: true })
  await writeFile(path.join(installed, 'package.json'), JSON.stringify({
    name: 'registry-demo',
    version: '1.0.0',
    exports: './index.js',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(path.join(installed, 'index.js'), 'export {}\n')
  await writeFile(path.join(installed, 'cordis.patch.yml'), '[]\n')
  await queue(profile, { target: 'github:tunaflsh/dsh-safe-plugin-manager' })
  const result = await stage(profile, {})
  assert.equal(result.staged[0].package.name, 'registry-demo')
  assert.equal(result.staged[0].mode, 'update')
})

test('a failed stage restores the profile and leaves the entry queued', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-fail-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const failing = path.join(pmDir, 'fail-pm.mjs')
  await writeFile(failing, 'process.exit(3)\n')
  const { profile, dir } = await makeProfile(t, pmDir)
  profile.packageManager = { command: process.execPath, args: [failing] }
  const bundle = await makeBundle(t)
  await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  await assert.rejects(() => stage(profile, {}))
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
  const store = await readStore(profile)
  assert.equal(store.entries.length, 1)
  assert.equal(store.entries[0].state, 'pending')
})

test('install queues and stages in one step', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  const result = await install(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  assert.equal(result.state, 'restart-required')
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies['dsh-apply-demo'], `file:${bundle}`)
  assert.ok(manifest.dsh.profile.bundles.includes('dsh-apply-demo'))
  const store = await readStore(profile)
  assert.equal(store.entries.find((entry) => entry.id === result.id).state, 'restart-required')
})

test('install without selection defers the bundle row until select', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  const result = await install(profile, { target: bundle }, { allowedRoots: [os.tmpdir()], select: false })
  assert.equal(result.state, 'selecting')
  const before = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(before.dependencies['dsh-apply-demo'], `file:${bundle}`)
  assert.ok(!before.dsh.profile.bundles.includes('dsh-apply-demo'))
  await select(profile, { id: result.id })
  const after = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.ok(after.dsh.profile.bundles.includes('dsh-apply-demo'))
  const store = await readStore(profile)
  assert.equal(store.entries.find((entry) => entry.id === result.id).state, 'restart-required')
})

test('a registry override reaches the package manager', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  await install(profile, { target: bundle }, { allowedRoots: [os.tmpdir()], registry: 'https://registry.example.test/' })
  const argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.ok(argv.includes('--registry=https://registry.example.test/'))
})

test('an expected mismatch restores the profile and leaves no entry', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  await assert.rejects(
    () => install(profile, { target: bundle }, { allowedRoots: [os.tmpdir()], expected: { name: 'dsh-apply-demo', version: '9.9.9' } }),
    /expected 9\.9\.9/,
  )
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
  assert.deepEqual((await readStore(profile)).entries, [])
})

test('expected rejects an extra direct dependency and rolls the profile back', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  profile.packageManager.env = { ...(profile.packageManager.env ?? {}), FAKE_EXTRA_DEP: 'extra-pkg' }
  const bundle = await makeBundle(t)
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  await assert.rejects(
    () => install(profile, { target: bundle }, { allowedRoots: [os.tmpdir()], expected: { name: 'dsh-apply-demo', version: '1.0.0' } }),
    (error) => error.code === 'unexpected-package' && /unexpected dependency change: extra-pkg/.test(error.message),
  )
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
  assert.deepEqual((await readStore(profile)).entries, [])
})

test('a same-path tarball re-pack removes the old copy before adding the new one', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  const tarball = path.join(pmDir, 'dsh-apply-demo-1.0.0.tgz')
  const tar = promisify(execFile)
  const pack = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pack-'))
  t.after(() => rm(pack, { recursive: true, force: true }))
  await cp(bundle, path.join(pack, 'package'), { recursive: true })
  await tar('tar', ['-czf', tarball, '-C', pack, 'package'])
  await install(profile, { target: tarball }, { allowedRoots: [os.tmpdir()], select: false, expected: { name: 'dsh-apply-demo', version: '1.0.0' } })
  await writeFile(path.join(bundle, 'index.js'), 'export const MARKER = "new"\n')
  await cp(bundle, path.join(pack, 'package'), { recursive: true })
  await tar('tar', ['-czf', tarball, '-C', pack, 'package'])
  await install(profile, { target: tarball }, { allowedRoots: [os.tmpdir()], select: false, expected: { name: 'dsh-apply-demo', version: '1.0.0' } })
  assert.match(await readFile(path.join(dir, 'node_modules', 'dsh-apply-demo', 'index.js'), 'utf8'), /MARKER = "new"/)
  const calls = (await readFile(path.join(dir, 'pm-calls.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  const lastRemove = calls.findLastIndex((args) => args.includes('remove'))
  const lastAdd = calls.findLastIndex((args) => args.includes('add'))
  assert.ok(lastRemove >= 0 && lastRemove < lastAdd, JSON.stringify(calls))
})

test('force is not added for a registry target', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  await addPackage(profile, { kind: 'registry', spec: 'registry-demo@1.0.0' }, { force: true })
  const argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.ok(argv.includes('--save-exact'))
  assert.ok(!argv.includes('--force'))
})

test('updating a link dependency proceeds to pnpm', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  const bundle = await makeBundle(t)
  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  manifest.dependencies = { 'dsh-apply-demo': `link:${bundle}` }
  manifest.dsh.profile.bundles = ['@deepseek-ai/dsh-base', 'dsh-apply-demo']
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(manifest))
  await queue(profile, { target: `link:${bundle}` }, { allowedRoots: [os.tmpdir()] })
  const result = await stage(profile, {})
  assert.equal(result.staged.length, 1)
  assert.equal(result.staged[0].mode, 'update')
  const argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.equal(argv[argv.indexOf('add') + 1], `link:${bundle}`)
  const after = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  assert.equal(after.dependencies['dsh-apply-demo'], `link:${bundle}`)
})

test('a workspace spec reaches pnpm unchanged', async (t) => {
  const pmDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-apply-pm-'))
  t.after(() => rm(pmDir, { recursive: true, force: true }))
  const { profile, dir } = await makeProfile(t, pmDir)
  await addPackage(profile, { kind: 'workspace', spec: 'workspace:*' })
  const argv = JSON.parse(await readFile(path.join(dir, 'pm-argv.json'), 'utf8'))
  assert.equal(argv[argv.indexOf('add') + 1], 'workspace:*')
  assert.ok(!argv.includes('--save-exact'))
})
