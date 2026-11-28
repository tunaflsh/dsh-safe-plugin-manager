import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { profileFromDir, verify } from '../lib/installer.js'

const NAME = 'dsh-live-demo'
const VERSION = '1.2.3'

async function makeProfile(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-live-verify-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { profile: profileFromDir(dir), dir }
}

/** A valid installed bundle: the installer also checks the entry and patch files. */
async function addInstalledPackage(dir, name, version) {
  const pkg = path.join(dir, 'node_modules', name)
  await mkdir(pkg, { recursive: true })
  await writeFile(
    path.join(pkg, 'package.json'),
    JSON.stringify({
      name,
      version,
      exports: './index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
  )
  await writeFile(path.join(pkg, 'index.js'), 'export {}\n')
  await writeFile(path.join(pkg, 'cordis.patch.yml'), '[]\n')
}

function entryFor(id, name, entryVersion) {
  const at = new Date().toISOString()
  return {
    id,
    state: 'restart-required',
    createdAt: at,
    updatedAt: at,
    appliedAt: at,
    target: { kind: 'registry', spec: `${name}@${entryVersion}` },
    package: { name, version: entryVersion },
    attempts: [],
  }
}

async function setQueue(profile, entries) {
  await mkdir(profile.paths.dir, { recursive: true })
  await writeFile(profile.paths.marker, JSON.stringify({ schema: 3, entries }))
}

async function queue(profile) {
  return JSON.parse(await readFile(profile.paths.marker, 'utf8')).entries
}

/** The call the status route makes: every entry, no start-list requirement. */
function liveVerify(profile, bundles) {
  return verify(profile, {
    bundles,
    startedBundles: [],
    requireStarted: false,
    since: Date.now() + 1,
    actor: { source: 'live' },
  })
}

const running = [{ name: NAME, installed: true, enabled: true }]

test('live verification marks a running entry live and keeps it until the next start', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, NAME, VERSION)
  await setQueue(profile, [entryFor('entry-1', NAME, VERSION)])

  const { results } = await liveVerify(profile, running)

  assert.equal(results.length, 1)
  assert.equal(results[0].state, 'live')
  assert.deepEqual(results[0].problems, [])
  /* The row stays visible until the next start. */
  const remaining = await queue(profile)
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0].state, 'live')
})

test('a live check that cannot confirm the bundle leaves the entry restart-required', async (t) => {
  const misses = [
    { label: 'bundle missing', bundles: [], code: 'not-listed' },
    { label: 'bundle not installed', bundles: [{ name: NAME, installed: false, enabled: true }], code: 'not-installed' },
    { label: 'bundle disabled', bundles: [{ name: NAME, installed: true, enabled: false }], code: 'not-selected' },
    { label: 'bundle errored', bundles: [{ name: NAME, installed: true, enabled: true, error: 'boom' }], code: 'load-error' },
  ]

  for (const miss of misses) {
    await t.test(miss.label, async (t2) => {
      const { profile, dir } = await makeProfile(t2)
      await addInstalledPackage(dir, NAME, VERSION)
      await setQueue(profile, [entryFor('entry-1', NAME, VERSION)])

      const { results } = await liveVerify(profile, miss.bundles)

      assert.equal(results[0].state, 'restart-required')
      assert.ok(results[0].problems.some((problem) => problem.code === miss.code))
      assert.equal((await queue(profile))[0].state, 'restart-required')
    })
  }

  await t.test('installed version differs', async (t2) => {
    const { profile, dir } = await makeProfile(t2)
    await addInstalledPackage(dir, NAME, '9.9.9')
    await setQueue(profile, [entryFor('entry-1', NAME, VERSION)])

    const { results } = await liveVerify(profile, running)

    assert.equal(results[0].state, 'restart-required')
    assert.ok(results[0].problems.some((problem) => problem.code === 'version-moved'))
    assert.equal((await queue(profile))[0].state, 'restart-required')
  })
})

test('a live check marks only the entries it can confirm', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, NAME, VERSION)
  await addInstalledPackage(dir, 'dsh-other-demo', '2.0.0')
  await setQueue(profile, [entryFor('entry-good', NAME, VERSION), entryFor('entry-waiting', 'dsh-other-demo', '2.0.0')])

  const { results } = await liveVerify(profile, [
    { name: NAME, installed: true, enabled: true },
    { name: 'dsh-other-demo', installed: true, enabled: false },
  ])

  assert.deepEqual(
    results.map((result) => [result.id, result.state]),
    [
      ['entry-good', 'live'],
      ['entry-waiting', 'restart-required'],
    ],
  )
  const remaining = await queue(profile)
  assert.equal(remaining.length, 2)
  assert.deepEqual(remaining.map((entry) => entry.state).sort(), ['live', 'restart-required'])
})

test('startup verification still requires the bundle to be among the started ones', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, NAME, VERSION)
  await setQueue(profile, [entryFor('entry-1', NAME, VERSION)])

  const { results } = await verify(profile, {
    bundles: running,
    startedBundles: ['some-other-bundle'],
    since: Date.now() + 1,
    actor: { source: 'startup' },
  })

  assert.equal(results[0].state, 'failed')
  assert.ok(results[0].problems.some((problem) => problem.code === 'not-started'))
  assert.equal((await queue(profile))[0].state, 'failed')
})

test('a live entry is committed at the next start', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, NAME, VERSION)
  await setQueue(profile, [{ ...entryFor('entry-1', NAME, VERSION), state: 'live' }])
  const { results } = await verify(profile, {
    bundles: running,
    startedBundles: [NAME],
    since: Date.now() + 1000,
  })
  assert.equal(results[0].state, 'verified')
  assert.deepEqual(await queue(profile), [])
})

test('pending host services fail verification even when the bundle row looks right', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, NAME, VERSION)
  await setQueue(profile, [entryFor('entry-1', NAME, VERSION)])
  const { results } = await verify(profile, {
    bundles: running,
    startedBundles: [NAME],
    runtimeProblems: [{ code: 'pending-services', message: 'host still has 17 pending plugin task(s)' }],
    since: Date.now() + 1000,
  })
  assert.equal(results[0].state, 'failed')
  assert.ok(results[0].problems.some((problem) => problem.code === 'pending-services'))
  assert.equal((await queue(profile))[0].state, 'failed')
})

test('commit mode removes a confirmed entry instead of keeping it live', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, NAME, VERSION)
  await setQueue(profile, [entryFor('entry-1', NAME, VERSION)])
  const { results } = await verify(profile, {
    bundles: running,
    startedBundles: [],
    requireStarted: false,
    only: ['entry-1'],
    since: Date.now() + 1000,
    commit: true,
  })
  assert.equal(results[0].state, 'verified')
  assert.deepEqual(await queue(profile), [])
})

test('a startup verification re-checks a failed entry and commits it when fixed', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, NAME, VERSION)
  const failed = { ...entryFor('entry-failed', NAME, VERSION), state: 'failed' }
  await setQueue(profile, [failed])
  const { results } = await verify(profile, {
    bundles: running,
    startedBundles: [NAME],
    requireStarted: true,
    since: Date.now() + 1,
  })
  assert.equal(results[0].state, 'verified')
  assert.deepEqual(await queue(profile), [])
})

test('a healthy failed entry is committed by the live recheck', async (t) => {
  const { profile, dir } = await makeProfile(t)
  await addInstalledPackage(dir, NAME, VERSION)
  await setQueue(profile, [{ ...entryFor('entry-failed-live', NAME, VERSION), state: 'failed' }])
  const { results } = await verify(profile, {
    bundles: running,
    startedBundles: [],
    requireStarted: false,
    since: Date.now() + 1,
    only: ['entry-failed-live'],
    commit: true,
  })
  assert.equal(results[0].state, 'verified')
  assert.deepEqual(await queue(profile), [])
})
