/**
 * Build-script approvals in the profile's `pnpm-workspace.yaml`.
 *
 * Mirrors `@deepseek-ai/dsh-plugin-manager`'s `build-approval` module:
 * - `recordPendingBuilds()` turns the packages a failed pnpm run reports as
 *   blocked into `allowBuilds: <name>: set this to true or false` entries;
 * - `approveBuilds()` flips only entries that still await a decision to `true`
 *   and refuses a name that is no longer pending (`stale-approval`);
 * - `blockedBuildNames()` reads the exact keys out of pnpm's report, dropping
 *   wildcard patterns and git URLs that carry a credential.
 *
 * The plugin cannot import the core's `yaml` dependency, so this module edits
 * the block-style `allowBuilds` mapping in place and preserves every other
 * line, comment included. Flow mappings other than `{}` are refused rather
 * than rewritten.
 *
 * @module dsh-safe-plugin-manager/build-approval
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { writeTextAtomic } from './paths.js'

/** Value pnpm leaves for a build script that still needs a decision. */
export const UNDECIDED_BUILD = 'set this to true or false'

/** Where a non-interactive run names the build scripts it skipped. */
const IGNORED_BUILDS = /\bIgnored build scripts: (.+)/

/** The `allowBuilds` key pnpm suggests when it refuses to prepare a git-hosted package. */
const GIT_DEP_PREPARE = /ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED[\s\S]*?^allowBuilds:\r?\n[ \t]+(.+?): true$/m

/** How pnpm reports that a build script still needs a decision. */
const BUILD_BLOCKED = /ERR_PNPM_IGNORED_BUILDS|Ignored build scripts|ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED/

/** Keys this module writes unquoted; anything else is double-quoted. YAML 1.2
 * reserves `@`, backtick, `%` and other indicators as a plain-scalar first
 * character, so scoped package names are quoted. */
const PLAIN_KEY = /^[A-Za-z0-9_][A-Za-z0-9@/._+~-]*$/

const WILDCARD = /[*?]/

const ANCHOR_MESSAGE = 'allowBuilds must not contain YAML anchors or aliases'

/**
 * Whether an `allowBuilds` key names a git URL that carries a credential: a
 * password, or any user name over HTTP(S). Such a key is not recorded, so the
 * credential stays out of the profile settings and the pending list.
 * @param {string} key
 */
function carriesCredential(key) {
  const at = key.indexOf('@git+')
  if (at === -1) return false
  try {
    const url = URL.parse(key.slice(at + '@git+'.length).replace(/#.*$/s, ''))
    return url !== null && (url.password !== '' || (url.username !== '' && /^https?:$/.test(url.protocol)))
  } catch {
    return false
  }
}

/** Whether a failed run's output names a blocked build script. */
export function isBuildBlocked(output) {
  return BUILD_BLOCKED.test(output)
}

/**
 * Read the `allowBuilds` keys a pnpm run reported as ignored build scripts or
 * as a git-hosted package it refused to prepare.
 * @param {string} output Captured output of the run.
 * @returns {string[]} Exact keys in report order; wildcard patterns and git
 *   keys carrying a credential are excluded.
 */
export function blockedBuildNames(output) {
  const ignored = IGNORED_BUILDS.exec(output)?.[1]?.split(',') ?? []
  const git = GIT_DEP_PREPARE.exec(output)?.[1]
  return [...ignored, ...(git === undefined ? [] : [git])]
    .map((name) => name.trim())
    .filter((name) => name !== '' && !WILDCARD.test(name) && !carriesCredential(name))
}

/** Split an unquoted ` # comment` off a scalar, keeping the exact gap. */
function splitComment(raw) {
  let quote = ''
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]
    if (quote === '"') {
      if (char === '\\') index += 1
      else if (char === '"') quote = ''
      continue
    }
    if (quote === "'") {
      if (char === "'") {
        if (raw[index + 1] === "'") index += 1
        else quote = ''
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#' && (index === 0 || /\s/.test(raw[index - 1]))) {
      const value = raw.slice(0, index).trimEnd()
      return { value, trailing: raw.slice(value.length) }
    }
  }
  return { value: raw.trimEnd(), trailing: '' }
}

/** Decode a YAML scalar this module may have written or pnpm may have. */
function unquote(raw) {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      return JSON.parse(raw)
    } catch {
      return raw.slice(1, -1)
    }
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'")
  }
  return raw
}

/** Quote a key when it is not a safe plain YAML scalar. */
function quoteKey(key) {
  return PLAIN_KEY.test(key) ? key : JSON.stringify(key)
}

function lineError(lineNumber, message) {
  return new Error(`pnpm-workspace.yaml line ${lineNumber + 1}: ${message}`)
}

/** Split `key: value` at the mapping colon that belongs to the key. */
function splitMappingLine(content, lineNumber) {
  let keyText
  let rest
  if (content.startsWith('"') || content.startsWith("'")) {
    const quote = content[0]
    let index = 1
    for (;;) {
      if (index >= content.length) throw lineError(lineNumber, 'unterminated quoted mapping key')
      if (quote === '"' && content[index] === '\\') {
        index += 2
        continue
      }
      if (content[index] === quote) {
        if (quote === "'" && content[index + 1] === "'") {
          index += 2
          continue
        }
        break
      }
      index += 1
    }
    keyText = content.slice(0, index + 1)
    let colon = index + 1
    while (content[colon] === ' ' || content[colon] === '\t') colon += 1
    if (content[colon] !== ':') throw lineError(lineNumber, 'a quoted allowBuilds key must be followed by a colon')
    rest = content.slice(colon + 1)
  } else {
    let colon = -1
    for (let index = 0; index < content.length; index += 1) {
      if (content[index] === ':' && (index + 1 === content.length || /\s/.test(content[index + 1]))) {
        colon = index
        break
      }
    }
    if (colon < 0) throw lineError(lineNumber, 'allowBuilds entries must be `name: value` mappings')
    keyText = content.slice(0, colon).trimEnd()
    rest = content.slice(colon + 1)
  }
  const key = unquote(keyText)
  if (key === '') throw lineError(lineNumber, 'allowBuilds contains an empty key')
  if (keyText.startsWith('*') || keyText.startsWith('&')) throw lineError(lineNumber, ANCHOR_MESSAGE)
  const leading = rest.match(/^\s*/)[0]
  const parts = splitComment(rest.slice(leading.length))
  const valueRaw = parts.value
  /* An empty value keeps the original colon-to-comment gap so a later rewrite
   * leaves `name:` followed by a still-valid ` # comment`. */
  const trailing = valueRaw === '' ? (parts.trailing === '' ? '' : `${leading}${parts.trailing}`) : parts.trailing
  if (valueRaw.startsWith('*') || valueRaw.startsWith('&')) throw lineError(lineNumber, ANCHOR_MESSAGE)
  const quoted = valueRaw.startsWith('"') || valueRaw.startsWith("'")
  const value = valueRaw === '' ? undefined : unquote(valueRaw)
  return {
    key,
    keyText,
    value,
    valueRaw,
    quoted,
    trailing,
  }
}

/**
 * Scan `pnpm-workspace.yaml` for its top-level mapping and `allowBuilds` block.
 * Throws for content this module cannot edit without changing its meaning.
 * @param {string} text
 */
function scanPolicy(text) {
  const lines = text.split('\n')
  let headerIndex = -1
  let headerLine = ''
  let inline = ''
  let headerTrailing = ''
  let mappingIndent
  let lastContent = -1
  /** @type {Array<{line: number, indent: number, key: string, keyText: string, value: string | undefined, valueRaw: string, quoted: boolean, trailing: string}>} */
  const entries = []

  const significant = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.trim() !== '' && !/^\s*#/.test(line))
  if (significant.length > 0) {
    const first = significant[0].line.trim()
    if (/^-\s/.test(first)) throw new Error('pnpm-workspace.yaml must be a YAML mapping')
    if (/^[[{]/.test(first) && first !== '{}') {
      throw new Error('pnpm-workspace.yaml root flow mappings are not supported')
    }
  }
  for (const { line, index } of significant) {
    if (line !== line.trimStart()) continue
    if (line === '---' || line === '...' || line.trim() === '{}') continue
    if (!/^allowBuilds\s*:/.test(line)) {
      if (!/:(\s|$)/.test(line)) throw new Error('pnpm-workspace.yaml must be a YAML mapping')
      continue
    }
    if (headerIndex !== -1) throw new Error('allowBuilds is declared more than once')
    headerIndex = index
    const colon = line.indexOf(':', 'allowBuilds'.length)
    headerLine = line.slice(0, colon + 1)
    const parts = splitComment(line.slice(colon + 1).trimStart())
    inline = parts.value
    headerTrailing = parts.trailing
  }

  if (headerIndex !== -1) {
    let blockEnd = lines.length
    for (let index = headerIndex + 1; index < lines.length; index += 1) {
      const line = lines[index]
      if (line.trim() === '' || /^\s*#/.test(line)) continue
      if (line === line.trimStart()) {
        blockEnd = index
        break
      }
    }
    if (inline !== '' && inline !== '{}') {
      throw new Error('allowBuilds must be a YAML block mapping; flow mappings are not supported')
    }
    if (inline === '{}' && lines.slice(headerIndex + 1, blockEnd).some((line) => line.trim() !== '' && !/^\s*#/.test(line))) {
      throw new Error('allowBuilds cannot be both a flow mapping and a block mapping')
    }
    for (let index = headerIndex + 1; index < blockEnd; index += 1) {
      const line = lines[index]
      if (line.trim() === '' || /^\s*#/.test(line)) continue
      if (/^\t/.test(line)) throw lineError(index, 'allowBuilds must be indented with spaces')
      const indent = line.length - line.trimStart().length
      if (indent === 0) continue
      const content = line.trimStart()
      if (content.startsWith('- ') || content.startsWith('-\t')) {
        throw lineError(index, 'allowBuilds must be a YAML mapping, not a sequence')
      }
      if (mappingIndent === undefined) mappingIndent = indent
      if (indent > mappingIndent) throw lineError(index, 'nested allowBuilds values are not supported')
      if (indent < mappingIndent) throw lineError(index, 'inconsistent allowBuilds indentation')
      const entry = splitMappingLine(content, index)
      entries.push({ line: index, indent, ...entry })
      lastContent = index
    }
    if (entries.length > 0) mappingIndent = entries[0].indent
  }

  const keys = entries.map((entry) => entry.key)
  const pending = entries
    .filter((entry) => !WILDCARD.test(entry.key) && entry.value === UNDECIDED_BUILD)
    .map((entry) => entry.key)
  return {
    lines,
    headerIndex,
    headerLine,
    headerTrailing,
    inline,
    mappingIndent,
    entries,
    insertAt: headerIndex === -1 ? lines.length : lastContent === -1 ? headerIndex + 1 : lastContent + 1,
    keys,
    pending,
  }
}

/**
 * Read the `allowBuilds` policy in a profile directory.
 * @param {string} dir Profile directory.
 * @returns {Promise<{keys: string[], pending: string[]}>}
 */
export async function readPolicy(dir) {
  const file = path.join(dir, 'pnpm-workspace.yaml')
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
    return { keys: [], pending: [] }
  }
  const policy = scanPolicy(text)
  return { keys: policy.keys, pending: policy.pending }
}

/**
 * Return `text` with each `allowBuilds` key set to `value`, adding the mapping
 * or section when needed. Every other line is preserved.
 * @param {string} text
 * @param {Map<string, string>} values
 */
function withBuildValues(text, values) {
  if (values.size === 0) return text
  const policy = scanPolicy(text)
  const lines = [...policy.lines]
  if (policy.headerIndex === -1) {
    const base = text.trim() === '{}' ? '' : text.trimEnd()
    const section = [...values].map(([key, value]) => `  ${quoteKey(key)}: ${value}`).join('\n')
    return `${base === '' ? '' : `${base}\n`}allowBuilds:\n${section}\n`
  }
  const indent = policy.mappingIndent ?? 2
  let insertAt = policy.insertAt
  if (policy.inline === '{}') {
    lines[policy.headerIndex] = `${policy.headerLine}${policy.headerTrailing}`
  }
  for (const [key, value] of values) {
    const existing = policy.entries.find((entry) => entry.key === key)
    if (existing !== undefined) {
      lines[existing.line] = `${' '.repeat(existing.indent)}${existing.keyText}: ${value}${existing.trailing}`
      continue
    }
    const quotedKey = quoteKey(key)
    lines.splice(insertAt, 0, `${' '.repeat(indent)}${quotedKey}: ${value}`)
    insertAt += 1
  }
  return lines.join('\n')
}

/** Write the workspace file the way core does: atomically and owner-only. */
async function writePolicy(dir, text) {
  await writeTextAtomic(path.join(dir, 'pnpm-workspace.yaml'), text, 0o600)
}

/**
 * Record the build scripts a failed run reported as blocked, then list every
 * `allowBuilds` key awaiting a decision.
 *
 * pnpm writes those policy entries itself only when it can prompt, and the
 * plugin always runs it non-interactively, so the run's own report is the
 * record that survives.
 * @param {string} dir Current profile directory.
 * @param {string} output Captured output of the failed run.
 * @returns {Promise<string[]>} Exact `allowBuilds` keys awaiting a build
 *   decision; wildcard rules are excluded.
 */
export async function recordPendingBuilds(dir, output) {
  const file = path.join(dir, 'pnpm-workspace.yaml')
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const policy = scanPolicy(text)
  const known = new Set(policy.keys)
  const added = blockedBuildNames(output).filter((name) => !known.has(name))
  if (added.length === 0) return policy.pending
  const values = new Map(added.map((name) => [name, UNDECIDED_BUILD]))
  await writePolicy(dir, withBuildValues(text, values))
  return [...policy.pending, ...added]
}

/**
 * Persist approval without running scripts; the caller holds the profile
 * manifest lock.
 * @param {string} dir Current profile directory.
 * @param {readonly string[]} names Explicit package names from the pending
 *   build list.
 * @throws An error with `code === 'stale-approval'` if a name is no longer
 *   pending; no approvals are written in that case.
 */
export async function approveBuilds(dir, names) {
  const file = path.join(dir, 'pnpm-workspace.yaml')
  let text = ''
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const policy = scanPolicy(text)
  const stale = names.filter((name) => !policy.pending.includes(name))
  if (stale.length > 0) {
    const error = new Error(`stale-approval: ${stale.join(', ')} is not awaiting a build decision`)
    error.code = 'stale-approval'
    error.names = stale
    throw error
  }
  if (names.length === 0) return
  await writePolicy(dir, withBuildValues(text, new Map(names.map((name) => [name, 'true']))))
}
