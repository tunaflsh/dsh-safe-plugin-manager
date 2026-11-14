import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  activationFor,
  classifySource,
  exportEntry,
  installMode,
  manifestProblems,
} from '../lib/spec.js'

test('local sources must be absolute and are saved as file: specs', () => {
  assert.deepEqual(classifySource({ source: 'local', target: '/tmp/a-1.0.0.tgz' }), {
    kind: 'local',
    input: '/tmp/a-1.0.0.tgz',
    spec: 'file:/tmp/a-1.0.0.tgz',
  })
  assert.throws(() => classifySource({ source: 'local', target: './a.tgz' }), /absolute path/)
  assert.throws(() => classifySource({ source: 'local', target: 'link:/tmp/a' }), /out of scope/)
})

test('npm specs keep their range and reject other schemes', () => {
  assert.equal(classifySource({ source: 'npm', target: 'my-plugin@1.2.3' }).spec, 'my-plugin@1.2.3')
  assert.equal(classifySource({ source: 'npm', target: '@scope/my-plugin@^1' }).spec, '@scope/my-plugin@^1')
  assert.throws(() => classifySource({ source: 'npm', target: 'github:o/r' }), /not a plain npm package spec/)
  assert.throws(() => classifySource({ source: 'npm', target: 'file:/tmp/a.tgz' }), /not a plain npm package spec/)
})

test('GitHub refs normalize to a pinned shorthand', () => {
  assert.deepEqual(classifySource({ source: 'github', target: 'github:o/r#abcdef' }), {
    kind: 'github',
    input: 'github:o/r#abcdef',
    spec: 'github:o/r#abcdef',
  })
  assert.equal(
    classifySource({ source: 'github', target: 'https://github.com/o/r.git#abcdef' }).spec,
    'github:o/r#abcdef',
  )
  assert.throws(() => classifySource({ source: 'github', target: 'bitbucket:o/r' }), /GitHub/)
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

test('missing bundle declaration, workspace specs and links are reported', () => {
  const problems = manifestProblems({
    name: 'dsh-x',
    version: '1.0.0',
    exports: { '.': { default: './index.js' } },
    dependencies: { dep: 'workspace:^', linked: 'link:/tmp/l' },
  })
  const codes = problems.map((problem) => problem.code)
  assert.ok(codes.includes('not-a-bundle'))
  assert.ok(codes.includes('workspace-spec'))
  assert.ok(codes.includes('link-spec'))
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

test('mode and activation follow the ordered bundle list', () => {
  assert.equal(installMode(['a'], 'a'), 'update')
  assert.equal(installMode(['a'], 'b'), 'new')
  assert.deepEqual(activationFor(['a'], 'a'), { mode: 'update', addBundle: null, nextBundles: ['a'] })
  assert.deepEqual(activationFor(['a'], 'b'), { mode: 'new', addBundle: 'b', nextBundles: ['a', 'b'] })
})
