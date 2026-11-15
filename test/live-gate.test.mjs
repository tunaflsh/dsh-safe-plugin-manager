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
