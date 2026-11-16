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
import { writeFile as writeFileExclusive } from 'node:fs/promises'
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
  await writeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode)
}

/**
 * Replace a text file atomically with the same random-sibling contract.
 * @param {string} file
 * @param {string} text
 * @param {number} [mode]
 */
export async function writeTextAtomic(file, text, mode = 0o600) {
  await ensureDir(path.dirname(file))
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, text, { mode })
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

function holderExited(record) {
  /* Anything not exactly `<pid>\n` is being written or was cut short. */
  if (!/^\d+\n$/.test(record)) return false
  const pid = Number(record.trim())
  if (pid === 0 || pid > 0x7fffffff || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

async function readLockRecord(lockPath) {
  try {
    return await readFile(lockPath, 'utf8')
  } catch {
    return undefined
  }
}

async function takeOverExitedLock(lockPath) {
  const record = await readLockRecord(lockPath)
  if (record === undefined || !holderExited(record)) return false
  const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  try {
    await writeFileExclusive(claim, `${process.pid}\n`, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'EPERM') return false
    throw error
  }
  try {
    if (await readLockRecord(lockPath) !== record || !holderExited(record)) return false
    await rm(lockPath, { force: true })
    return true
  } catch {
    return false
  } finally {
    await rm(claim, { force: true }).catch(() => {})
  }
}

/**
 * Acquire `<target>.lock` with the same pid-line contract as
 * `@deepseek-ai/dsh-atomic-write`. A record that is not exactly `<pid>\n` is
 * treated as being written; only a proven-exited holder is taken over, using
 * the same claim-file protocol.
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
  const chain = prior.then(() => gate)
  localChains.set(lockPath, chain)
  const localRelease = async () => {
    releaseLocal()
    if (localChains.get(lockPath) === chain) localChains.delete(lockPath)
  }
  let waitTimer
  const localWait = await Promise.race([
    prior.then(() => true),
    new Promise((resolve) => {
      waitTimer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()))
    }),
  ])
  clearTimeout(waitTimer)
  if (!localWait) {
    await localRelease()
    throw new Error(`timed out waiting for the profile writer lock (${lockPath})`)
  }

  const release = async () => {
    try {
      const current = await readFile(lockPath, 'utf8')
      if (current.trim() === String(process.pid)) await rm(lockPath, { force: true })
    } catch {
      /* an unreadable or already removed lock is not ours to keep */
    } finally {
      await localRelease()
    }
  }

  for (;;) {
    try {
      await writeFile(lockPath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
      return release
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        await localRelease()
        throw error
      }
      if (await takeOverExitedLock(lockPath)) continue
      if (Date.now() >= deadline) {
        const record = await readLockRecord(lockPath)
        const holder = record !== undefined && /^\d+\n$/.test(record) ? record.trim() : 'unknown'
        await localRelease()
        throw new Error(`profile writer lock is held by pid ${holder} (${lockPath})`)
      }
      await sleep(120)
    }
  }
}


