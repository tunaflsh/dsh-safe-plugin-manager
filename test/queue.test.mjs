import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { drop, profileFromDir, stage, verify } from '../lib/installer.js'

async function makeProfile(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-queue-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'p', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, dependencies: {} }),
  )
  return { profile: profileFromDir(dir), dir }
}

async function makeBundle(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-queue-bundle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'dsh-queue-demo',
      version: '1.0.0',
      exports: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
  )
  await writeFile(path.join(dir, 'index.js'), 'export {}\n')
  await writeFile(path.join(dir, 'cordis.patch.yml'), '[]\n')
  return dir
}

test('staging a target only queues it and leaves the profile alone', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const bundle = await makeBundle(t)
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  const result = await stage(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
  assert.equal(result.state, 'pending')
  assert.equal(await readFile(path.join(dir, 'package.json'), 'utf8'), before)
  assert.equal(result.package.name, 'dsh-queue-demo')
})

test('dropping a queued entry removes it without touching the profile', async (t) => {
  const { profile, dir } = await makeProfile(t)
  const bundle = await makeBundle(t)
  const before = await readFile(path.join(dir, 'package.json'), 'utf8')
  const queued = await stage(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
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
  const queued = await stage(profile, { target: bundle }, { allowedRoots: [os.tmpdir()] })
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
