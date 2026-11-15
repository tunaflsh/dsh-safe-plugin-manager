import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { acquireLock } from '../lib/paths.js'

test('the lock uses the DSH pid record and never steals a live holder', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-lock-'))
  const target = path.join(dir, 'package.json')
  await writeFile(target, '{}\n')
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], { stdio: 'ignore' })
  t.after(() => { child.kill(); return rm(dir, { recursive: true, force: true }) })
  const lockPath = `${target}.lock`
  await writeFile(lockPath, `${child.pid}\n`)
  await assert.rejects(() => acquireLock(target, { waitMs: 200 }), /held by pid/)
  assert.equal(await readFile(lockPath, 'utf8'), `${child.pid}\n`)
  child.kill()
  await new Promise((resolve) => child.once('exit', resolve))
  const release = await acquireLock(target, { waitMs: 500 })
  assert.equal(await readFile(lockPath, 'utf8'), `${process.pid}\n`)
  await release()
  await assert.rejects(() => readFile(lockPath, 'utf8'), /ENOENT/)
})
