/**
 * Filesystem primitives for the safe installer: state paths, atomic writes,
 * a cross-process lock that shares the profile writer lock's name, and an
 * append-only journal.
 *
 * The lock file is `<profile>/package.json.lock`, the same sibling the Harness
 * plugin manager takes through `@deepseek-ai/dsh-atomic-write`'s `withFileLock`.
 * We cannot import that package from a plugin (host internals), so we
 * reimplement the `wx`-create + pid + stale-takeover contract here.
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
    host: path.join(dir, 'host.json'),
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

export async function sha256Value(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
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

/**
 * Acquire `<target>.lock` with exclusive create. A lock whose recorded process
 * is gone, or which is older than `staleMs`, is taken over; a live holder is
 * waited for up to `waitMs`.
 * @param {string} target path whose sibling `<target>.lock` serializes writers
 * @param {{waitMs?: number, staleMs?: number}} [options]
 * @returns {Promise<() => Promise<void>>} release
 */
export async function acquireLock(target, options = {}) {
  const { waitMs = 120_000, staleMs = 120_000 } = options
  const lockPath = `${target}.lock`
  const token = randomBytes(6).toString('hex')
  const record = JSON.stringify({ pid: process.pid, token, tool: 'dsh-safe-install', time: Date.now() })
  const deadline = Date.now() + waitMs

  for (;;) {
    try {
      await writeFile(lockPath, record, { flag: 'wx', mode: 0o600 })
      return async () => {
        try {
          const current = await readFile(lockPath, 'utf8')
          if (JSON.parse(current).token === token) await rm(lockPath, { force: true })
        } catch {
          /* an unreadable or already removed lock is not ours to keep */
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let holder
      try {
        holder = JSON.parse(await readFile(lockPath, 'utf8'))
      } catch {
        holder = undefined
      }
      const age = Date.now() - Number(holder?.time ?? 0)
      const dead = holder?.pid !== undefined && !pidAlive(holder.pid)
      if (dead || !holder || age > staleMs) {
        await rm(lockPath, { force: true })
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`profile writer lock is held by pid ${holder.pid} (${lockPath})`)
      }
      await sleep(120)
    }
  }
}

/** @param {string} profileDir @param {() => Promise<any>} fn */
export async function withProfileLock(profileDir, fn) {
  const release = await acquireLock(path.join(profileDir, 'package.json'))
  try {
    return await fn()
  } finally {
    await release()
  }
}

/**
 * A host process records itself so the CLI can refuse to activate while DSH is
 * running. A dead pid, a future timestamp, or a missing file all mean "down".
 * @param {string} hostFile
 */
export async function hostIsAlive(hostFile) {
  const record = await readJson(hostFile).catch(() => undefined)
  if (!record?.pid) return false
  if (!pidAlive(record.pid)) return false
  const age = Date.now() - Number(record.startedAt ?? 0)
  return age >= 0 && age < 7 * 24 * 60 * 60 * 1000
}
