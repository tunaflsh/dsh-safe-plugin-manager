import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { drop, profileFromDir, verify } from '../lib/installer.js'

const NAME = 'dsh-stale-demo'

async function makeProfile(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-stale-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { profile: profileFromDir(dir), dir }
}

async function addInstalledPackage(dir, version) {
  const pkg = path.join(dir, 'node_modules', NAME)
  await mkdir(pkg, { recursive: true })
  await writeFile(
    path.join(pkg, 'package.json'),
    JSON.stringify({
      name: NAME,
      version,
      exports: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
  )
  await writeFile(path.join(pkg, 'index.js'), 'export {}\n')
  await writeFile(path.join(pkg, 'cordis.patch.yml'), '[]\n')
}

async function setQueue(profile, entryVersion) {
  const at = new Date().toISOString()
  await mkdir(profile.paths.dir, { recursive: true })
  await writeFile(
    profile.paths.marker,
    JSON.stringify({
      schema: 3,
      entries: [
        {
          id: 'entry-stale',
          state: 'restart-required',
          createdAt: at,
          updatedAt: at,
          appliedAt: at,
          target: { kind: 'registry', spec: `${NAME}@${entryVersion}` },
          package: { name: NAME, version: entryVersion },
          attempts: [],
        },
      ],
    }),
  )
}

function startupVerify(profile, bundles) {
  return verify(profile, { bundles, startedBundles: [NAME], since: Date.now() + 1000 })
}

test('a moved installed version marks the entry stale, not failed', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, '2.0.0')
  await setQueue(profile, '1.0.0')
  const { results } = await startupVerify(profile, [{ name: NAME, installed: true, enabled: true }])
  assert.equal(results[0].state, 'stale')
  const queue = JSON.parse(await readFile(profile.paths.marker, 'utf8')).entries
  assert.equal(queue[0].state, 'stale')
})

test('a load error with the expected version stays failed', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, '1.0.0')
  await setQueue(profile, '1.0.0')
  const { results } = await startupVerify(profile, [
    { name: NAME, installed: true, enabled: true, error: 'boom' },
  ])
  assert.equal(results[0].state, 'failed')
})

test('dropping a stale entry removes it and leaves the profile alone', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, '2.0.0')
  await setQueue(profile, '1.0.0')
  await startupVerify(profile, [{ name: NAME, installed: true, enabled: true }])
  const result = await drop(profile, {})
  assert.equal(result.state, 'dropped')
  const queue = JSON.parse(await readFile(profile.paths.marker, 'utf8')).entries
  assert.equal(queue.length, 0)
})

test('a restart-required entry cannot be dropped', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, '1.0.0')
  await setQueue(profile, '1.0.0')
  await assert.rejects(() => drop(profile, { id: 'entry-stale' }), /only a queued, failed or stale entry/)
})
