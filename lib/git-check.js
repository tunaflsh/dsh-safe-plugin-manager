/**
 * The GitHub connection check the safe install path runs before a Git install.
 *
 * Core `plugin_manager` reads a GitHub repository with `git ls-remote` before
 * pnpm starts, bounded by `githubConnectionTimeoutMs`. Only a network failure
 * or the deadline stops the installation; a stop streams the check as the
 * installation's only install-log run under its request id, so the dialog can
 * show why pnpm never ran. Every other failure (credentials, a missing
 * repository) leaves authentication and transport fallback to pnpm.
 *
 * The safe path runs the same bounded check with the same repository line and
 * the same log shape. Three details differ, because a standalone plugin cannot
 * reuse the host's own helpers:
 * - core scrubs the parent environment through `@deepseek-ai/dsh-subprocess`;
 *   this module passes `process.env` filtered of the prompt variables only;
 * - core writes the check's complete output to a log directory under
 *   `.plugin-manager/logs/`; this module keeps the bounded tail in memory, and
 *   its failure result carries `logPath: ''`;
 * - core uses `execa`; this module spawns the check, and terminates its whole
 *   process group so a timed-out or cancelled check cannot leave a child
 *   holding the output pipe.
 *
 * @module dsh-safe-plugin-manager/git-check
 */

import { spawn } from 'node:child_process'

/** The forms pnpm resolves through a git host, mirrored from `lib/spec.js`. */
const GIT_SHORTHAND = /^(?:github|gitlab|bitbucket|gist):/i
const GIT_URL = /^git(?:\+[a-z]+)?:\/\/|^git@[^:]+:/i
const HOSTED_REPOSITORY_URL = /^https?:\/\/[^/]+\/[^/]+\/[^/#]+(?:\.git)?(?:#.*)?$/i
/** A tarball URL is fetched, not cloned, even when a hosted-repository pattern matches it. */
const TARBALL_SPEC = /\.(?:tgz|tar\.gz)(?:#.*)?$/i

/** The hosts pnpm's shorthands stand for. */
const GIT_SHORTHAND_HOSTS = Object.freeze({
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
  gist: 'gist.github.com',
})

/** The user information of an http(s) URL, up to the last `@` before the path. */
const HTTP_USER_INFO = /^((?:git\+)?https?:\/\/)[^/]*@/i

/** The hosts a connection check covers: GitHub and its subdomains, as core checks them. */
const CHECKED_HOST = /(^|\.)github\.com$/i

/**
 * How a failed check is read, in the order the patterns decide. Mirrored from
 * core's install-failure classifier: the specific codes before the generic
 * network family, so `permission denied` from a private repository is not
 * mistaken for a connection failure.
 */
const LOG_KINDS = Object.freeze([
  ['build-blocked', /ERR_PNPM_IGNORED_BUILDS|Ignored build scripts|ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED/],
  ['not-found', /ERR_PNPM_FETCH_404|\bE404\b|404 Not Found|Not Found - GET/],
  ['no-matching-version', /ERR_PNPM_NO_MATCHING_VERSION|\bETARGET\b|No matching version/],
  ['disk-full', /\bENOSPC\b|no space left on device/i],
  ['permission', /\bEACCES\b|\bEPERM\b|permission denied/i],
  ['integrity', /ERR_PNPM_TARBALL_INTEGRITY|ERR_PNPM_BAD_TARBALL_SIZE|\bEINTEGRITY\b/],
  ['unknown', /The requested URL returned error: 40[134]\b/],
  ['network', /\bENOTFOUND\b|\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bEAI_AGAIN\b|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_5\d\d|ERR_PNPM_FETCH_TIMEOUT|\bFETCH_ERROR\b|socket hang up|Could not resolve host|unable to access/],
])

/** The host a git spec is cloned from: the shorthand's host, the scp-like user@host, or the URL's host with its port. */
function gitHost(spec) {
  const shorthand = /^([a-z]+):/i.exec(spec)?.[1]?.toLowerCase()
  if (shorthand !== undefined && Object.hasOwn(GIT_SHORTHAND_HOSTS, shorthand)) return GIT_SHORTHAND_HOSTS[shorthand]
  const scp = /^git@([^:]+):/i.exec(spec)?.[1]
  if (scp !== undefined) return scp.toLowerCase()
  try {
    return new URL(spec.replace(/^git\+/i, '')).host
  } catch {
    return undefined
  }
}

/**
 * Read the GitHub repository a spec names, if a connection check applies.
 * @param {unknown} spec the install spec as the caller typed it.
 * @returns {{host: string, repository: string} | undefined} the host label the
 * check reports, and the repository line `git ls-remote` runs (credentials kept
 * for the run; the log drops them).
 */
export function githubRepositoryOf(spec) {
  const text = String(spec ?? '').trim()
  if (text === '' || TARBALL_SPEC.test(text)) return undefined
  if (!(GIT_SHORTHAND.test(text) || GIT_URL.test(text) || HOSTED_REPOSITORY_URL.test(text))) return undefined
  const host = gitHost(text)
  if (host === undefined) return undefined
  /* `URL.host` carries a port; core compares the host without one. */
  const bare = host.toLowerCase().replace(/:.*$/, '')
  if (!CHECKED_HOST.test(bare)) return undefined
  const repository = text
    .replace(/#.*$/s, '')
    .replace(/^(?:github|gitlab|bitbucket|gist):/i, `https://${bare}/`)
    .replace(/^git\+/i, '')
  return { host: bare, repository }
}

/**
 * Classify a failed check.
 * @param {string} output the check's bounded output.
 * @param {boolean} timedOut whether the deadline stopped it.
 * @returns {string} the failure kind; only `network` and `timeout` stop an install.
 */
export function classifyGithubConnectionFailure(output, timedOut) {
  if (timedOut === true) return 'timeout'
  for (const [kind, pattern] of LOG_KINDS) {
    if (pattern.test(output)) return kind
  }
  return 'unknown'
}

/**
 * Run one bounded, read-only Git connection check.
 * @param {string} repository the repository line to read.
 * @param {{cwd?: string, env?: Record<string, string | undefined>, host?: string, timeoutMs?: number, outputBytes?: number, signal?: AbortSignal}} [options]
 * the profile directory, the profile package manager's environment, the host
 * the synthesized timeout line names, the deadline, the output bound, and the
 * operation's cancellation.
 * @returns {Promise<undefined | {argv: string[], exitCode: number, output: string, truncated: boolean, timedOut: boolean, kind: string}>}
 * undefined when the repository answered or the caller stopped the check; the
 * failure, with the recorded command line, otherwise.
 */
export function checkGithubConnection(repository, options = {}) {
  const {
    cwd,
    env = {},
    host = 'github',
    timeoutMs = 5_000,
    outputBytes = 16 * 1024,
    signal,
  } = options
  const argv = ['git', '-c', 'credential.helper=', 'ls-remote', '--', repository, 'HEAD']
  const recordedArgv = ['git', '-c', 'credential.helper=', 'ls-remote', '--', repository.replace(HTTP_USER_INFO, '$1'), 'HEAD']
  return new Promise((resolve) => {
    let timedOut = false
    let aborted = false
    let finished = false
    let total = 0
    let tail = ''
    const child = spawn(argv[0], argv.slice(1), {
      ...(cwd === undefined ? {} : { cwd }),
      /* Its own process group, so a timeout or a cancellation reaches the
       * check's children too; a surviving child would hold the output pipe. */
      detached: true,
      env: {
        ...process.env,
        ...env,
        LC_ALL: 'C',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '',
        SSH_ASKPASS: '',
        SSH_ASKPASS_REQUIRE: 'never',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    const finish = (value) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolve(value)
    }
    const kill = () => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          /* the check is already gone */
        }
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    timer.unref?.()
    const abort = () => {
      aborted = true
      kill()
    }
    signal?.addEventListener('abort', abort, { once: true })
    child.stderr.on('data', (chunk) => {
      const text = String(chunk)
      total += text.length
      tail = (tail + text).slice(-outputBytes)
    })
    child.on('error', (error) => {
      finish({
        argv: recordedArgv,
        exitCode: 127,
        output: String(error?.message ?? error),
        truncated: false,
        timedOut: false,
        /* A git that never ran changes nothing a registry could answer. */
        kind: 'pnpm-missing',
      })
    })
    child.on('close', (code) => {
      if (aborted === true || signal?.aborted === true) {
        finish(undefined)
        return
      }
      if (code === 0) {
        finish(undefined)
        return
      }
      let output = tail
      if (output === '' && timedOut === true) output = `dsh: connection to ${host} timed out after ${String(timeoutMs)}ms\n`
      if (output === '') output = 'Git connection check failed'
      finish({
        argv: recordedArgv,
        exitCode: Number.isInteger(code) ? code : 1,
        output,
        truncated: total > outputBytes,
        timedOut,
        kind: classifyGithubConnectionFailure(output, timedOut),
      })
    })
    /* A signal that aborted before the listener was attached still stops the check. */
    if (signal?.aborted === true) abort()
  })
}
