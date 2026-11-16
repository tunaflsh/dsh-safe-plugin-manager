/**
 * DSH version compatibility preflight for the safe install path.
 *
 * The host owns the decision. `@deepseek-ai/dsh-app-boot` exports
 * `getDshRuntimeVersion`, `evaluatePluginCompatibility` and
 * `readProfileVersionExemptions`; this module only resolves that package from
 * the running DSH app, reads a target manifest before staging, and turns the
 * host's answer into the `incompatible-version` refusal the plugin manager
 * uses. When the host module cannot be resolved (an app layout we do not
 * know), the check is skipped with a warning instead of failing the install:
 * the safe path must not be stricter than the host that owns the policy.
 *
 * @module dsh-safe-plugin-manager/compat
 */

import { spawn } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** The host package that owns the plugin/runtime compatibility decision. */
export const HOST_MODULE = '@deepseek-ai/dsh-app-boot'

/** The refusal code core's plugin manager reports for an unmet DSH requirement. */
export const INCOMPATIBLE_CODE = 'incompatible-version'

/** Exports this module needs from the host; a partial module is treated as unresolved. */
const HOST_API = ['getDshRuntimeVersion', 'evaluatePluginCompatibility', 'readProfileVersionExemptions']

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Paths to ask Node's resolver from, in order of how directly they name the
 * running app. The profile's install anchor (`.../@deepseek-ai/dsh/package.json`)
 * is the most precise; the process entry and the app directory in `argv` cover
 * a CLI and the desktop host; the plugin's own location is last.
 * @param {{argv?: string[], cwd?: string, env?: NodeJS.ProcessEnv, installAnchor?: string, moduleUrl?: string}} [facts]
 * @returns {string[]}
 */
export function hostModuleCandidates({
  argv = process.argv,
  cwd = process.cwd(),
  env = process.env,
  installAnchor,
  moduleUrl = import.meta.url,
} = {}) {
  const candidates = []
  const add = (value) => {
    if (typeof value === 'string' && value.trim() !== '' && !candidates.includes(value)) candidates.push(value)
  }
  add(installAnchor)
  const runtime = env.DSH_PRIMARY_RUNTIME
  if (typeof runtime === 'string' && runtime !== '') {
    add(path.join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  for (const arg of argv.slice(1)) {
    if (typeof arg !== 'string' || arg === '' || !path.isAbsolute(arg)) continue
    add(arg)
  }
  add(path.join(cwd, 'package.json'))
  try {
    add(fileURLToPath(moduleUrl))
  } catch {
    /* a URL that is not a file adds no base */
  }
  return candidates
}

/** A directory resolves like its package.json; a file resolves like itself. */
function requireBase(candidate) {
  try {
    return statSync(candidate).isDirectory() ? path.join(candidate, 'package.json') : candidate
  } catch {
    return candidate
  }
}

/**
 * Resolve and import the host compatibility module from the first candidate
 * that carries it. Never throws: an unresolvable host is a skipped check with
 * a warning, which the caller surfaces on the change result.
 * @param {{candidates?: string[], requireFrom?: (base: string) => NodeJS.Require, importer?: (href: string) => Promise<object>}} [options]
 * @returns {Promise<{host?: object, path?: string, warning?: string}>}
 */
export async function loadHostModule({
  candidates,
  installAnchor,
  cwd,
  argv,
  env,
  requireFrom = createRequire,
  importer = (href) => import(href),
} = {}) {
  const bases = candidates ?? hostModuleCandidates({ installAnchor, cwd, argv, env })
  const failures = []
  for (const candidate of bases) {
    let resolved
    try {
      resolved = requireFrom(requireBase(candidate)).resolve(HOST_MODULE)
    } catch (error) {
      failures.push(`${candidate}: ${messageOf(error).split('\n')[0]}`)
      continue
    }
    let loaded
    try {
      loaded = await importer(pathToFileURL(resolved).href)
    } catch (error) {
      failures.push(`${resolved}: ${messageOf(error).split('\n')[0]}`)
      continue
    }
    const missing = HOST_API.filter((name) => typeof loaded?.[name] !== 'function')
    if (missing.length > 0) {
      failures.push(`${resolved}: missing export ${missing.join(', ')}`)
      continue
    }
    return { host: loaded, path: resolved }
  }
  const first = failures[0] ?? 'no candidate path was available'
  return {
    host: undefined,
    warning:
      `dsh version compatibility was not checked: cannot resolve ${HOST_MODULE} from the running DSH app (${first}); `
      + 'the install continues',
  }
}

/**
 * Prepare one stage-wide compatibility checker. The runtime version and the
 * profile's exact-version exemptions are read once; `evaluate` then answers
 * for each manifest the stage sees.
 * @param {{dir: string, installAnchor?: string}} profile
 * @param {{host?: object, loadHost?: Function, runtimeVersion?: string, exemptions?: Record<string, string[]>, onWarning?: (message: string) => void}} [options]
 * @returns {Promise<{available: boolean, warning?: string, runtimeVersion?: string, exemptions?: Record<string, string[]>, evaluate: (manifest: object) => object | undefined}>}
 */
export async function openCompatibility(profile, {
  host,
  loadHost = loadHostModule,
  runtimeVersion,
  exemptions,
  onWarning,
} = {}) {
  const warn = (message) => {
    try {
      onWarning?.(message)
    } catch {
      /* a listener must not break the install */
    }
  }
  let loaded
  if (host !== undefined) {
    loaded = { host }
  } else {
    try {
      loaded = await loadHost({ installAnchor: profile?.installAnchor, cwd: profile?.dir })
    } catch (error) {
      loaded = {
        host: undefined,
        warning: `dsh version compatibility was not checked: resolving ${HOST_MODULE} failed (${messageOf(error)}); the install continues`,
      }
    }
  }
  if (loaded?.host === undefined) {
    const warning = loaded?.warning
      ?? `dsh version compatibility was not checked: ${HOST_MODULE} is unavailable; the install continues`
    warn(warning)
    return { available: false, warning, evaluate: () => undefined }
  }
  const hostModule = loaded.host
  let version = runtimeVersion
  let exemptionMap = exemptions
  try {
    version ??= hostModule.getDshRuntimeVersion()
    exemptionMap ??= hostModule.readProfileVersionExemptions(profile.dir)
  } catch (error) {
    const warning = `dsh version compatibility was not checked: ${messageOf(error)}; the install continues`
    warn(warning)
    return { available: false, warning, evaluate: () => undefined }
  }
  return {
    available: true,
    runtimeVersion: version,
    exemptions: exemptionMap,
    evaluate(manifest) {
      return hostModule.evaluatePluginCompatibility(manifest, exemptionMap, version)
    },
  }
}

function labelOf(manifest) {
  return `${manifest?.name ?? 'the package'}@${manifest?.version ?? '?'}`
}

/**
 * Apply the host's decision to one manifest. A malformed manifest keeps its
 * own install-time diagnosis: the host's refusal to validate it is reported as
 * a skipped check, not turned into a compatibility refusal.
 * @param {{available: boolean, evaluate: Function} | undefined} compat
 * @param {object | undefined} manifest
 * @returns {{issue?: object, warning?: string} | undefined}
 */
export function checkManifest(compat, manifest) {
  if (compat?.available !== true || manifest === undefined || manifest === null) return undefined
  let issue
  try {
    issue = compat.evaluate(manifest)
  } catch (error) {
    return {
      warning: `dsh version compatibility for ${labelOf(manifest)} was not checked: ${messageOf(error)}; the install continues`,
    }
  }
  if (issue === undefined || issue === null || issue.exempted === true) return undefined
  return { issue }
}

/**
 * The package record core reports for an `incompatible-version` refusal.
 * @param {object} issue
 * @returns {{name: string, version: string, runtimeVersion: string, requirements: Record<string, string>}}
 */
export function incompatiblePlugin(issue) {
  return {
    name: issue.name,
    version: issue.version,
    runtimeVersion: issue.runtimeVersion,
    requirements: { ...issue.requirements },
  }
}

/**
 * The error `stage()` throws for an unmet, unexempted requirement. The
 * safe path's `installBundle` patch turns the code and details into a failed
 * `ChangeResult`, so the surface keeps core's refusal vocabulary.
 * @param {object} issue
 * @returns {Error & {code: string, incompatible: object[]}}
 */
export function incompatibleError(issue) {
  const key = `${issue.name}@${issue.version}`
  const requirements = JSON.stringify(issue.requirements)
  const error = new Error(
    `Plugin ${key} is incompatible with dsh ${issue.runtimeVersion}: requirements ${requirements}. `
    + 'Running it may cause crashes or data loss. '
    + 'Update the plugin or install a plugin version compatible with this dsh runtime. '
    + `To accept this risk explicitly, grant the exact-version exemption for ${key} on dsh ${issue.runtimeVersion} `
    + 'with `dsh plugin allow-version` or the plugin manager, then retry the installation or restart dsh.',
  )
  error.code = INCOMPATIBLE_CODE
  error.incompatible = [incompatiblePlugin(issue)]
  return error
}

/**
 * Read `package/package.json` out of a `.tgz` with the platform tar.
 * @param {string} tgz
 * @returns {Promise<object | undefined>}
 */
export function readTarballManifest(tgz) {
  return new Promise((resolve) => {
    const child = spawn('tar', ['-xzOf', tgz, 'package/package.json'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += chunk
      if (out.length > 512 * 1024) child.kill()
    })
    child.on('error', () => resolve(undefined))
    child.on('close', (code) => {
      if (code !== 0) return resolve(undefined)
      try {
        resolve(JSON.parse(out))
      } catch {
        resolve(undefined)
      }
    })
  })
}

/**
 * The manifest a local target carries before staging: a directory's
 * `package.json`, a tarball's packed manifest. Registry and Git targets are
 * resolved by the package manager, so they have none to read yet; their
 * installed manifest is checked after `pnpm add`.
 * @param {{kind?: string, path?: string} | undefined} target
 * @returns {Promise<object | undefined>}
 */
export async function readTargetManifest(target) {
  if (target?.kind !== 'local' || typeof target.path !== 'string') return undefined
  let info
  try {
    info = await stat(target.path)
  } catch {
    return undefined
  }
  if (info.isDirectory()) {
    try {
      return JSON.parse(await readFile(path.join(target.path, 'package.json'), 'utf8'))
    } catch {
      return undefined
    }
  }
  if (info.isFile()) return readTarballManifest(target.path)
  return undefined
}
