/**
 * dsh-safe-plugin-manager — host half.
 *
 * Patches `plugin_manager install_bundle` to stage without recomposing inside
 * the tool call, then recomposes outside it and verifies the entries. The
 * panel is read-only status.
 *
 * @module dsh-safe-plugin-manager
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
  install,
  profileFromDir,
  status,
  verify,
} from './lib/installer.js'

export const name = 'dsh-safe-plugin-manager'

const ROUTE_STATUS = '/safe-install/status'
const ROUTE_EVENTS = '/safe-install/events'

/** @param {Record<string, any> | undefined} raw */
function normalizeConfig(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  return {
    allowedRoots: Array.isArray(config.allowedRoots) ? config.allowedRoots.filter((root) => typeof root === 'string') : [],
    runScripts: config.runScripts === true,
    installTimeoutMs: Number.isInteger(config.installTimeoutMs) ? config.installTimeoutMs : 240_000,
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

function isSameOrigin(request) {
  const origin = request.headers.origin
  /* A browser sends Origin on a cross-site POST — and, in some Electron
   * renderers, omits it for a same-origin one. Absence therefore cannot be
   * treated as cross-site; the loopback restriction still fences the route. */
  if (origin === undefined || origin === '') return true
  const host = request.headers.host
  if (typeof host !== 'string' || host === '') return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

function readBody(request, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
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
  const loaded = hmr.profileModules([profileDir])
  const moduleUrls = (name) => loaded.filter((url) => url.includes(`/node_modules/${name}/`))
  const dependencyNames = (name) => {
    try {
      const manifest = JSON.parse(readFileSync(path.join(profileDir, 'node_modules', name, 'package.json'), 'utf8'))
      return Object.keys(manifest.dependencies ?? {})
    } catch {
      return []
    }
  }
  const ids = []
  for (const entry of entries) {
    if (entry.state !== 'restart-required' || typeof entry.package?.name !== 'string') continue
    let urls = moduleUrls(entry.package.name)
    if (urls.length === 0) {
      /* A patch-only bundle has no module of its own; its provider code lives
       * in dependencies such as @morlay/dsh-sandbox-local. Confirm those. */
      for (const dependency of dependencyNames(entry.package.name)) urls = urls.concat(moduleUrls(dependency))
    }
    if (urls.length === 0) continue
    if (hmr.files.compare(urls).stale.size === 0) ids.push(entry.id)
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
              let snapshot = await status(profile)
              await refreshLive()
              snapshot = await status(profile)
              sendJson(response, 200, { ok: true, ...cardStatus(snapshot, ctx) })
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
      let activation = Promise.resolve()
      const waitForActivation = () => activation.catch(() => {})

      const scheduleActivation = () => {
        const previous = activation.catch(() => {})
        activation = (async () => {
          await previous
          await new Promise((resolve) => setTimeout(resolve, 0))
          const hmr = ctx.get?.('hmr')
          if (hmr !== undefined) {
            try {
              await hmr.runExclusive(() => hmr.reconcileProfile())
            } catch (error) {
              managerCtx.logger?.warn?.(`dsh-safe-plugin-manager: recomposition failed: ${String(error?.message ?? error)}`)
            }
          }
          await refreshLive()
          broadcast()
        })()
      }

      const originalInstall = manager.installBundle.bind(manager)
      const originalRemove = manager.removeBundle.bind(manager)
      const originalSetBundle = manager.setBundleEnabled.bind(manager)
      const originalSetPlugin = manager.setPluginEnabled.bind(manager)

      manager.installBundle = async (spec, options = {}) => {
        await waitForActivation()
        if (options.enabled === false) throw new Error('the safe install path always enables a new bundle')
        if (options.registry !== undefined) throw new Error('the safe install path does not support a registry override')
        const result = await install(profile, { target: spec, reason: 'plugin_manager install' }, {
          allowedRoots: config.allowedRoots,
          runScripts: options.approvedBuilds === undefined ? config.runScripts : true,
          timeoutMs: config.installTimeoutMs,
        })
        scheduleActivation()
        return {
          stage: 'install',
          target: spec,
          enabled: true,
          changed: true,
          application: 'restart-required',
          bundle: result.package?.name,
          version: result.package?.version,
          warnings: [],
          packageResult: { exitCode: 0, output: '' },
        }
      }
      manager.removeBundle = async (...args) => {
        await waitForActivation()
        return originalRemove(...args)
      }
      manager.setBundleEnabled = async (...args) => {
        await waitForActivation()
        return originalSetBundle(...args)
      }
      manager.setPluginEnabled = async (...args) => {
        await waitForActivation()
        return originalSetPlugin(...args)
      }

      return () => {
        manager.installBundle = originalInstall
        manager.removeBundle = originalRemove
        manager.setBundleEnabled = originalSetBundle
        manager.setPluginEnabled = originalSetPlugin
      }
    }, 'dsh-safe-plugin-manager: safe install path')
  })

}
