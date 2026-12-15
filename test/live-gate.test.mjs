import assert from 'node:assert/strict'
import { test } from 'node:test'

import { confirmedLiveEntryIds } from '../index.js'

const PROFILE = '/tmp/profile'
const URL = `file://${PROFILE}/node_modules/dsh-demo/dist/index.mjs`

function entry(id, name = 'dsh-demo', state = 'restart-required') {
  return { id, state, package: { name } }
}

function hmr(loaded, stale = []) {
  return {
    profileModules: () => loaded,
    files: { compare: () => ({ stale: new Set(stale) }) },
  }
}

test('a loaded module that still matches disk is confirmed', () => {
  assert.deepEqual(confirmedLiveEntryIds(hmr([URL]), PROFILE, [entry('a')]), ['a'])
})

test('a loaded module changed on disk is not confirmed', () => {
  assert.deepEqual(confirmedLiveEntryIds(hmr([URL], [URL]), PROFILE, [entry('a')]), [])
})

test('a bundle with no loaded module is not confirmed', () => {
  assert.deepEqual(confirmedLiveEntryIds(hmr([]), PROFILE, [entry('a')]), [])
})

test('entries that are not restart-required are ignored', () => {
  assert.deepEqual(confirmedLiveEntryIds(hmr([URL]), PROFILE, [entry('a', 'dsh-demo', 'failed')]), [])
})

test('an unavailable HMR service confirms nothing', () => {
  assert.deepEqual(confirmedLiveEntryIds(undefined, PROFILE, [entry('a')]), [])
})

test('a patch-only bundle is confirmed through a fresh dependency module', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-gate-'))
  try {
    const bundleDir = path.join(dir, 'node_modules', 'sandbox-profile')
    await mkdir(bundleDir, { recursive: true })
    await writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({
      name: 'sandbox-profile',
      dependencies: { 'sandbox-local': '1.0.0' },
    }))
    const dependencyDir = path.join(dir, 'node_modules', 'sandbox-local')
    await mkdir(dependencyDir, { recursive: true })
    await writeFile(path.join(dependencyDir, 'package.json'), JSON.stringify({ name: 'sandbox-local', version: '1.0.0' }))
    const dependencyUrl = `file://${dependencyDir}/dist/index.mjs`
    const result = confirmedLiveEntryIds(
      hmr([dependencyUrl]),
      dir,
      [{ id: 'provider', state: 'restart-required', package: { name: 'sandbox-profile' } }],
    )
    assert.deepEqual(result, ['provider'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a partial provider set is not confirmed', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-gate-'))
  try {
    const bundleDir = path.join(dir, 'node_modules', 'sandbox-profile')
    await mkdir(bundleDir, { recursive: true })
    await writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({
      name: 'sandbox-profile',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      dependencies: { 'provider-a': '1.0.0', 'provider-b': '1.0.0' },
    }))
    await writeFile(path.join(bundleDir, 'cordis.patch.yml'), '- insert:\n    - id: a\n      name: provider-a\n    - id: b\n      name: provider-b\n')
    for (const provider of ['provider-a', 'provider-b']) {
      const providerDir = path.join(dir, 'node_modules', provider)
      await mkdir(providerDir, { recursive: true })
      await writeFile(path.join(providerDir, 'package.json'), JSON.stringify({ name: provider, version: '1.0.0' }))
    }
    const a = `file://${path.join(dir, 'node_modules', 'provider-a', 'index.js')}`
    const b = `file://${path.join(dir, 'node_modules', 'provider-b', 'index.js')}`
    const entry = { id: 'provider', state: 'restart-required', package: { name: 'sandbox-profile' } }
    assert.deepEqual(confirmedLiveEntryIds(hmr([a]), dir, [entry]), [])
    assert.deepEqual(confirmedLiveEntryIds(hmr([a, b]), dir, [entry]), ['provider'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a code-bearing bundle needs its providers fresh too', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-gate-'))
  try {
    const bundleDir = path.join(dir, 'node_modules', 'code-bundle')
    await mkdir(bundleDir, { recursive: true })
    await writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({
      name: 'code-bundle', exports: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
      dependencies: { 'provider-b': '1.0.0' },
    }))
    await writeFile(path.join(bundleDir, 'cordis.patch.yml'), '- insert:\n    - id: self\n      name: code-bundle\n    - id: b\n      name: provider-b\n')
    const providerDir = path.join(dir, 'node_modules', 'provider-b')
    await mkdir(providerDir, { recursive: true })
    await writeFile(path.join(providerDir, 'package.json'), JSON.stringify({ name: 'provider-b', version: '1.0.0' }))
    const own = `file://${bundleDir}/index.js`
    const provider = `file://${providerDir}/index.js`
    const entry = { id: 'e', state: 'restart-required', package: { name: 'code-bundle' } }
    assert.deepEqual(confirmedLiveEntryIds(hmr([own]), dir, [entry]), [])
    assert.deepEqual(confirmedLiveEntryIds(hmr([provider]), dir, [entry]), [])
    assert.deepEqual(confirmedLiveEntryIds(hmr([own, provider]), dir, [entry]), ['e'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host peer dependencies are not required for a patch-only fallback', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-gate-'))
  try {
    const bundleDir = path.join(dir, 'node_modules', 'patch-bundle')
    await mkdir(bundleDir, { recursive: true })
    await writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({
      name: 'patch-bundle',
      dependencies: { 'provider-a': '1.0.0' },
      peerDependencies: { '@deepseek-ai/dsh-host': '^1' },
    }))
    const providerDir = path.join(dir, 'node_modules', 'provider-a')
    await mkdir(providerDir, { recursive: true })
    await writeFile(path.join(providerDir, 'package.json'), JSON.stringify({ name: 'provider-a', version: '1.0.0' }))
    const entry = { id: 'p', state: 'restart-required', package: { name: 'patch-bundle' } }
    assert.deepEqual(confirmedLiveEntryIds(hmr([`file://${providerDir}/index.js`]), dir, [entry]), ['p'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a linked package target is compared like the profile directory', async () => {
  const { mkdtemp, mkdir, symlink, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { fileURLToPath, pathToFileURL } = await import('node:url')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-link-'))
  const target = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-target-'))
  try {
    await mkdir(path.join(dir, 'node_modules'), { recursive: true })
    await writeFile(path.join(target, 'package.json'), JSON.stringify({
      name: 'linked-bundle', version: '1.0.0', exports: './index.js',
    }))
    await writeFile(path.join(target, 'index.js'), 'export {}\n')
    await symlink(target, path.join(dir, 'node_modules', 'linked-bundle'), 'dir')
    const url = pathToFileURL(path.join(target, 'index.js')).href
    /* Like HMR, only URLs below the offered roots are returned. */
    const rooted = {
      profileModules: (roots) => [url].filter((loaded) => {
        const file = fileURLToPath(loaded)
        return roots.some((root) => file.startsWith(root))
      }),
      files: { compare: () => ({ stale: new Set() }) },
    }
    const entry = { id: 'linked', state: 'restart-required', package: { name: 'linked-bundle' } }
    assert.deepEqual(confirmedLiveEntryIds(rooted, dir, [entry]), ['linked'])
  } finally {
    await rm(dir, { recursive: true, force: true })
    await rm(target, { recursive: true, force: true })
  }
})

test('a row naming a subpath of the bundle is the bundle own code', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-subpath-'))
  try {
    const bundleDir = path.join(dir, 'node_modules', 'self-bundle')
    await mkdir(path.join(bundleDir, 'capability'), { recursive: true })
    await writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({
      name: 'self-bundle',
      exports: { './capability': './capability/index.mjs' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(path.join(bundleDir, 'cordis.patch.yml'), '- insert:\n    - id: x\n      name: self-bundle/capability\n')
    const url = `file://${path.join(bundleDir, 'capability', 'index.mjs')}`
    const entry = { id: 'subpath', state: 'restart-required', package: { name: 'self-bundle' } }
    assert.deepEqual(confirmedLiveEntryIds(hmr([url]), dir, [entry]), ['subpath'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('bundle row entry modules decide freshness, not unrelated package files', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-row-'))
  try {
    const bundleDir = path.join(dir, 'node_modules', 'row-bundle')
    await mkdir(bundleDir, { recursive: true })
    await writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({
      name: 'row-bundle', exports: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(path.join(bundleDir, 'cordis.patch.yml'), '- insert:\n    - id: self\n      name: row-bundle\n')
    await writeFile(path.join(bundleDir, 'index.js'), 'export {}\n')
    const entryUrl = `file://${path.join(bundleDir, 'index.js')}`
    const staleUrl = `file://${path.join(bundleDir, 'stale.js')}`
    /* An orphaned module under the same package is stale while the row entry
     * HMR actually loaded is fresh. */
    const rowHmr = {
      profileModules: () => [entryUrl, staleUrl],
      files: { compare: (urls) => ({ stale: new Set(urls.filter((url) => url === staleUrl)) }) },
    }
    const entry = { id: 'row', state: 'restart-required', package: { name: 'row-bundle' } }
    assert.deepEqual(confirmedLiveEntryIds(rowHmr, dir, [entry]), [])
    const context = {
      bundles: [{ name: 'row-bundle', rows: [{ rowId: 'self', entryId: 'include:row-bundle' }] }],
      loaderEntries: [{
        id: 'include:row-bundle',
        options: { name: 'row-bundle' },
        parent: { tree: { ctx: { baseUrl: pathToFileURL(path.join(dir, 'package.json')).href } } },
      }],
      resolve: (specifier) => specifier === 'row-bundle' ? entryUrl : undefined,
    }
    assert.deepEqual(confirmedLiveEntryIds(rowHmr, dir, [entry], context), ['row'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a stale row entry module is not confirmed', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-stale-row-'))
  try {
    const bundleDir = path.join(dir, 'node_modules', 'row-bundle')
    await mkdir(bundleDir, { recursive: true })
    await writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({
      name: 'row-bundle', exports: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    await writeFile(path.join(bundleDir, 'index.js'), 'export {}\n')
    const entryUrl = `file://${path.join(bundleDir, 'index.js')}`
    const rowHmr = {
      profileModules: () => [entryUrl],
      files: { compare: () => ({ stale: new Set([entryUrl]) }) },
    }
    const entry = { id: 'row', state: 'restart-required', package: { name: 'row-bundle' } }
    const context = {
      bundles: [{ name: 'row-bundle', rows: [{ rowId: 'self', entryId: 'include:row-bundle' }] }],
      loaderEntries: [{
        id: 'include:row-bundle',
        options: { name: 'row-bundle' },
        parent: { tree: { ctx: { baseUrl: pathToFileURL(path.join(dir, 'package.json')).href } } },
      }],
      resolve: () => entryUrl,
    }
    assert.deepEqual(confirmedLiveEntryIds(rowHmr, dir, [entry], context), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('row entries resolve through require when no resolver is supplied', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-require-'))
  try {
    const bundleDir = path.join(dir, 'node_modules', 'require-bundle')
    await mkdir(bundleDir, { recursive: true })
    await writeFile(path.join(bundleDir, 'package.json'), JSON.stringify({
      name: 'require-bundle', exports: './index.js',
    }))
    await writeFile(path.join(bundleDir, 'index.js'), 'export {}\n')
    const entryUrl = `file://${path.join(bundleDir, 'index.js')}`
    const rowHmr = {
      profileModules: () => [entryUrl],
      files: { compare: () => ({ stale: new Set() }) },
    }
    const entry = { id: 'require', state: 'restart-required', package: { name: 'require-bundle' } }
    assert.deepEqual(confirmedLiveEntryIds(rowHmr, dir, [entry], {
      bundles: [{ name: 'require-bundle', rows: [{ rowId: 'self', entryId: 'include:require-bundle' }] }],
      loaderEntries: [{
        id: 'include:require-bundle',
        options: { name: 'require-bundle' },
        parent: { tree: { ctx: { baseUrl: pathToFileURL(path.join(dir, 'package.json')).href } } },
      }],
    }), ['require'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
