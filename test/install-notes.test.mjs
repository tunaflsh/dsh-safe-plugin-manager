import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'

test('install notes warn that link/portal/workspace targets point at mutable host code', async () => {
  const source = await readFile(path.join(import.meta.dirname, '..', 'index.js'), 'utf8')
  assert.match(source, /name: 'dsh-safe-plugin-manager:install-notes',\n\s+order: 550,/)
  assert.match(source, /link:, portal: and workspace: targets point at mutable host code/)
  assert.match(source, /HMR can load changed provider modules during recomposition and break DSH/)
  assert.match(source, /prefer a tarball for a bundle that replaces one of the sandbox, filesystem, shell, or LLM provider rows/)
  assert.match(source, /for example @morlay\/sandbox-profile or dsh-plugin-manager/)
})
