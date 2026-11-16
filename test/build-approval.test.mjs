import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  UNDECIDED_BUILD,
  approveBuilds,
  blockedBuildNames,
  readPolicy,
  recordPendingBuilds,
} from '../lib/build-approval.js'

async function policyDir(t, text) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-build-approval-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  if (text !== undefined) await writeFile(path.join(dir, 'pnpm-workspace.yaml'), text)
  return dir
}

test('blockedBuildNames reads the ignored-build report and drops wildcards and credentials', () => {
  const output = [
    'Progress: resolved 1, reused 0, downloaded 1',
    'Ignored build scripts: esbuild, @scope/native, *, foo*, pkg@git+https://user:token@github.com/o/r.git#abc, git@github.com:o/r.git',
  ].join('\n')
  assert.deepEqual(blockedBuildNames(output), ['esbuild', '@scope/native', 'git@github.com:o/r.git'])
})

test('blockedBuildNames reads pnpm\'s git-prepare suggestion without recording a credential', () => {
  const output = [
    'ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED  The git-hosted package needs a build script',
    '',
    'To allow it, set the following in pnpm-workspace.yaml:',
    'allowBuilds:',
    '  repo-subdir: true',
    '  dep@git+https://user:secret@github.com/o/r.git#sha: true',
  ].join('\n')
  assert.deepEqual(blockedBuildNames(output), ['repo-subdir'])
})

test('recordPendingBuilds appends blocked names with the undecided value and preserves the rest of the file', async (t) => {
  const original = '# profile settings\npackages:\n  - .\n\nnodeLinker: hoisted\n'
  const dir = await policyDir(t, original)
  const pending = await recordPendingBuilds(dir, 'Ignored build scripts: esbuild, @scope/native\n')
  assert.deepEqual(pending, ['esbuild', '@scope/native'])
  const file = path.join(dir, 'pnpm-workspace.yaml')
  const text = await readFile(file, 'utf8')
  assert.ok(text.startsWith(original))
  assert.match(text, /^allowBuilds:$/m)
  assert.match(text, /^  esbuild: set this to true or false$/m)
  assert.match(text, /^  "@scope\/native": set this to true or false$/m)
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.deepEqual(await readPolicy(dir), {
    keys: ['esbuild', '@scope/native'],
    pending: ['esbuild', '@scope/native'],
  })
})

test('recordPendingBuilds is idempotent and keeps decided or wildcard keys out of the pending list', async (t) => {
  const dir = await policyDir(t, [
    'packages:',
    '  - .',
    'allowBuilds:',
    '  alpha: set this to true or false',
    '  beta: true',
    '  native*: false',
  ].join('\n'))
  const pending = await recordPendingBuilds(dir, 'Ignored build scripts: alpha, beta, gamma, native*\n')
  assert.deepEqual(pending, ['alpha', 'gamma'])
  const again = await recordPendingBuilds(dir, 'Ignored build scripts: alpha, beta, gamma, native*\n')
  assert.deepEqual(again, ['alpha', 'gamma'])
  const text = await readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')
  assert.equal(text.match(/^  gamma: set this to true or false$/gm)?.length, 1)
  assert.match(text, /^  beta: true$/m)
  assert.match(text, /^  native\*: false$/m)
  assert.deepEqual((await readPolicy(dir)).pending, ['alpha', 'gamma'])
})

test('recordPendingBuilds creates the workspace file when the profile has none', async (t) => {
  const dir = await policyDir(t)
  const pending = await recordPendingBuilds(dir, 'Ignored build scripts: esbuild\n')
  assert.deepEqual(pending, ['esbuild'])
  assert.equal(
    await readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'),
    `allowBuilds:\n  esbuild: ${UNDECIDED_BUILD}\n`,
  )
  assert.equal((await stat(path.join(dir, 'pnpm-workspace.yaml'))).mode & 0o777, 0o600)
})

test('approveBuilds flips only pending names, preserves comments, and refuses stale names atomically', async (t) => {
  const original = [
    '# profile settings',
    'packages:',
    '  - .',
    '',
    'allowBuilds:',
    '  # native dependencies',
    '  esbuild: "set this to true or false" # waiting on the user',
    '  sharp: false',
    '',
    'nodeLinker: hoisted',
    '',
  ].join('\n')
  const dir = await policyDir(t, original)
  const file = path.join(dir, 'pnpm-workspace.yaml')
  assert.deepEqual(await readPolicy(dir), {
    keys: ['esbuild', 'sharp'],
    pending: ['esbuild'],
  })
  await approveBuilds(dir, ['esbuild'])
  const approved = await readFile(file, 'utf8')
  assert.match(approved, /^  esbuild: true # waiting on the user$/m)
  assert.match(approved, /^  sharp: false$/m)
  assert.match(approved, /^# profile settings$/m)
  assert.match(approved, /^  # native dependencies$/m)
  assert.match(approved, /^nodeLinker: hoisted$/m)
  assert.deepEqual(await readPolicy(dir), { keys: ['esbuild', 'sharp'], pending: [] })

  await assert.rejects(() => approveBuilds(dir, ['esbuild']), (error) => error.code === 'stale-approval')
  await assert.rejects(() => approveBuilds(dir, ['missing']), (error) => error.code === 'stale-approval')
  assert.equal(await readFile(file, 'utf8'), approved)
  await approveBuilds(dir, [])
  assert.equal(await readFile(file, 'utf8'), approved)
})

test('approveBuilds refuses an anchor, a flow mapping, a nested value, and a non-mapping document', async (t) => {
  const cases = [
    ['allowBuilds:\n  base: &b true\n', /anchors or aliases/],
    ['allowBuilds:\n  base: *b\n', /anchors or aliases/],
    ['allowBuilds: { esbuild: true }\n', /block mapping/],
    ['allowBuilds:\n  esbuild:\n    nested: true\n', /nested allowBuilds values/],
    ['- packages\n', /must be a YAML mapping/],
    ['allowBuilds:\n  esbuild: true\nallowBuilds:\n  sharp: true\n', /more than once/],
  ]
  for (const [text, message] of cases) {
    const dir = await policyDir(t, text)
    await assert.rejects(() => approveBuilds(dir, ['esbuild']), message)
    assert.equal(await readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'), text)
  }
})

test('readPolicy reports a missing file as no policy', async (t) => {
  const dir = await policyDir(t)
  assert.deepEqual(await readPolicy(dir), { keys: [], pending: [] })
  const decided = await policyDir(t, 'allowBuilds:\n  esbuild: true\n  sharp: false\n')
  assert.deepEqual(await readPolicy(decided), { keys: ['esbuild', 'sharp'], pending: [] })
})

test('recordPendingBuilds upgrades a flow-style empty mapping to a block mapping', async (t) => {
  const dir = await policyDir(t, 'packages:\n  - .\nallowBuilds: {}\n')
  await recordPendingBuilds(dir, 'Ignored build scripts: esbuild\n')
  const text = await readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')
  assert.equal(text, 'packages:\n  - .\nallowBuilds:\n  esbuild: set this to true or false\n')

  const empty = await policyDir(t, '{}\n')
  assert.deepEqual(await readPolicy(empty), { keys: [], pending: [] })
  await recordPendingBuilds(empty, 'Ignored build scripts: esbuild\n')
  assert.equal(
    await readFile(path.join(empty, 'pnpm-workspace.yaml'), 'utf8'),
    `allowBuilds:\n  esbuild: ${UNDECIDED_BUILD}\n`,
  )
})
