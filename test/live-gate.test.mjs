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
