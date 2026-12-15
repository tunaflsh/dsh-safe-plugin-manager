import { AsyncLocalStorage } from 'node:async_hooks'
/**
 * dsh-safe-plugin-manager — host half.
 *
 * Patches `plugin_manager install_bundle` to stage without recomposing inside
 * the tool call, then recomposes outside it and verifies the entries. The
 * panel is read-only status.
 *
 * @module dsh-safe-plugin-manager
 */

import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

import {
  dropRemoved,
  fail,
  forget,
  install,
  profileFromDir,
  readRestorableProfileFiles,
  recordFailure,
  clearFailures,
  restoreRestorableProfileFiles,
  selectUnlocked,
  status,
  verify,
} from './lib/installer.js'
import { acquireLock } from './lib/paths.js'
import { isBuildBlocked } from './lib/build-approval.js'
import { checkGithubConnection, githubRepositoryOf } from './lib/git-check.js'

export const name = 'dsh-safe-plugin-manager'

/** Per-service, per-method patch layers for out-of-order cleanup. */
const PATCH_STACKS = Symbol.for('dsh-safe-plugin-manager.patch-layers')

/** Active patched installs, keyed by request id; shared by every patch layer on one service. */
const INSTALL_CONTROLS = Symbol.for('dsh-safe-plugin-manager.install-controls')

const ROUTE_STATUS = '/safe-install/status'
const ROUTE_EVENTS = '/safe-install/events'

/** @param {Record<string, any> | undefined} raw */
function normalizeConfig(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  return {
    allowedRoots: Array.isArray(config.allowedRoots) ? config.allowedRoots.filter((root) => typeof root === 'string') : [],
    runScripts: config.runScripts === true,
    installTimeoutMs: Number.isInteger(config.installTimeoutMs) ? config.installTimeoutMs : 240_000,
    activationTimeoutMs: Number.isInteger(config.activationTimeoutMs) ? config.activationTimeoutMs : 120_000,
    /* Core's default and floor for the pre-install GitHub connection check. */
    githubConnectionTimeoutMs: Number.isInteger(config.githubConnectionTimeoutMs) && config.githubConnectionTimeoutMs >= 1_000
      ? config.githubConnectionTimeoutMs
      : 5_000,
  }
}

function sendJson(response, statusCode, value) {
  const body = JSON.stringify(value)
  response.statusCode = statusCode
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(body)
}

function isLoopback(request) {
  const address = request.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Resolve a title for a session the host still has in memory. */
function sessionTitleOf(ctx, id) {
  if (typeof id !== 'string' || id === '') return undefined
  try {
    const session = ctx.get?.('sessions')?.get?.(id)
    return session === undefined ? undefined : ctx.get?.('sessionTitle')?.get?.(session)?.title
  } catch {
    return undefined
  }
}

/** The panel only needs the summary, not backups or journal. */
function cardStatus(snapshot, ctx) {
  return {
    entries: (snapshot.entries ?? []).map((entry) => ({
      id: entry.id,
      state: entry.state,
      name: entry.package?.name,
      version: entry.package?.version,
      mode: entry.mode,
      target: entry.target?.spec,
      reason: entry.reason ?? '',
      actor: entry.actor ?? null,
      sessionTitle: sessionTitleOf(ctx, entry.actor?.session),
      verification: entry.verification ?? null,
    })),
  }
}

/** Count unsettled plugin tasks; a missing core service counts as unsettled. */
async function pendingLoaderTasks(ctx) {
  try {
    const loader = ctx.loader ?? ctx.get?.('loader')
    let count = typeof loader?.getTasks === 'function' ? loader.getTasks().length : 0
    /* A pending fs provider leaves the whole profile half-composed. */
    if (ctx.get?.('fs') === undefined) count = Math.max(count, 1)
    if (count === 0) return 0
    /* Give a slow composition a moment; a pending service waits forever. */
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    const after = typeof loader?.getTasks === 'function' ? loader.getTasks().length : 0
    return Math.max(after, ctx.get?.('fs') === undefined ? 1 : 0)
  } catch {
    return 0
  }
}

/**
 * Directories whose loaded modules HMR compares: the profile and the targets
 * of its linked packages. Mirrors HMR's own `profileRoots`.
 * @param {string} dir Real profile directory.
 * @returns {string[]} Real directory spellings with a trailing separator.
 */
function profileRoots(dir) {
  const targets = [dir]
  const modules = path.join(dir, 'node_modules')
  let names = []
  try {
    names = readdirSync(modules)
  } catch {
    /* a profile without node_modules has only its own root */
  }
  for (const name of names) {
    let candidates
    if (name.startsWith('@')) {
      try {
        candidates = readdirSync(path.join(modules, name)).map((child) => path.join(modules, name, child))
      } catch {
        candidates = []
      }
    } else {
      candidates = [path.join(modules, name)]
    }
    for (const candidate of candidates) {
      try {
        if (lstatSync(candidate).isSymbolicLink() && existsSync(candidate)) targets.push(candidate)
      } catch {
        /* an unreadable entry is not a root */
      }
    }
  }
  const roots = []
  for (const target of targets) {
    try {
      roots.push(realpathSync(target) + path.sep)
    } catch {
      /* a missing root adds nothing */
    }
    roots.push(target + path.sep)
  }
  return [...new Set(roots)]
}

/**
 * Resolve one Loader entry's module the way the Loader would. The Loader's
 * internal resolver applies the ESM conditions; require resolution is the
 * fallback when that internal is unavailable.
 */
function resolveModuleUrl(specifier, parent, loader) {
  const internal = loader?.internal
  if (internal?.version === 'v2' && typeof internal.resolveSync === 'function') {
    try {
      const resolved = internal.resolveSync(parent, { specifier, attributes: {} })
      if (typeof resolved?.url === 'string') return resolved.url
    } catch {
      /* fall back to require resolution */
    }
  }
  try {
    return pathToFileURL(createRequire(parent).resolve(specifier)).href
  } catch {
    return undefined
  }
}

/** The bare package name of a row module specifier or subpath. */
function packageNameOf(specifier) {
  return specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
}

/** A URL's real file path, or the path it spells when it cannot be resolved. */
function fileOfUrl(url) {
  try {
    return url.startsWith('file:') ? realpathSync(fileURLToPath(url)) : realpathSync(url)
  } catch {
    try {
      return url.startsWith('file:') ? fileURLToPath(url) : url
    } catch {
      return undefined
    }
  }
}

/**
 * Entry ids whose loaded modules match the files on disk.
 *
 * With live Loader and bundle records, a bundle's active row entries decide:
 * only the module each row actually loads is compared, so an unrelated stale
 * module under the same package cannot keep a reloaded bundle pending. Without
 * those records, the installed package files and the patch's provider rows are
 * used instead.
 * @param {object} hmr HMR service (`profileModules`, `files.compare`).
 * @param {string} profileDir Profile directory.
 * @param {object[]} entries Safe-install records.
 * @param {{bundles?: object[], loaderEntries?: object[], loader?: object, resolve?: (specifier: string, parent: string) => string | undefined}} [live]
 * @returns {string[]} Confirmed entry ids.
 */
export function confirmedLiveEntryIds(hmr, profileDir, entries, live = {}) {
  if (typeof hmr?.profileModules !== 'function' || typeof hmr.files?.compare !== 'function') return []
  let root = profileDir
  try {
    root = realpathSync(profileDir)
  } catch {
    /* a legacy path may not resolve; fall back to the supplied root */
  }
  const loaded = hmr
    .profileModules(profileRoots(root))
    .map((url) => ({ url, file: fileOfUrl(url) }))
    .filter((item) => item.file !== undefined)
  const loadedByFile = new Map(loaded.map((item) => [item.file, item.url]))
  const dirOf = (name) => {
    const dir = path.join(root, 'node_modules', name)
    try {
      return realpathSync(dir)
    } catch {
      return dir
    }
  }
  const urlsUnder = (name) => {
    const dir = dirOf(name)
    return loaded
      .filter(({ file }) => file === dir || file.startsWith(`${dir}${path.sep}`))
      .map(({ url }) => url)
  }
  const isFresh = (urls) => urls.length > 0 && hmr.files.compare(urls).stale.size === 0
  const manifestOf = (name) => {
    try {
      return JSON.parse(readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8'))
    } catch {
      return undefined
    }
  }
  const dependencyNames = (name) => {
    const manifest = manifestOf(name)
    return [...new Set([
      ...Object.keys(manifest?.dependencies ?? {}),
      ...Object.keys(manifest?.optionalDependencies ?? {}),
    ])]
  }
  const declaredDependencies = (name) => {
    const manifest = manifestOf(name)
    return [...new Set([
      ...dependencyNames(name),
      ...Object.keys(manifest?.peerDependencies ?? {}),
    ])]
  }
  const providerNames = (name) => {
    try {
      const base = path.join(root, 'node_modules', name)
      const manifest = manifestOf(name)
      const patches = manifest?.dsh?.bundle?.patch
      const files = Array.isArray(patches) ? patches : typeof patches === 'string' ? [patches] : []
      const names = []
      for (const file of files) {
        try {
          const text = readFileSync(path.resolve(base, file), 'utf8')
          for (const match of text.matchAll(/^\s*name:\s*["']?([^"'\n]+)["']?/gm)) {
            const provider = match[1].trim()
            if (provider !== '') names.push(provider)
          }
        } catch {
          /* a missing patch contributes no provider names */
        }
      }
      return [...new Set(names)]
    } catch {
      return []
    }
  }
  const loaderEntries = Array.isArray(live.loaderEntries) ? live.loaderEntries : []
  const loaderById = new Map()
  for (const entry of loaderEntries) {
    try {
      if (typeof entry?.id === 'string') loaderById.set(entry.id, entry)
    } catch {
      /* an unreadable entry contributes no module */
    }
  }
  const resolve = typeof live.resolve === 'function'
    ? live.resolve
    : (specifier, parent) => resolveModuleUrl(specifier, parent, live.loader)
  /** The host-loaded module URLs of a bundle's active rows, when they can be read. */
  const rowUrlsOf = (name) => {
    const bundle = Array.isArray(live.bundles) ? live.bundles.find((item) => item?.name === name) : undefined
    if (bundle === undefined || !Array.isArray(bundle.rows) || loaderById.size === 0) return undefined
    const urls = []
    for (const row of bundle.rows) {
      const entry = typeof row?.entryId === 'string' ? loaderById.get(row.entryId) : undefined
      if (entry === undefined) continue
      let specifier
      let parent
      try {
        specifier = entry.options?.name
        parent = entry.parent?.tree?.ctx?.baseUrl
      } catch {
        continue
      }
      if (typeof specifier !== 'string' || specifier === '' || specifier.startsWith('cordis:') || typeof parent !== 'string') continue
      let url
      try {
        url = resolve(specifier, parent)
      } catch {
        url = undefined
      }
      if (typeof url !== 'string') continue
      const file = fileOfUrl(url)
      /* Resolution may spell a linked package through its symlink while HMR
       * loaded it through the target's real path. Compare the real files. */
      if (file !== undefined && loadedByFile.has(file)) urls.push(loadedByFile.get(file))
    }
    return urls.length > 0 ? [...new Set(urls)] : undefined
  }
  const ids = []
  for (const entry of entries) {
    if (entry.state !== 'restart-required' || typeof entry.package?.name !== 'string') continue
    const name = entry.package.name
    /* A bundle's own rows are the code it installs. When those rows resolve to
     * host-loaded modules, compare those modules and nothing else. */
    const rowUrls = rowUrlsOf(name)
    if (rowUrls !== undefined) {
      if (isFresh(rowUrls)) ids.push(entry.id)
      continue
    }
    const manifest = manifestOf(name)
    const own = urlsUnder(name)
    const ownFresh = isFresh(own)
    const declared = declaredDependencies(name)
    const names = providerNames(name)
    const providers = [...new Set(names.map(packageNameOf).filter((provider) => declared.includes(provider)))]
    /* Code-bearing means the patch names the bundle itself, or the bundle has
     * an entry but its patch names no providers (a parse failure is treated
     * conservatively as code-bearing). A row may name a subpath of the bundle. */
    const codeBearing = names.some((provider) => provider === name || provider.startsWith(`${name}/`))
      || (names.length === 0 && (manifest?.exports !== undefined || own.length > 0))
    const providersFresh = providers.length > 0 && providers.every((provider) => isFresh(urlsUnder(provider)))
    if (codeBearing) {
      if (ownFresh && (providers.length === 0 || providersFresh)) ids.push(entry.id)
      continue
    }
    /* A patch-only bundle has no module of its own; require its provider rows,
     * or its declared dependency packages when no provider row parsed. Peer
     * dependencies are host-provided and are not required in that fallback. */
    const fallback = dependencyNames(name)
    if (providers.length > 0) {
      if (providersFresh) ids.push(entry.id)
    } else if (fallback.length > 0 && fallback.every((provider) => isFresh(urlsUnder(provider)))) {
      ids.push(entry.id)
    }
  }
  return ids
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const pc = ctx.profileContext
  if (!pc?.dir) return

  const profile = profileFromDir(pc.dir, { name: pc.name, patchPath: pc.patchPath })
  profile.packageManager = pc.packageManager
  /* The running app's @deepseek-ai/dsh anchor: the most precise base for
   * resolving the host's compatibility module. */
  profile.installAnchor = pc.installAnchor
  /* Server-sent change notifications: a tool call and a panel action both bump
   * this, so every open page refreshes its queue without polling. */
  const subscribers = new Set()
  const broadcast = () => {
    for (const response of subscribers) {
      try {
        response.write(`data: {"t":${Date.now()}}\n\n`)
      } catch {
        subscribers.delete(response)
      }
    }
  }
  /* Entries installed before this value belong to this start; later ones wait. */
  const processStartedAt = Date.now() - Math.round(process.uptime() * 1000)
  let activationStatus = null

  /** Promote restart-required entries whose loaded modules HMR reports fresh. */
  async function refreshLive() {
    try {
      const manager = ctx.get?.('pluginManager')
      const hmr = ctx.get?.('hmr')
      if (
        typeof manager?.listBundles !== 'function' ||
        typeof hmr?.profileModules !== 'function' ||
        typeof hmr.files?.compare !== 'function'
      ) return false
      const snapshot = await status(profile)
      const bundles = await manager.listBundles()
      if (!Array.isArray(bundles)) return false
      let loaderEntries = []
      try {
        loaderEntries = typeof ctx.loader?.entries === 'function' ? [...ctx.loader.entries()] : []
      } catch {
        /* a Loader with unreadable entries falls back to package files */
      }
      const confirmed = confirmedLiveEntryIds(
        hmr,
        profile.dir,
        snapshot.entries,
        { bundles, loaderEntries, loader: ctx.loader },
      )
      const failed = snapshot.entries
        .filter((entry) => entry.state === 'failed' || entry.state === 'stale')
        .map((entry) => entry.id)
      const targets = [...new Set([...confirmed, ...failed])]
      if (targets.length === 0) return false
      const { results } = await verify(profile, {
        bundles,
        startedBundles: [],
        requireStarted: false,
        /* A `since` just after now admits every existing entry under the
         * `appliedAt < since` rule, including ones installed after this start. */
        since: Date.now() + 1,
        only: targets,
        actor: { source: 'live' },
        commit: true,
        /* A status read must not block behind an activation holding the profile lock. */
        lockWaitMs: 0,
      })
      if (results.some((result) => result.state === 'verified')) broadcast()
      return true
    } catch (error) {
      ctx.logger?.warn?.(`dsh-safe-plugin-manager: live verification failed: ${String(error?.message ?? error)}`)
      return false
    }
  }

  /* Model-facing note: this install path is automatic and differs from core. */
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => promptCtx.systemPrompt.section({
      name: 'dsh-safe-plugin-manager:install-notes',
      order: 550,
      text: [
        'plugin_manager install_bundle uses the safe install path.',
        'Activation is automatic and continues in the background.',
        'Installing a bundle that is already installed updates it.',
        'link:, portal: and workspace: targets point at mutable host code; HMR can load changed provider modules during recomposition and break DSH, so prefer a tarball for a bundle that replaces one of the sandbox, filesystem, shell, or LLM provider rows.',
        'If pendingBuilds is reported, ask the user, then retry with those exact approvedBuilds keys.',
        'If a row stays Pending, restart DSH.',
      ].join(' '),
    }), 'dsh-safe-plugin-manager: install notes')
  })

  /* Verify installed entries once the composition has settled. */
  ctx.inject(['pluginManager'], (managerCtx) => {
    managerCtx.effect(() => {
      const timer = setTimeout(async () => {
        try {
          const bundles = await managerCtx.pluginManager.listBundles().catch(() => undefined)
          await dropRemoved(profile, bundles).catch(() => {})
          const pending = await pendingLoaderTasks(ctx)
          await verify(profile, {
            bundles,
            startedBundles: pc.startedBundles,
            runtimeProblems:
              pending > 0
                ? [{ code: 'pending-services', message: `host still has ${pending} pending plugin task(s)` }]
                : [],
            actor: { source: 'startup' },
            since: processStartedAt,
          })
          broadcast()
        } catch (error) {
          managerCtx.logger?.warn?.(`dsh-safe-plugin-manager: verification failed: ${String(error?.message ?? error)}`)
        }
      }, 2_000)
      return () => clearTimeout(timer)
    }, 'dsh-safe-plugin-manager: startup verification')
  })

  /* The panel's read feed. The panel has no actions. */
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const routes = [
        {
          kind: 'exact',
          method: 'GET',
          path: ROUTE_STATUS,
          handler: async (request, response) => {
            if (request.method !== 'GET') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
            if (!isLoopback(request)) return sendJson(response, 403, { ok: false, error: 'loopback only' })
            try {
              await refreshLive()
              const snapshot = await status(profile)
              const payload = cardStatus(snapshot, ctx)
              if (activationStatus !== null) {
                payload.entries.push({
                  id: 'activation-timeout',
                  state: 'failed',
                  name: 'activation',
                  version: null,
                  mode: null,
                  target: null,
                  reason: activationStatus.message,
                  actor: null,
                  sessionTitle: null,
                  verification: {
                    state: 'failed',
                    problems: [{ code: 'activation-timeout', message: activationStatus.message }],
                  },
                })
              }
              sendJson(response, 200, { ok: true, ...payload })
            } catch (error) {
              sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        },
        {
          kind: 'exact',
          method: 'GET',
          path: ROUTE_EVENTS,
          handler: async (request, response) => {
            if (!isLoopback(request)) return sendJson(response, 403, { ok: false, error: 'loopback only' })
            response.writeHead(200, {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
            })
            response.write('retry: 3000\n\n')
            /* An initial event makes a reconnecting page refresh once. */
            response.write(`data: {"t":${Date.now()}}\n\n`)
            subscribers.add(response)
            const keepAlive = setInterval(() => {
              try {
                response.write(': ping\n\n')
              } catch {
                /* the client is gone */
              }
            }, 25_000)
            request.on('close', () => {
              clearInterval(keepAlive)
              subscribers.delete(response)
            })
          },
        },
      ]
      const disposers = routes.map((route) => webCtx.webServer.register(route))
      return () => {
        for (const dispose of disposers) {
          try {
            dispose?.()
          } catch {
            /* unloading must not throw */
          }
        }
      }
    }, 'dsh-safe-plugin-manager: web routes')
  })


  /* Route plugin_manager installs through the safe stage path: write the
   * profile without reconciling inside the tool call, then recompose outside
   * it. Mutating manager calls wait for that activation, so none can race the
   * provider swap. */
  ctx.inject(['pluginManager'], (managerCtx) => {
    managerCtx.effect(() => {
      const manager = managerCtx.pluginManager
      let tail = Promise.resolve()
      let activation = Promise.resolve()
      let disposed = false
      /** Serialize every mutation from call entry through activation scheduling. */
      const mutationScope = new AsyncLocalStorage()
      /** True inside a core updateBundle call, whose remove step must not reload the client. */
      const updateScope = new AsyncLocalStorage()
      const serialize = (task) => {
        if (mutationScope.getStore() === true) return task()
        const run = tail.then(() => mutationScope.run(true, task), () => mutationScope.run(true, task))
        tail = run.catch(() => {})
        return run
      }
      const waitForActivation = () => activation.catch(() => {})

      const activate = (id) => {
        let release
        let settled = false
        activation = new Promise((resolve) => { release = resolve })
        pendingRelease = release
        const finish = () => {
          if (settled) return
          settled = true
          if (activationTimer !== null) clearTimeout(activationTimer)
          activationTimer = null
          if (pendingTimeout !== null) clearTimeout(pendingTimeout)
          pendingTimeout = null
          pendingRelease = null
          if (activationStatus?.id === id) activationStatus = null
          release()
          broadcast()
        }
        const timeoutTimer = setTimeout(async () => {
          pendingTimeout = null
          if (disposed) return
          managerCtx.logger?.warn?.('dsh-safe-plugin-manager: activation timed out')
          activationStatus = {
            state: 'timeout',
            id,
            message: 'activation timed out; restart DSH to recover',
            at: new Date().toISOString(),
          }
          ctx.emit?.('plugin-manager/changed', { reason: 'install' })
          broadcast()
          try {
            /* Zero wait: a hung activation still holds the profile lock. */
            await fail(profile, id, new Error(activationStatus.message), { lockWaitMs: 0 })
          } catch {
            /* the in-memory status still makes the timeout visible */
          }
        }, config.activationTimeoutMs)
        pendingTimeout = timeoutTimer
        activationTimer = setTimeout(async () => {
          if (disposed) {
            clearTimeout(timeoutTimer)
            finish()
            return
          }
          try {
            /* Core takes the profile lock before entering HMR; match that order. */
            const lock = await acquireLock(profile.manifestPath, { waitMs: 120_000 })
            try {
              const hmr = ctx.get?.('hmr')
              if (hmr !== undefined) {
                await hmr.runExclusive(async () => {
                  await selectUnlocked(profile, { id })
                  broadcast()
                  await hmr.reconcileProfile()
                })
              } else {
                await selectUnlocked(profile, { id })
                broadcast()
              }
            } finally {
              await lock()
            }
            ctx.emit?.('plugin-manager/changed', { reason: 'install' })
            await refreshLive()
          } catch (error) {
            managerCtx.logger?.warn?.(`dsh-safe-plugin-manager: activation failed: ${String(error?.message ?? error)}`)
            try {
              await fail(profile, id, error)
            } catch {
              /* recording the failure must not break the service */
            }
          } finally {
            clearTimeout(timeoutTimer)
            finish()
          }
        }, 50)
        return activation
      }

      const raw = manager[Symbol.for('cordis.original')] ?? manager
      const names = [
        'installBundle',
        'removeBundle',
        'setBundleEnabled',
        'setPluginEnabled',
        'setVersionExemption',
        'updateBundle',
        'waitForInstall',
        'cancelInstall',
      ].filter((name) => typeof raw[name] === 'function')
      const previous = Object.fromEntries(names.map((name) => [name, raw[name]]))
      let stacks = raw[PATCH_STACKS]
      if (stacks === undefined) {
        stacks = new Map()
        Object.defineProperty(raw, PATCH_STACKS, { value: stacks, configurable: true })
      }
      let controls = raw[INSTALL_CONTROLS]
      if (controls === undefined) {
        controls = new Map()
        Object.defineProperty(raw, INSTALL_CONTROLS, { value: controls, configurable: true })
      }
      const wrappers = {}
      let activationTimer = null
      let pendingTimeout = null
      let pendingRelease = null

      /* Mirror core's event surface for listeners: an install-state phase and a
       * log chunk per pnpm run, both naming the caller's request id. */
      const emitEvent = (event, payload) => {
        try {
          (managerCtx.emit ?? ctx.emit)?.(event, payload)
        } catch {
          /* a subscriber must not break the install */
        }
      }
      const announce = (requestId, phase, attempt) => {
        if (requestId === undefined) return
        emitEvent('plugin-manager/install-state', {
          requestId,
          phase,
          ...(attempt === undefined ? {} : { attempt }),
        })
      }
      const emitLog = (requestId, chunk) => {
        emitEvent('plugin-manager/install-log', requestId === undefined ? chunk : { requestId, ...chunk })
      }
      const abortPromise = (signal) => new Promise((resolve) => {
        if (signal.aborted) {
          resolve()
          return
        }
        signal.addEventListener('abort', resolve, { once: true })
      })
      const cancelledResult = (spec, options, packageResult) => ({
        stage: 'install',
        target: spec,
        enabled: options.enabled !== false,
        changed: false,
        application: 'cancelled',
        warnings: [],
        ...(packageResult === undefined ? {} : { packageResult }),
      })
      const failedResult = ({ target, enabled, changed = false, packageResult, extra = {} }) => {
        emitEvent('plugin-manager/changed', { reason: 'install' })
        return {
          stage: 'install',
          target,
          enabled,
          changed,
          application: 'failed',
          warnings: [],
          ...(packageResult === undefined ? {} : { packageResult }),
          ...extra,
        }
      }
      /* Core announces the registry each attempt asks. The safe path asks
       * exactly one: the caller's registry, or pnpm's own when none is named.
       * A named registry is normalized as core does; without one the host's
       * configured first registry is unknown here, so the attempt is omitted
       * rather than claimed as pnpm's own. */
      const attemptOf = (registry) => {
        if (registry === null) return { registry: null, index: 1, total: 1 }
        if (typeof registry !== 'string' || registry === '') return undefined
        let url
        try {
          url = new URL(registry)
        } catch {
          return undefined
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
        if (!url.pathname.endsWith('/')) url.pathname += '/'
        return { registry: url.href, index: 1, total: 1 }
      }

      wrappers.installBundle = (spec, options = {}) => {
        const requestId = options.requestId === undefined ? undefined : String(options.requestId)
        const control = requestId === undefined
          ? undefined
          : {
              abort: new AbortController(),
              phase: 'installing',
              requestId,
              result: null,
              cancelling: false,
              deferCleanup: false,
            }
        /* A stop restores what staging may already have written, then resolves
         * the call as core does: a cancelled ChangeResult, not a throw. */
        const finishCancelled = (packageResult) => {
          emitEvent('plugin-manager/changed', { reason: 'install' })
          return cancelledResult(spec, options, packageResult)
        }
        const body = () => serialize(async () => {
          if (disposed) throw new Error('the safe plugin manager is disposed')
          if (control === undefined) {
            await waitForActivation()
          } else {
            /* A stop before pnpm settles the call instead of waiting for an earlier activation. */
            await Promise.race([waitForActivation(), abortPromise(control.abort.signal)])
            if (control.abort.signal.aborted) return finishCancelled()
          }
          const approvedBuilds = options.approvedBuilds
          if (approvedBuilds !== undefined && (!Array.isArray(approvedBuilds) || approvedBuilds.some((name) => typeof name !== 'string' || name === ''))) {
            throw new Error('approvedBuilds must be an array of package names')
          }
          if (control?.abort.signal.aborted) return finishCancelled()
          /* Core checks a GitHub repository before pnpm starts and stops only
           * on a network failure or the deadline; the check is then the
           * installation's only install-log run, as it is in core. A stop
           * during the check is a cancellation, not a failure. */
          const github = githubRepositoryOf(spec)
          if (github !== undefined) {
            const failure = await checkGithubConnection(github.repository, {
              cwd: profile.dir,
              env: profile.packageManager?.env,
              host: github.host,
              timeoutMs: config.githubConnectionTimeoutMs,
              signal: control?.abort.signal,
            })
            if (control?.abort.signal.aborted) return finishCancelled()
            if (failure !== undefined && (failure.kind === 'network' || failure.kind === 'timeout')) {
              if (requestId !== undefined) {
                emitLog(requestId, {
                  jobId: randomUUID(),
                  argv: failure.argv,
                  cwd: profile.dir,
                  stream: 'stderr',
                  text: failure.output,
                  exitCode: failure.timedOut === true ? null : failure.exitCode,
                })
              }
              return failedResult({
                target: spec,
                enabled: options.enabled !== false,
                packageResult: {
                  exitCode: failure.exitCode,
                  output: failure.output,
                  truncated: failure.truncated,
                  logPath: '',
                  kind: failure.kind,
                  ...(failure.timedOut === true ? { timedOut: true } : {}),
                },
                extra: {
                  error: { code: 'operation-error', diagnostic: failure.output },
                  /* Core names the host a git spec is fetched from; no registry stands in for it. */
                  failedAt: 'spec-host',
                },
              })
            }
          }
          const restorable = control === undefined
            ? undefined
            : await readRestorableProfileFiles(profile).catch(() => undefined)
          if (control?.abort.signal.aborted) {
            if (restorable !== undefined) await restoreRestorableProfileFiles(profile, restorable).catch(() => {})
            return finishCancelled()
          }
          const enabled = options.enabled !== false
          let result
          try {
            result = await install(profile, { target: spec, reason: 'plugin_manager install' }, {
              allowedRoots: config.allowedRoots,
              runScripts: config.runScripts,
              approvedBuilds,
              registry: options.registry,
              saveExact: options.saveExact === true,
              expected: options.expected,
              select: false,
              timeoutMs: config.installTimeoutMs,
              signal: control?.abort.signal,
              onOutput: (chunk) => emitLog(requestId, chunk),
            })
          } catch (error) {
            if (control?.abort.signal.aborted === true) {
              /* Stage restores its own snapshot; this also covers a stop that
               * landed once staging had already committed its writes. */
              if (restorable !== undefined) await restoreRestorableProfileFiles(profile, restorable).catch(() => {})
              return finishCancelled(error?.packageResult)
            }
            const failed = (extra) => failedResult({
              target: spec,
              enabled: options.enabled !== false,
              changed: error.buildPolicyChanged === true,
              extra,
            })
            if (error?.code === 'stale-approval') {
              return failed({ error: { code: 'stale-approval', diagnostic: String(error?.message ?? error) } })
            }
            /* The host's engines.dsh/DSH-peer refusal, raised by the stage
             * preflight or by the installed-manifest check. */
            if (error?.code === 'unexpected-package') {
              return failed({ error: { code: 'unexpected-package', diagnostic: String(error?.message ?? error) } })
            }
            if (error?.code === 'incompatible-version') {
              return failed({
                error: {
                  code: 'incompatible-version',
                  diagnostic: String(error?.message ?? error),
                  incompatible: Array.isArray(error.incompatible) ? error.incompatible : [],
                },
              })
            }
            /* The host's `dsh.bundle.platforms` refusal. Core carries the
             * declared platforms on the error; mirror that shape. */
            if (error?.code === 'unsupported-platform') {
              return failed({
                error: {
                  code: 'unsupported-platform',
                  diagnostic: String(error?.message ?? error),
                  ...(Array.isArray(error.platforms) ? { platforms: error.platforms } : {}),
                },
              })
            }
            if (Array.isArray(error?.pendingBuilds)) {
              const output = typeof error.output === 'string' ? error.output : ''
              try {
                await recordFailure(
                  profile,
                  { target: spec, reason: 'build approval required' },
                  `build scripts blocked: ${error.pendingBuilds.join(', ')}`,
                  { allowedRoots: config.allowedRoots },
                )
                emitEvent('plugin-manager/changed', { reason: 'install' })
                broadcast()
              } catch {
                /* a failed record is useful, not required */
              }
              return failed({
                error: { code: 'operation-error', diagnostic: String(error?.message ?? error) },
                packageResult: {
                  exitCode: Number.isInteger(error.exitCode) ? error.exitCode : 1,
                  output,
                  truncated: false,
                  logPath: '',
                  ...(isBuildBlocked(output) ? { kind: 'build-blocked' } : {}),
                },
                pendingBuilds: error.pendingBuilds,
                ...(approvedBuilds === undefined ? {} : { approvedBuilds }),
                ...(error.buildPolicyError === undefined
                  ? {}
                  : { warnings: [`build approvals were not readable: ${error.buildPolicyError}`] }),
              })
            }
            if (error?.buildPolicyChanged === true) {
              return failed({
                error: { code: 'operation-error', diagnostic: String(error?.message ?? error) },
                ...(approvedBuilds === undefined ? {} : { approvedBuilds }),
              })
            }
            /* Core folds every operation failure into the change result it
             * reports. A request id sees the same failed result through its
             * install call and through `waitForInstall`; without one the call
             * keeps throwing, as the tool path always has. */
            if (control === undefined) throw error
            return failed({
              error: { code: 'operation-error', diagnostic: String(error?.message ?? error) },
              ...(error?.packageResult === undefined ? {} : { packageResult: error.packageResult }),
            })
          }
          if (control?.abort.signal.aborted) {
            if (restorable !== undefined) await restoreRestorableProfileFiles(profile, restorable).catch(() => {})
            try {
              await forget(profile, result.id)
            } catch {
              /* the entry may already be gone */
            }
            return finishCancelled()
          }
          try {
            await clearFailures(profile, result.package?.name, spec)
          } catch {
            /* a stale failed row is cosmetic */
          }
          /* pnpm has exited and the files are written: core refuses a stop from this point on. */
          if (control !== undefined) control.phase = 'applying'
          announce(requestId, 'applying')
          if (enabled) {
            const settled = activate(result.id)
            if (control !== undefined) {
              control.deferCleanup = true
              /* Keep the request visible while the activation runs, then drop
               * it; the timer bounds an activation that never settles. */
              const timer = setTimeout(() => {
                if (controls.get(requestId) === control) controls.delete(requestId)
              }, config.activationTimeoutMs + 5_000)
              timer.unref?.()
              settled.finally(() => {
                clearTimeout(timer)
                if (controls.get(requestId) === control) controls.delete(requestId)
              }).catch(() => {})
            }
          } else {
            await forget(profile, result.id)
          }
          emitEvent('plugin-manager/changed', { reason: 'install' })
          return {
            stage: 'install',
            target: result.package?.name ?? spec,
            enabled,
            changed: true,
            application: 'applied',
            ...(enabled
              ? {
                  pending: true,
                  nextStep: 'Activation continues in the background; check Pending installs. Do not reinstall.',
                }
              : {}),
            bundle: result.package?.name,
            version: result.package?.version,
            warnings: Array.isArray(result.warnings) ? result.warnings : [],
            packageResult: { exitCode: 0, output: '', truncated: false, logPath: '' },
            ...(approvedBuilds === undefined ? {} : { approvedBuilds }),
          }
        })

        if (control === undefined) return body()
        /* Take the queue position before entering it, so a stop while earlier
         * mutations run starts no stage and settles promptly. */
        const task = (async () => {
          /* A nested install from updateBundle is already on the queue; waiting
           * on `tail` there would wait for the update that is awaiting it. */
          if (mutationScope.getStore() !== true) {
            await Promise.race([tail.catch(() => undefined), abortPromise(control.abort.signal)])
            if (control.abort.signal.aborted) return finishCancelled()
          }
          return body()
        })()
        controls.set(requestId, control)
        /* An active request outlives a failed call the way core's does: the
         * failed ChangeResult is what its install call and `waitForInstall`
         * both observe, and the request is dropped once that result is
         * settled. Cancellation is already folded into the cancelled result
         * by the body, so the failure mapping below is never a stop. */
        const outcome = task.then(
          (value) => value,
          (error) => (control.abort.signal.aborted ? finishCancelled() : failedResult({
            target: spec,
            enabled: options.enabled !== false,
            extra: {
              error: { code: 'operation-error', diagnostic: String(error?.message ?? error) },
              ...(error?.packageResult === undefined ? {} : { packageResult: error.packageResult }),
            },
          })),
        )
        control.result = outcome
        announce(requestId, 'installing', attemptOf(options.registry))
        return outcome.finally(() => {
          if (control.deferCleanup !== true && controls.get(requestId) === control) controls.delete(requestId)
        })
      }
      wrappers.waitForInstall = (requestId) => {
        const control = controls.get(String(requestId))
        if (control !== undefined) return control.result
        return previous.waitForInstall.apply(raw, [requestId])
      }
      wrappers.cancelInstall = async (requestId) => {
        const control = controls.get(String(requestId))
        if (control === undefined) return previous.cancelInstall.apply(raw, [requestId])
        if (control.phase === 'applying') return { status: 'too-late' }
        if (control.cancelling !== true) {
          control.cancelling = true
          announce(control.requestId, 'cancelling')
        }
        control.abort.abort()
        await control.result.then(() => undefined, () => undefined)
        return { status: 'cancelled' }
      }
      wrappers.removeBundle = (...args) => serialize(async () => {
        if (disposed) throw new Error('the safe plugin manager is disposed')
        await waitForActivation()
        /* Core updateBundle removes the old version before installing the new
         * one. That removal reloads the client that issued the update RPC, so
         * the install never starts. Leave the old version in place; the new
         * install replaces it and activation reloads once. */
        if (updateScope.getStore() === true) {
          return { stage: 'remove', target: String(args[0] ?? ''), application: 'applied', changed: false, warnings: [] }
        }
        const result = await previous.removeBundle.apply(raw, args)
        try {
          const bundles = await raw.listBundles()
          await dropRemoved(profile, bundles)
          broadcast()
        } catch (error) {
          managerCtx.logger?.warn?.(`dsh-safe-plugin-manager: removal cleanup failed: ${String(error?.message ?? error)}`)
        }
        return result
      })
      wrappers.setBundleEnabled = (...args) => serialize(async () => {
        if (disposed) throw new Error('the safe plugin manager is disposed')
        await waitForActivation()
        return previous.setBundleEnabled.apply(raw, args)
      })
      wrappers.setPluginEnabled = (...args) => serialize(async () => {
        if (disposed) throw new Error('the safe plugin manager is disposed')
        await waitForActivation()
        return previous.setPluginEnabled.apply(raw, args)
      })
      if (wrappers.setVersionExemption === undefined && typeof raw.setVersionExemption === 'function') {
        wrappers.setVersionExemption = (...args) => serialize(async () => {
          if (disposed) throw new Error('the safe plugin manager is disposed')
          await waitForActivation()
          return previous.setVersionExemption.apply(raw, args)
        })
      }
      if (wrappers.updateBundle === undefined && typeof raw.updateBundle === 'function') {
        wrappers.updateBundle = (...args) => serialize(async () => {
          if (disposed) throw new Error('the safe plugin manager is disposed')
          await waitForActivation()
          return updateScope.run(true, () => previous.updateBundle.apply(raw, args))
        })
      }
      for (const name of names) {
        const wrapper = wrappers[name]
        if (wrapper === undefined) continue
        const stack = stacks.get(name) ?? []
        stack.push({ wrapper, previousDescriptor: Object.getOwnPropertyDescriptor(raw, name) })
        stacks.set(name, stack)
        raw[name] = wrapper
      }

      return () => {
        disposed = true
        if (activationTimer !== null) clearTimeout(activationTimer)
        activationTimer = null
        if (pendingTimeout !== null) clearTimeout(pendingTimeout)
        pendingTimeout = null
        if (pendingRelease !== null) {
          pendingRelease()
          pendingRelease = null
        }
        for (const name of names) {
          const stack = stacks.get(name)
          if (stack === undefined) continue
          const index = stack.findIndex((layer) => layer.wrapper === wrappers[name])
          if (index < 0) continue
          const [layer] = stack.splice(index, 1)
          const above = index < stack.length ? stack[index] : undefined
          const current = Object.getOwnPropertyDescriptor(raw, name)
          if (current?.value === layer.wrapper) {
            if (above !== undefined) {
              /* A layer above remains; make it skip this layer when it restores. */
              above.previousDescriptor = layer.previousDescriptor
            } else if (layer.previousDescriptor !== undefined) {
              Object.defineProperty(raw, name, layer.previousDescriptor)
            } else {
              delete raw[name]
            }
          } else if (above !== undefined) {
            /* Preserve an external writer as the layer above's restore target. */
            above.previousDescriptor = current?.value === above.wrapper ? layer.previousDescriptor : current
          }
          if (stack.length === 0) stacks.delete(name)
        }
      }
    }, 'dsh-safe-plugin-manager: safe install path')
  })

}
