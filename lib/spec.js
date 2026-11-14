/**
 * Pure plan logic: classify a source into a pnpm spec, validate a bundle
 * manifest, and decide whether a target is an update or a new bundle.
 *
 * Kept free of filesystem access so the decisions are unit-testable; the
 * installer adds the existence and post-install checks.
 *
 * @module dsh-safe-plugin-manager/spec
 */

export const SOURCE_KINDS = ['local', 'npm', 'github']

const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const NPM_SPEC = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[^\s/]+)?$/i
const GITHUB_SHORT = /^github:([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*?)(?:#([^\s#]+))?$/i
const GITHUB_URL = /^(?:git\+)?https:\/\/github\.com\/([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*?)(?:\.git)?(?:#([^\s#]+))?\/?$/i

/**
 * @typedef {{kind: 'local'|'npm'|'github', input: string, spec: string}} Target
 */

/**
 * Validate the requested source and return the spec handed to the package
 * manager. Local targets must be absolute paths; `link:` is refused on purpose.
 * @param {{source: string, target: string}} request
 * @returns {Target}
 */
export function classifySource(request) {
  const source = String(request?.source ?? '').trim()
  const target = String(request?.target ?? '').trim()

  if (!SOURCE_KINDS.includes(source)) {
    throw new Error(`source must be one of ${SOURCE_KINDS.join(', ')}`)
  }
  if (target === '') throw new Error('target is required')
  if (target.includes('\0')) throw new Error('target contains a NUL byte')
  if (/^(link|portal|workspace):/i.test(target)) {
    throw new Error(`${target}: link/portal/workspace sources are out of scope; install a packed artifact or a registry/Git source`)
  }

  if (source === 'local') {
    if (!target.startsWith('/') && !/^[a-z]:[\\/]/i.test(target)) {
      throw new Error('a local target must be an absolute path to a packed tarball or a package directory')
    }
    return { kind: 'local', input: target, spec: `file:${target}` }
  }

  if (source === 'npm') {
    if (!NPM_SPEC.test(target)) throw new Error(`${target}: not a plain npm package spec`)
    return { kind: 'npm', input: target, spec: target }
  }

  const short = GITHUB_SHORT.exec(target)
  if (short) {
    const ref = short[3] ? `#${short[3]}` : ''
    return { kind: 'github', input: target, spec: `github:${short[1]}/${short[2]}${ref}` }
  }
  const url = GITHUB_URL.exec(target)
  if (url) {
    const ref = url[3] ? `#${url[3]}` : ''
    return { kind: 'github', input: target, spec: `github:${url[1]}/${url[2]}${ref}` }
  }
  throw new Error(`${target}: use github:owner/repo[#ref] or a GitHub HTTPS URL`)
}

/** @param {string} spec */
export function isLinkSpec(spec) {
  return /^(link|portal):/i.test(String(spec ?? ''))
}

/**
 * Problems that make a package unusable as an installable bundle. The caller
 * adds filesystem checks (patch file and entry exist).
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

  const dependencyFields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']
  for (const field of dependencyFields) {
    const specs = manifest[field]
    if (!specs) continue
    for (const [name, spec] of Object.entries(specs)) {
      if (typeof spec === 'string' && /^workspace:/.test(spec)) {
        push('workspace-spec', `${field}.${name} is a workspace: spec; the packed artifact must not carry one`)
      }
      if (field !== 'peerDependencies' && typeof spec === 'string' && /^(link|portal):/.test(spec)) {
        push('link-spec', `${field}.${name} is a ${spec.split(':')[0]}: spec; link packages are out of scope`)
      }
    }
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

/**
 * Activation edits for a staged bundle. `new` appends to the selection;
 * `update` leaves the selection untouched and only needs a restart.
 * @param {string[]} bundles
 * @param {string} name
 */
export function activationFor(bundles, name) {
  const mode = installMode(bundles, name)
  if (mode === 'update') return { mode, addBundle: null, nextBundles: [...bundles] }
  return { mode, addBundle: name, nextBundles: [...bundles, name] }
}

/** @param {string} spec */
export function describeSource(spec) {
  return spec
}

/**
 * The package name an npm spec installs, without its version or range.
 * Undefined for specs whose name is only known after the install (GitHub).
 * @param {string} spec
 */
export function npmPackageName(spec) {
  const match = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@[^\s/]+)?$/i.exec(String(spec ?? ''))
  return match ? match[1] : undefined
}
