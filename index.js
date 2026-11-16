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

import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  dropRemoved,
  fail,
  forget,
  install,
  profileFromDir,
  selectUnlocked,
  status,
  verify,
} from './lib/installer.js'
import { acquireLock } from './lib/paths.js'
import { isBuildBlocked } from './lib/build-approval.js'

export const name = 'dsh-safe-plugin-manager'

/** Per-service, per-method patch layers for out-of-order cleanup. */
const PATCH_STACKS = Symbol.for('dsh-safe-plugin-manager.patch-layers')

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

/** Entry ids whose loaded module under the profile matches the file on disk. */
export function confirmedLiveEntryIds(hmr, profileDir, entries) {
  if (typeof hmr?.profileModules !== 'function' || typeof hmr.files?.compare !== 'function') return []
  let root = profileDir
  try {
    root = realpathSync(profileDir)
  } catch {
    /* a legacy path may not resolve; fall back to the supplied root */
  }
  const loaded = hmr
    .profileModules([root])
    .map((url) => ({ url, file: (() => {
      try {
        return url.startsWith('file:') ? realpathSync(fileURLToPath(url)) : realpathSync(url)
      } catch {
        try {
          return url.startsWith('file:') ? fileURLToPath(url) : url
        } catch {
          return undefined
        }
      }
    })() }))
    .filter((item) => item.file !== undefined)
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
  const ids = []
  for (const entry of entries) {
    if (entry.state !== 'restart-required' || typeof entry.package?.name !== 'string') continue
    const name = entry.package.name
    const manifest = manifestOf(name)
    const own = urlsUnder(name)
    const ownFresh = isFresh(own)
    const declared = declaredDependencies(name)
    const names = providerNames(name)
    const providers = names.filter((provider) => declared.includes(provider))
    /* Code-bearing means the patch names the bundle itself, or the bundle has
     * an entry but its patch names no providers (a parse failure is treated
     * conservatively as code-bearing). */
    const codeBearing = names.includes(name) || (names.length === 0 && (manifest?.exports !== undefined || own.length > 0))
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
      const confirmed = confirmedLiveEntryIds(hmr, profile.dir, snapshot.entries)
      if (confirmed.length === 0) return false
      const bundles = await manager.listBundles()
      if (!Array.isArray(bundles)) return false
      const { results } = await verify(profile, {
        bundles,
        startedBundles: [],
        requireStarted: false,
        /* A `since` just after now admits every existing entry under the
         * `appliedAt < since` rule, including ones installed after this start. */
        since: Date.now() + 1,
        only: confirmed,
        actor: { source: 'live' },
        commit: true,
      })
      if (results.some((result) => result.state === 'verified')) broadcast()
      return true
    } catch (error) {
      ctx.logger?.warn?.(`dsh-safe-plugin-manager: live verification failed: ${String(error?.message ?? error)}`)
      return false
    }
  }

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
                  await hmr.reconcileProfile()
                })
              } else {
                await selectUnlocked(profile, { id })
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
      const names = ['installBundle', 'removeBundle', 'setBundleEnabled', 'setPluginEnabled', 'setVersionExemption', 'updateBundle']
        .filter((name) => typeof raw[name] === 'function')
      const previous = Object.fromEntries(names.map((name) => [name, raw[name]]))
      let stacks = raw[PATCH_STACKS]
      if (stacks === undefined) {
        stacks = new Map()
        Object.defineProperty(raw, PATCH_STACKS, { value: stacks, configurable: true })
      }
      const wrappers = {}
      let activationTimer = null
      let pendingTimeout = null
      let pendingRelease = null

      wrappers.installBundle = (spec, options = {}) => serialize(async () => {
        if (disposed) throw new Error('the safe plugin manager is disposed')
        await waitForActivation()
        const enabled = options.enabled !== false
        const result = {
          stage: 'install',
          target: spec,
          enabled,
          changed: false,
          application: 'failed',
          warnings: [],
        }
        const approvedBuilds = options.approvedBuilds
        if (approvedBuilds !== undefined && (!Array.isArray(approvedBuilds) || approvedBuilds.some((name) => typeof name !== 'string' || name === ''))) {
          throw new Error('approvedBuilds must be an array of package names')
        }
        let installed
        try {
          installed = await install(profile, { target: spec, reason: 'plugin_manager install' }, {
            allowedRoots: config.allowedRoots,
            runScripts: config.runScripts,
            /* Recorded under the profile lock before pnpm runs; a stale name
             * refuses the whole call there. */
            approvedBuilds,
            registry: options.registry,
            saveExact: options.saveExact === true,
            expected: options.expected,
            select: false,
            timeoutMs: config.installTimeoutMs,
          })
        } catch (error) {
          /* A stale approval and a package-manager failure are reported the
           * way the core manager reports them: a failed change, not a thrown
           * error. Other refusals still throw. */
          if (error?.code === 'stale-approval') {
            return {
              ...result,
              error: { code: 'stale-approval', diagnostic: String(error?.message ?? error) },
            }
          }
          if (Array.isArray(error?.pendingBuilds)) {
            const output = typeof error.output === 'string' ? error.output : ''
            return {
              ...result,
              changed: error.buildPolicyChanged === true,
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
            }
          }
          /* An approval may already be recorded when a later check refuses
           * the install; report the failed change so a retry without
           * approvedBuilds does not look stale. */
          if (error?.buildPolicyChanged === true) {
            return {
              ...result,
              changed: true,
              error: { code: 'operation-error', diagnostic: String(error?.message ?? error) },
              ...(approvedBuilds === undefined ? {} : { approvedBuilds }),
            }
          }
          throw error
        }
        if (enabled) {
          activate(installed.id)
        } else {
          await forget(profile, installed.id)
        }
        ctx.emit?.('plugin-manager/changed', { reason: 'install' })
        return {
          ...result,
          target: installed.package?.name ?? spec,
          application: enabled ? 'restart-required' : 'applied',
          changed: true,
          bundle: installed.package?.name,
          version: installed.package?.version,
          packageResult: { exitCode: 0, output: '', truncated: false, logPath: '' },
          ...(approvedBuilds === undefined ? {} : { approvedBuilds }),
        }
      })
      wrappers.removeBundle = (...args) => serialize(async () => {
        if (disposed) throw new Error('the safe plugin manager is disposed')
        await waitForActivation()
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
          return previous.updateBundle.apply(raw, args)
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
