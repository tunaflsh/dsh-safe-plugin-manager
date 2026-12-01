import { release } from 'node:os'

/**
 * Read a pnpm-style install spec into the form the installer needs. Mirrors
 * the subset of `plugin_manager install_bundle`'s grammar that we support.
 * `link:` and `portal:` name an absolute local path, like `file:`; a
 * `workspace:` spec is passed to pnpm untouched and refused only if pnpm
 * refuses it.
 *
 * Kept free of filesystem access so the decisions are unit-testable; the
 * installer adds existence and post-install checks.
 *
 * @module dsh-safe-plugin-manager/spec
 */

import { isAbsolute } from 'node:path'

const GIT_SHORTHAND = /^(?:github|gitlab|bitbucket|gist):/i
const GIT_URL = /^git(?:\+[a-z]+)?:\/\/|^git@[^:]+:/i
const HOSTED_REPOSITORY_URL = /^https?:\/\/[^/]+\/[^/]+\/[^/#]+(?:\.git)?(?:#.*)?$/i
const TARBALL = /\.(?:tgz|tar\.gz)(?:#.*)?$/i
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const LOCAL_PREFIX = /^(file|link|portal):/i

/**
 * @typedef {{kind: 'local'|'tarball'|'git'|'registry'|'workspace', spec: string, path?: string, name?: string}} Target
 */

/**
 * @param {string} raw
 * @returns {Target}
 */
export function parseTarget(raw) {
  const spec = String(raw ?? '').trim()
  if (spec === '') throw new Error('target is required')
  if (spec.includes('\0')) throw new Error('target contains a NUL byte')
  /* link: and portal: resolve the same way as file:; the spec keeps its own
   * protocol so pnpm decides what the dependency records. */
  const prefixed = LOCAL_PREFIX.exec(spec)
  if (prefixed !== null) {
    const local = spec.slice(prefixed[0].length)
    if (!isAbsolute(local)) throw new Error('a local path must be absolute')
    return { kind: 'local', spec, path: local }
  }
  const local = spec.replace(/^file:/i, '')
  if (local !== spec || isAbsolute(local)) {
    if (!isAbsolute(local)) throw new Error('a local path must be absolute')
    return { kind: 'local', spec: spec.startsWith('file:') ? spec : `file:${spec}`, path: local }
  }
  if (/^\.{1,2}(?:[\\/]|$)/.test(spec)) throw new Error('a local path must be absolute')
  /* A workspace spec is pnpm's to judge: no workspace under the profile means
   * pnpm fails the install, which is the only refusal this grammar applies. */
  if (/^workspace:/i.test(spec)) return { kind: 'workspace', spec }
  if (GIT_SHORTHAND.test(spec) || GIT_URL.test(spec) || HOSTED_REPOSITORY_URL.test(spec)) {
    return { kind: 'git', spec }
  }
  if (/^https?:\/\//i.test(spec)) {
    if (TARBALL.test(spec)) return { kind: 'tarball', spec }
    throw new Error('a URL must point at a Git repository or a tarball')
  }
  const at = spec.indexOf('@', 1)
  const name = at === -1 ? spec : spec.slice(0, at)
  const range = at === -1 ? undefined : spec.slice(at + 1)
  if (!PACKAGE_NAME.test(name)) throw new Error(`${spec}: not a package name the registry accepts`)
  if (range === '') throw new Error('a version after @ must not be empty')
  return { kind: 'registry', spec, name }
}

/**
 * Problems that make a package unusable as an installable bundle. The caller
 * adds filesystem checks (patch file and entry exist). `link:`, `portal:` and
 * `workspace:` dependency specs are allowed: the artifact may point at host
 * code, and pnpm resolves or refuses them.
 * @param {Record<string, any>} manifest
 * @returns {Array<{code: string, message: string}>}
 */
export function manifestProblems(manifest) {
  const problems = []
  const push = (code, message) => problems.push({ code, message })

  if (!manifest || typeof manifest !== 'object') {
    return [{ code: 'no-manifest', message: 'package.json is missing or not an object' }]
  }
  if (!manifest.name) push('no-name', 'package.json has no name')
  if (!manifest.version) push('no-version', 'package.json has no version')

  const patch = manifest.dsh?.bundle?.patch
  const patches = Array.isArray(patch) ? patch : patch ? [patch] : []
  if (patches.length === 0) push('not-a-bundle', 'package.json declares no dsh.bundle.patch, so it is not an installable bundle')
  if (patches.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    push('bad-bundle-patch', 'dsh.bundle.patch must be a non-empty path string or an array of them')
  }

  if (!exportEntry(manifest)) {
    push('no-entry', 'package.json exports no "." entry; the Loader cannot import the plugin')
  }

  return problems
}

/** The package's main export string, if it declares one. */
export function exportEntry(manifest) {
  const value = manifest?.exports
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return undefined
  const root = value['.'] ?? (value.import || value.default ? value : undefined)
  if (typeof root === 'string') return root
  if (!root || typeof root !== 'object') return undefined
  for (const key of ['default', 'import', 'node', 'require']) {
    if (typeof root[key] === 'string') return root[key]
  }
  return undefined
}

/**
 * @param {string[]} bundles ordered dsh.profile.bundles list
 * @param {string} name
 */
export function installMode(bundles, name) {
  return bundles.includes(name) ? 'update' : 'new'
}


function isWslHost() {
  return process.platform === 'linux'
    && (process.env.WSL_DISTRO_NAME !== undefined || release().toLowerCase().includes('microsoft'))
}

const NODE_PLATFORMS = new Set([
  'aix', 'android', 'darwin', 'freebsd', 'haiku', 'linux', 'openbsd', 'sunos', 'win32', 'cygwin', 'netbsd',
])

/**
 * The refusal a `dsh.bundle.platforms` declaration produces on this host.
 * A malformed declaration is a plain problem. A valid declaration that
 * excludes the host carries the declared platforms so the patched manager can
 * report the host's `unsupported-platform` refusal with `error.platforms`.
 * @param {unknown} platforms
 * @param {string} [platform]
 * @param {boolean} [wsl]
 * @returns {{message: string, platforms?: string[]} | undefined}
 */
export function platformRefusal(platforms, platform = process.platform, wsl = isWslHost()) {
  if (platforms === undefined) return undefined
  if (!Array.isArray(platforms) || platforms.length === 0
    || !platforms.every((value) => typeof value === 'string' && (value === 'wsl' || NODE_PLATFORMS.has(value)))) {
    return { message: 'dsh.bundle.platforms must be a nonempty list of Node platform names or wsl' }
  }
  if (platforms.includes(platform)) return undefined
  if (platforms.includes('wsl') && wsl) return undefined
  return {
    message: `bundle supports platforms ${platforms.join(', ')}; this host is ${platform}`,
    platforms: [...platforms],
  }
}

/**
 * Return why a `dsh.bundle.platforms` declaration excludes this host, if it does.
 * @param {unknown} platforms
 * @param {string} [platform]
 * @param {boolean} [wsl]
 */
export function platformProblem(platforms, platform = process.platform, wsl = isWslHost()) {
  return platformRefusal(platforms, platform, wsl)?.message
}
