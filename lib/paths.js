/**
 * Filesystem primitives for the safe installer: state paths, atomic writes,
 * a cross-process lock that shares the profile writer lock's name, and an
 * append-only journal.
 *
 * The lock file is `<profile>/package.json.lock`, the same sibling the Harness
 * plugin manager takes through `@deepseek-ai/dsh-atomic-write`'s `withFileLock`.
 * We cannot import that package from a plugin (host internals), so we
 * reimplement the `wx`-create + pid + exited-holder takeover contract here.
 *
 * @module dsh-safe-plugin-manager/paths
 */

import { createHash, randomBytes } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const STATE_DIR = '.safe-install'

/** @param {string} profileDir */
export function statePaths(profileDir) {
  const dir = path.join(profileDir, STATE_DIR)
  return {
    dir,
    marker: path.join(dir, 'pending.json'),
    journal: path.join(dir, 'journal.jsonl'),
    backups: path.join(dir, 'backups'),
    lock: path.join(profileDir, 'package.json.lock'),
  }
}

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
}

export async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Replace a file atomically: a random-suffix sibling with exclusive create,
 * then rename. Readers see the old or the new complete content.
 * @param {string} file
 * @param {unknown} value
 * @param {number} [mode]
 */
export async function writeJsonAtomic(file, value, mode = 0o600) {
  await ensureDir(path.dirname(file))
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode })
  await rename(temp, file)
}

export async function appendJournal(journal, entry) {
  await ensureDir(path.dirname(journal))
  await appendFile(journal, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 })
}

export async function sha256File(file) {
  const data = await readFile(file)
  return createHash('sha256').update(data).digest('hex')
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** One in-process queue per lock path; the DSH lock itself is pid-based. */
const localChains = new Map()

/**
 * Acquire `<target>.lock` with the same pid-line contract as
 * `@deepseek-ai/dsh-atomic-write`: the file contains `${pid}\n`, a live holder
 * is waited for, and only an exited holder's lock is taken over.
 * @param {string} target path whose sibling `<target>.lock` serializes writers
 * @param {{waitMs?: number}} [options]
 * @returns {Promise<() => Promise<void>>} release
 */
export async function acquireLock(target, options = {}) {
  const { waitMs = 120_000 } = options
  const lockPath = `${target}.lock`
  const deadline = Date.now() + waitMs

  let releaseLocal
  const gate = new Promise((resolve) => { releaseLocal = resolve })
  const prior = localChains.get(lockPath) ?? Promise.resolve()
  localChains.set(lockPath, prior.then(() => gate))
  await prior

  const release = async () => {
    try {
      const current = await readFile(lockPath, 'utf8')
      if (current.trim() === String(process.pid)) await rm(lockPath, { force: true })
    } catch {
      /* an unreadable or already removed lock is not ours to keep */
    } finally {
      releaseLocal()
    }
  }

  for (;;) {
    try {
      await writeFile(lockPath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
      return release
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        releaseLocal()
        throw error
      }
      let holderPid
      try {
        holderPid = Number.parseInt((await readFile(lockPath, 'utf8')).trim(), 10)
      } catch {
        holderPid = undefined
      }
      if (!pidAlive(holderPid)) {
        await rm(lockPath, { force: true })
        continue
      }
      if (Date.now() >= deadline) {
        releaseLocal()
        throw new Error(`profile writer lock is held by pid ${holderPid} (${lockPath})`)
      }
      await sleep(120)
    }
  }
}


