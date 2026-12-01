import assert from 'node:assert/strict'
import { test } from 'node:test'

import { exportEntry, installMode, manifestProblems, parseTarget } from '../lib/spec.js'

test('an absolute path is local, with or without file:', () => {
  assert.deepEqual(parseTarget('/tmp/a-1.0.0.tgz'), {
    kind: 'local',
    spec: 'file:/tmp/a-1.0.0.tgz',
    path: '/tmp/a-1.0.0.tgz',
  })
  assert.equal(parseTarget('file:/tmp/pkg').path, '/tmp/pkg')
})

test('paths that cannot be resolved are refused', () => {
  assert.throws(() => parseTarget('./a.tgz'), /absolute/)
  assert.throws(() => parseTarget('file:relative.tgz'), /absolute/)
  assert.throws(() => parseTarget('link:relative'), /absolute/)
  assert.throws(() => parseTarget('portal:relative'), /absolute/)
})

test('link and portal specs name an absolute local path', () => {
  assert.deepEqual(parseTarget('link:/tmp/a'), { kind: 'local', spec: 'link:/tmp/a', path: '/tmp/a' })
  assert.deepEqual(parseTarget('portal:/tmp/a'), { kind: 'local', spec: 'portal:/tmp/a', path: '/tmp/a' })
})

test('a workspace spec is passed through for pnpm to judge', () => {
  assert.deepEqual(parseTarget('workspace:*'), { kind: 'workspace', spec: 'workspace:*' })
  assert.deepEqual(parseTarget('workspace:^1.2.3'), { kind: 'workspace', spec: 'workspace:^1.2.3' })
})

test('registry specs keep their name and range', () => {
  assert.deepEqual(parseTarget('my-plugin@1.2.3'), { kind: 'registry', spec: 'my-plugin@1.2.3', name: 'my-plugin' })
  assert.deepEqual(parseTarget('@scope/my-plugin'), { kind: 'registry', spec: '@scope/my-plugin', name: '@scope/my-plugin' })
  assert.throws(() => parseTarget('bad name'), /registry accepts/)
  assert.throws(() => parseTarget('pkg@'), /must not be empty/)
})

test('git forms are recognised', () => {
  assert.equal(parseTarget('github:o/r#abcdef').kind, 'git')
  assert.equal(parseTarget('git@github.com:o/r.git').kind, 'git')
  assert.equal(parseTarget('https://github.com/o/r.git#abcdef').kind, 'git')
})

test('an https tarball is a tarball, any other https URL is refused', () => {
  assert.equal(parseTarget('https://example.com/a-1.0.0.tgz').kind, 'tarball')
  assert.throws(() => parseTarget('https://example.com/a.zip'), /Git repository or a tarball/)
})

test('a bundle manifest without problems passes', () => {
  const manifest = {
    name: 'dsh-x',
    version: '1.0.0',
    exports: { '.': './dist/index.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  assert.deepEqual(manifestProblems(manifest), [])
})

test('link, portal and workspace dependencies are allowed in an artifact', () => {
  const problems = manifestProblems({
    name: 'dsh-x',
    version: '1.0.0',
    exports: { '.': './index.js' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    dependencies: { dep: 'workspace:^', linked: 'link:/tmp/l', portaled: 'portal:/tmp/p' },
  })
  assert.deepEqual(problems, [])
})

test('a missing export entry is reported', () => {
  assert.ok(manifestProblems({ name: 'x', version: '1', dsh: { bundle: { patch: './p.yml' } } }).some(
    (problem) => problem.code === 'no-entry',
  ))
})

test('exportEntry understands strings and condition objects', () => {
  assert.equal(exportEntry({ exports: './index.js' }), './index.js')
  assert.equal(exportEntry({ exports: { '.': { import: './esm.js', require: './cjs.js' } } }), './esm.js')
  assert.equal(exportEntry({ exports: { import: './esm.js' } }), './esm.js')
  assert.equal(exportEntry({}), undefined)
})

test('mode follows the ordered bundle list', () => {
  assert.equal(installMode(['a'], 'a'), 'update')
  assert.equal(installMode(['a'], 'b'), 'new')
})

test('platform declarations reject native mismatch and admit wsl only on wsl', async () => {
  const { platformProblem, platformRefusal } = await import('../lib/spec.js')
  assert.equal(platformProblem(['linux'], 'linux', false), undefined)
  assert.match(platformProblem(['darwin'], 'linux', false), /this host is linux/)
  assert.match(platformProblem(['wsl'], 'linux', false), /this host is linux/)
  assert.equal(platformProblem(['wsl'], 'linux', true), undefined)
  assert.match(platformProblem(['nope'], 'linux', true), /nonempty list/)
  /* A valid declaration that excludes the host names the platforms core
   * reports with `unsupported-platform`; a malformed one stays a plain problem. */
  assert.deepEqual(platformRefusal(['darwin'], 'linux', false)?.platforms, ['darwin'])
  assert.deepEqual(platformRefusal(['wsl'], 'linux', false)?.platforms, ['wsl'])
  assert.equal(platformRefusal(['linux'], 'linux', false), undefined)
  assert.equal(platformRefusal(['nope'], 'linux', true)?.platforms, undefined)
})
