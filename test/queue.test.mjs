import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { clearFailures, drop, dropRemoved, profileFromDir, queue, readStore, recordFailure, verify } from '../lib/installer.js'

async function makeProfile(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-queue-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'p', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {} }),
  )
  return { profile: profileFromDir(dir), dir }
}

async function makeBundle(t, name = 'dsh-queue-demo') {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-queue-bundle-'))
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

test('queueing a target only queues it and leaves the profile alone', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const bundle = await makeBundle(t)
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  const result = await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  assert.equal(result.state, 'pending')
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
  assert.equal(result.package.name, 'dsh-queue-demo')
})

test('dropping a queued entry removes it without touching the profile', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const bundle = await makeBundle(t)
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  const queued = await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const dropped = await drop(profile, { id: queued.id })
  assert.equal(dropped.state, 'dropped')
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
})

test('a staged entry cannot be dropped', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const at = new Date().toISOString()
  await mkdir(profile.paths.dir, { recursive: true })
  await writeFile(
    profile.paths.marker,
    JSON.stringify({
      schema: 3,
      entries: [
        {
          id: 'entry-staged',
          state: 'restart-required',
          createdAt: at,
          updatedAt: at,
          appliedAt: at,
          target: { kind: 'local', spec: `file:${dir}` },
          package: { name: 'dsh-queue-demo', version: '1.0.0' },
          attempts: [],
        },
      ],
    }),
  )
  await assert.rejects(() => drop(profile, { id: 'entry-staged' }), /only a queued, failed or stale entry/)
})

test('a queued (unstaged) entry survives a start verification pass', async (t) => {
  const { profile } = await makeProfile(t)
  const bundle = await makeBundle(t)
  const queued = await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const { results } = await verify(profile, {
    bundles: [],
    startedBundles: [],
    since: Date.now() + 1000,
  })
  assert.equal(results.length, 0)
  const store = JSON.parse(await readFile(profile.paths.marker, 'utf8')).entries
  assert.equal(store.length, 1)
  assert.equal(store[0].id, queued.id)
  assert.equal(store[0].state, 'pending')
})

test('drop all removes every queued entry', async (t) => {
  const { profile } = await makeProfile(t)
  const first = await makeBundle(t, 'dsh-queue-first')
  const second = await makeBundle(t, 'dsh-queue-second')
  await queue(profile, { target: first }, { allowedRoots: [os.tmpdir()] })
  await queue(profile, { target: second }, { allowedRoots: [os.tmpdir()] })
  const result = await drop(profile, { all: true })
  assert.equal(result.dropped.length, 2)
  const store = JSON.parse(await readFile(profile.paths.marker, 'utf8')).entries
  assert.equal(store.length, 0)
})

test('drop all keeps staged entries and removes the rest', async (t) => {
  const { profile } = await makeProfile(t)
  const at = new Date().toISOString()
  const entry = (id, state) => ({
    id,
    state,
    updatedAt: at,
    target: { kind: 'local', spec: `file:/tmp/${id}` },
    package: { name: id, version: '1.0.0' },
  })
  await mkdir(profile.paths.dir, { recursive: true })
  await writeFile(
    profile.paths.marker,
    JSON.stringify({
      schema: 3,
      entries: [entry('q-pending', 'pending'), entry('q-failed', 'failed'), entry('q-stale', 'stale'), entry('q-staged', 'restart-required')],
    }),
  )
  const result = await drop(profile, { all: true })
  assert.deepEqual(result.dropped.map((item) => item.id).sort(), ['q-failed', 'q-pending', 'q-stale'])
  const store = JSON.parse(await readFile(profile.paths.marker, 'utf8')).entries
  assert.deepEqual(store.map((item) => item.id), ['q-staged'])
})

test('a workspace target is queued instead of refused', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  const queued = await queue(profile, { target: 'workspace:*' })
  assert.equal(queued.state, 'pending')
  assert.equal(queued.target, 'workspace:*')
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
})

test('queued entries say whether they are new or an update', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const bundle = await makeBundle(t)
  const queued = await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const store = JSON.parse(await readFile(path.join(dir, '.safe-install', 'pending.json'), 'utf8'))
  const entry = store.entries.find((candidate) => candidate.id === queued.id)
  assert.equal(entry.mode, 'new')

  const manifest = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
  manifest.dsh.profile.bundles.push('dsh-queue-demo')
  await writeFile(path.join(dir, 'package.json'), JSON.stringify(manifest))
  const update = await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  const after = JSON.parse(await readFile(path.join(dir, '.safe-install', 'pending.json'), 'utf8'))
  assert.equal(after.entries.find((candidate) => candidate.id === update.id).mode, 'update')
})

test('removal drops installed and live records whose bundle is gone', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const bundle = await makeBundle(t)
  const queued = await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  await writeFile(path.join(dir, '.safe-install', 'pending.json'), JSON.stringify({
    schema: 3,
    entries: [
      { ...queued, id: 'live', state: 'live', appliedAt: new Date().toISOString(), package: { name: 'dsh-queue-demo', version: '1.0.0' } },
      { ...queued, id: 'installed', state: 'installed', appliedAt: new Date().toISOString(), package: { name: 'dsh-queue-demo', version: '1.0.0' } },
      { ...queued, id: 'legacy', state: 'pending', package: { name: 'dsh-queue-demo', version: '1.0.0' } },
      { ...queued, id: 'failed', state: 'failed', appliedAt: new Date().toISOString(), package: { name: 'dsh-queue-demo', version: '1.0.0' } },
      { ...queued, id: 'stale', state: 'stale', appliedAt: new Date().toISOString(), package: { name: 'dsh-queue-demo', version: '1.0.0' } },
    ],
  }))
  const result = await dropRemoved(profile, [])
  assert.deepEqual(result.dropped.map((entry) => entry.id).sort(), ['failed', 'installed', 'legacy', 'live', 'stale'])
  assert.deepEqual((await readStore(profile)).entries, [])
})

test('dropRemoved keeps records while the bundle is still installed', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const bundle = await makeBundle(t)
  const queued = await queue(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  await writeFile(path.join(dir, '.safe-install', 'pending.json'), JSON.stringify({
    schema: 3,
    entries: [{ ...queued, id: 'failed', state: 'failed', appliedAt: new Date().toISOString(), package: { name: 'dsh-queue-demo', version: '1.0.0' } }],
  }))
  const result = await dropRemoved(profile, [{ name: 'dsh-queue-demo', installed: true, enabled: true }])
  assert.deepEqual(result.dropped, [])
  assert.equal((await readStore(profile)).entries[0].state, 'failed')
})

test('a failed attempt is visible and cleared by a successful retry', async (t) => {
  const { profile } = await makeProfile(t)
  const bundle = await makeBundle(t)
  const id = await recordFailure(profile, { target: bundle, reason: 'build approval required' }, 'build scripts blocked', { allowedRoots: [os.tmpdir()] })
  const failed = (await readStore(profile)).entries.find((entry) => entry.id === id)
  assert.equal(failed.state, 'failed')
  await clearFailures(profile, 'dsh-queue-demo')
  assert.deepEqual((await readStore(profile)).entries, [])
})

test('a failed Git record with no package name is dropped at startup', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const entry = (await queue(profile, { target: await makeBundle(t) }, { allowedRoots: [os.tmpdir()] }))
  await writeFile(path.join(dir, '.safe-install', 'pending.json'), JSON.stringify({
    schema: 3,
    entries: [{
      ...entry,
      id: 'failed-git',
      state: 'failed',
      package: undefined,
      target: { kind: 'git', spec: 'https://github.com/example/plugin' },
      verification: { state: 'failed', problems: [] },
    }],
  }))
  const result = await dropRemoved(profile, [])
  assert.deepEqual(result.dropped.map((item) => item.id), ['failed-git'])
  assert.deepEqual((await readStore(profile)).entries, [])
})

test('a successful retry clears a failed record for the same target', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const entry = await queue(profile, { target: await makeBundle(t) }, { allowedRoots: [os.tmpdir()] })
  await writeFile(path.join(dir, '.safe-install', 'pending.json'), JSON.stringify({
    schema: 3,
    entries: [{ ...entry, id: 'failed-target', state: 'failed', package: undefined, target: { kind: 'git', spec: 'https://github.com/example/plugin' } }],
  }))
  await clearFailures(profile, undefined, 'https://github.com/example/plugin')
  assert.deepEqual((await readStore(profile)).entries, [])
})
