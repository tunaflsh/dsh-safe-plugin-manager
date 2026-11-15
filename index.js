/**
 * dsh-safe-plugin-manager — host half.
 *
 * Tools: `safe_install` queues an install without touching the profile;
 * `safe_stage` / `safe_stage_all` write the profile; `safe_drop` discards a
 * queued, failed or stale entry. The panel exposes the same stage/drop controls.
 *
 * @module dsh-safe-plugin-manager
 */

import {
  apply as activate,
  drop,
  profileFromDir,
  stage,
  status,
  verify,
} from './lib/installer.js'

export const name = 'dsh-safe-plugin-manager'

const TOOL_INSTALL = 'safe_install'
const TOOL_STAGE = 'safe_stage'
const TOOL_STAGE_ALL = 'safe_stage_all'
const TOOL_DROP = 'safe_drop'
const ROUTE_STATUS = '/safe-install/status'
const ROUTE_EVENTS = '/safe-install/events'
const ROUTE_STAGE = '/safe-install/stage'
const ROUTE_STAGE_ALL = '/safe-install/stage-all'
const ROUTE_DROP = '/safe-install/drop'

/** @param {Record<string, any> | undefined} raw */
function normalizeConfig(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  return {
    allowedRoots: Array.isArray(config.allowedRoots) ? config.allowedRoots.filter((root) => typeof root === 'string') : [],
    runScripts: config.runScripts === true,
    requireApproval: config.requireApproval !== false,
    installTimeoutMs: Number.isInteger(config.installTimeoutMs) ? config.installTimeoutMs : 240_000,
  }
}

/**
 * Approve an action before it runs. A grant is `'allowed-once'` (the only
 * outcome that permits execution); without an approval channel the call is
 * refused unless the session already runs with danger-full-access.
 */
async function requireApproval(ctx, exec, toolName, reason, config) {
  if (!config.requireApproval) return
  const approval = ctx.get?.('approval')
  if (approval?.request) {
    let outcome
    try {
      outcome = await approval.request({
        agent: exec.agent,
        toolName,
        callId: exec.callId,
        reason,
        signal: exec.signal,
      })
    } catch (error) {
      throw new Error(`approval failed: ${String(error?.message ?? error)}`)
    }
    if (outcome !== 'allowed-once') throw new Error(`approval denied (${outcome ?? 'no outcome'})`)
    return
  }
  const mode = ctx.get?.('sandboxPolicy')?.resolve?.(exec.agent ? { session: exec.agent.session } : {})?.mode
  if (mode !== 'danger-full-access') {
    throw new Error('no approval channel is composed; refusing to change host code')
  }
}

function renderInstall(value) {
  const what = value.package?.name ? `${value.package.name}@${value.package.version}` : value.target
  return `Queued ${what}. Nothing is written yet: press Stage or Stage all in Pending installs.`
}

function renderStage(value) {
  const staged = Array.isArray(value.staged) ? value.staged : []
  const first = staged[0]
  const what = staged.length > 1
    ? `${staged.length} installs`
    : first?.package?.name
      ? `${first.package.name}@${first.package.version}`
      : value.id ?? 'install'
  return `Staged ${what}. Restart DSH as soon as possible: the next recomposition may activate it and break DSH.`
}

function renderDrop(value) {
  return `Dropped ${value.package?.name ?? value.id} from the queue; the profile is untouched.`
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

/** Entry ids whose loaded module under the profile matches the file on disk. */
export function confirmedLiveEntryIds(hmr, profileDir, entries) {
  if (typeof hmr?.profileModules !== 'function' || typeof hmr.files?.compare !== 'function') return []
  const loaded = hmr.profileModules([profileDir])
  const ids = []
  for (const entry of entries) {
    if (entry.state !== 'restart-required' || typeof entry.package?.name !== 'string') continue
    const marker = `/node_modules/${entry.package.name}/`
    const urls = loaded.filter((url) => url.includes(marker))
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

  /* Verify installed entries once the composition has settled. */
  ctx.inject(['pluginManager'], (managerCtx) => {
    managerCtx.effect(() => {
      const timer = setTimeout(async () => {
        try {
          const bundles = await managerCtx.pluginManager.listBundles().catch(() => undefined)
          await verify(profile, {
            bundles,
            startedBundles: pc.startedBundles,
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

  /* The panel's read feed and its same-origin stage/drop actions. */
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
              /* A recomposition can activate a `restart-required` bundle, but
               * `listBundles()` reads the profile from disk: matching files do
               * not prove the running module was replaced. Only commit an entry
               * when HMR reports that the loaded module under the profile still
               * matches the file on disk (nothing stale). Without that evidence
               * the entry stays pending for the next start. */
              try {
                const manager = ctx.get?.('pluginManager')
                const hmr = ctx.get?.('hmr')
                if (
                  typeof manager?.listBundles === 'function' &&
                  typeof hmr?.profileModules === 'function' &&
                  typeof hmr.files?.compare === 'function'
                ) {
                  const confirmed = confirmedLiveEntryIds(hmr, profile.dir, snapshot.entries)
                  if (confirmed.length > 0) {
                    const bundles = await manager.listBundles()
                    if (Array.isArray(bundles)) {
                      const { results } = await verify(profile, {
                        bundles,
                        startedBundles: [],
                        requireStarted: false,
                        /* A `since` just after now admits every existing entry
                         * under the `appliedAt < since` rule, including ones
                         * installed after this process started. */
                        since: Date.now() + 1,
                        only: confirmed,
                        actor: { source: 'live' },
                      })
                      snapshot = await status(profile)
                      if (results.some((result) => result.state === 'verified')) broadcast()
                    }
                  }
                }
              } catch (error) {
                ctx.logger?.warn?.(`dsh-safe-plugin-manager: live verification failed: ${String(error?.message ?? error)}`)
              }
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
        {
          kind: 'exact',
          method: 'POST',
          path: ROUTE_STAGE,
          handler: async (request, response) => {
            if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
            if (!isLoopback(request) || !isSameOrigin(request)) {
              return sendJson(response, 403, { ok: false, error: 'loopback same-origin only' })
            }
            let body = {}
            try {
              const raw = await readBody(request)
              if (raw.trim() !== '') body = JSON.parse(raw)
            } catch (error) {
              return sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
            }
            try {
              const result = await activate(
                profile,
                { id: typeof body?.id === 'string' && body.id !== '' ? body.id : undefined },
                { runScripts: config.runScripts, timeoutMs: config.installTimeoutMs },
              )
              broadcast()
              sendJson(response, 200, { ok: true, result })
            } catch (error) {
              sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        },
        {
          kind: 'exact',
          method: 'POST',
          path: ROUTE_STAGE_ALL,
          handler: async (request, response) => {
            if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
            if (!isLoopback(request) || !isSameOrigin(request)) {
              return sendJson(response, 403, { ok: false, error: 'loopback same-origin only' })
            }
            try {
              const result = await activate(profile, {}, {
                runScripts: config.runScripts,
                timeoutMs: config.installTimeoutMs,
              })
              broadcast()
              sendJson(response, 200, { ok: true, result })
            } catch (error) {
              sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        },
        {
          kind: 'exact',
          method: 'POST',
          path: ROUTE_DROP,
          handler: async (request, response) => {
            if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
            if (!isLoopback(request) || !isSameOrigin(request)) {
              return sendJson(response, 403, { ok: false, error: 'loopback same-origin only' })
            }
            let body = {}
            try {
              const raw = await readBody(request)
              if (raw.trim() !== '') body = JSON.parse(raw)
            } catch (error) {
              return sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
            }
            try {
              const result = await drop(profile, {
                id: typeof body?.id === 'string' && body.id !== '' ? body.id : undefined,
              })
              broadcast()
              sendJson(response, 200, { ok: true, result })
            } catch (error) {
              sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
            }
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

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => {
      const installDefinition = {
        name: TOOL_INSTALL,
        description:
          'Queue a bundle install without writing the profile. Use it instead of plugin_manager for host code '
          + '(sandbox, filesystem, web, LLM, tools, session). The user stages it from Pending installs; after '
          + 'staging, DSH must restart soon. Requires approval.',
        parameters: {
          type: 'object',
          properties: {
            target: {
              type: 'string',
              description: 'Same forms as plugin_manager install_bundle; link:/portal:/workspace: are refused.',
            },
            reason: { type: 'string', description: 'Why this install is queued.' },
          },
          required: ['target'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              id: { type: 'string' },
              state: { type: 'string' },
              target: { type: 'string' },
              package: { type: 'object' },
              nextStep: { type: 'string' },
            },
            required: ['ok'],
          },
          render: (_args, value) => [{ type: 'text', text: renderInstall(value) }],
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          try {
            await requireApproval(
              ctx,
              exec,
              TOOL_INSTALL,
              `${TOOL_INSTALL} ${args?.target} (profile ${profile.dir})`,
              config,
            )
            exec.signal?.throwIfAborted?.()
            const result = await stage(
              profile,
              { target: args?.target, reason: typeof args?.reason === 'string' ? args.reason : '' },
              {
                allowedRoots: config.allowedRoots,
                actor: { tool: TOOL_INSTALL, session: exec.agent?.session?.id, agent: exec.agent?.id },
              },
            )
            broadcast()
            return { ok: true, ...result }
          } catch (error) {
            throw new Error(String(error?.message ?? error))
          }
        },
      }

      const stageDefinition = {
        name: TOOL_STAGE,
        description:
          'Write one queued install into the profile. Restart DSH as soon as possible afterwards: the next '
          + 'recomposition may activate it and break DSH. The newest queued entry when id is omitted. '
          + 'Requires approval.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Queued install id; the newest queued entry when omitted.' },
          },
          required: [],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              staged: { type: 'array' },
              nextStep: { type: 'string' },
            },
            required: ['ok'],
          },
          render: (_args, value) => [{ type: 'text', text: renderStage(value) }],
        },
        timeoutMs: 300_000,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          try {
            await requireApproval(ctx, exec, TOOL_STAGE, `${TOOL_STAGE} ${args?.id ?? 'newest queued'}`, config)
            exec.signal?.throwIfAborted?.()
            const result = await activate(
              profile,
              { id: typeof args?.id === 'string' && args.id !== '' ? args.id : undefined },
              { runScripts: config.runScripts, timeoutMs: config.installTimeoutMs, signal: exec.signal },
            )
            broadcast()
            return { ok: true, ...result }
          } catch (error) {
            throw new Error(String(error?.message ?? error))
          }
        },
      }

      const stageAllDefinition = {
        name: TOOL_STAGE_ALL,
        description:
          'Write every queued install into the profile. Restart DSH as soon as possible afterwards: the next '
          + 'recomposition may activate them and break DSH. Requires approval.',
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              staged: { type: 'array' },
              nextStep: { type: 'string' },
            },
            required: ['ok'],
          },
          render: (_args, value) => [{ type: 'text', text: renderStage(value) }],
        },
        timeoutMs: 600_000,
        isConcurrencySafe: () => false,
        async execute(_args, exec) {
          try {
            await requireApproval(ctx, exec, TOOL_STAGE_ALL, `${TOOL_STAGE_ALL} (profile ${profile.dir})`, config)
            exec.signal?.throwIfAborted?.()
            const result = await activate(profile, {}, {
              runScripts: config.runScripts,
              timeoutMs: config.installTimeoutMs,
              signal: exec.signal,
            })
            broadcast()
            return { ok: true, ...result }
          } catch (error) {
            throw new Error(String(error?.message ?? error))
          }
        },
      }

      const dropDefinition = {
        name: TOOL_DROP,
        description:
          'Discard a queued, failed or stale entry. Changes no profile files. The newest queued entry when id is '
          + 'omitted. Requires approval.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Install id; the newest queued entry when omitted.' },
          },
          required: [],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              id: { type: 'string' },
              state: { type: 'string' },
              package: { type: 'object' },
            },
            required: ['ok'],
          },
          render: (_args, value) => [{ type: 'text', text: renderDrop(value) }],
        },
        timeoutMs: 30_000,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          try {
            await requireApproval(ctx, exec, TOOL_DROP, `${TOOL_DROP} ${args?.id ?? 'newest queued'}`, config)
            exec.signal?.throwIfAborted?.()
            const result = await drop(profile, {
              id: typeof args?.id === 'string' && args.id !== '' ? args.id : undefined,
            })
            broadcast()
            return { ok: true, ...result }
          } catch (error) {
            throw new Error(String(error?.message ?? error))
          }
        },
      }

      const disposers = [installDefinition, stageDefinition, stageAllDefinition, dropDefinition].map((definition) => toolCtx.tools.register(definition))
      return () => {
        for (const dispose of disposers) {
          try {
            dispose?.()
          } catch {
            /* unloading must not throw */
          }
        }
      }
    }, 'dsh-safe-plugin-manager: safe_ tools')
  })
}
