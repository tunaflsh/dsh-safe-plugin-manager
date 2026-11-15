/**
 * dsh-safe-plugin-manager — host half.
 *
 * Stage installs now, apply them when the user decides, drop what has not been
 * applied. The panel reads the queue over a read-only route; apply and drop are
 * Agent tools and same-origin routes.
 *
 * @module dsh-safe-plugin-manager
 */

import {
  apply as applyInstalls,
  drop,
  profileFromDir,
  stage,
  status,
  verify,
} from './lib/installer.js'

export const name = 'dsh-safe-plugin-manager'

const TOOL_INSTALL = 'safe_install'
const TOOL_APPLY = 'safe_apply'
const TOOL_DROP = 'safe_drop'
const ROUTE_STATUS = '/safe-install/status'
const ROUTE_APPLY = '/safe-install/apply'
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
  const target = value.package?.name
    ? `${value.package.name}${value.package.version ? `@${value.package.version}` : ''}`
    : value.target
  return `Queued ${target}. Apply it from the Pending installs panel when you are ready; until then it can be dropped.`
}

function renderApply(value) {
  const list = (value.applied ?? []).map(
    (item) => `${item.package.name}@${item.package.version}${item.selectionAdded ? ' (new bundle)' : ''}`,
  )
  return [
    value.applied.length === 1 ? `Applied ${list[0]}.` : `Applied ${value.applied.length} installs: ${list.join(', ')}.`,
    value.nextStep,
  ].join('\n')
}

function renderDrop(value) {
  return `Dropped ${value.id}. Nothing was installed.`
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
  const host = request.headers.host
  if (typeof origin !== 'string' || origin === '' || typeof host !== 'string' || host === '') return false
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

/** The panel only needs the summary, not backups or journal. */
function cardStatus(snapshot) {
  return {
    entries: (snapshot.entries ?? []).map((entry) => ({
      id: entry.id,
      state: entry.state,
      name: entry.package?.name,
      version: entry.package?.version,
      mode: entry.mode,
      selectionAdded: entry.selectionAdded === true,
      target: entry.target?.spec,
      updatedAt: entry.updatedAt,
      reason: entry.reason ?? '',
      actor: entry.actor ?? null,
      verification: entry.verification ?? null,
    })),
  }
}

/** One POST handler shared by the two same-origin mutation routes. */
function mutationRoute(pathname, action, profile) {
  return {
    kind: 'exact',
    method: 'POST',
    path: pathname,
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
        const result = await action(profile, {
          id: typeof body?.id === 'string' && body.id !== '' ? body.id : undefined,
        })
        sendJson(response, 200, { ok: true, result })
      } catch (error) {
        sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
      }
    },
  }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const pc = ctx.profileContext
  if (!pc?.dir) return

  const profile = profileFromDir(pc.dir, { name: pc.name, patchPath: pc.patchPath })
  profile.packageManager = pc.packageManager
  /* Entries applied before this value belong to this start; later ones wait. */
  const processStartedAt = Date.now() - Math.round(process.uptime() * 1000)

  /* Verify applied entries once the composition has settled. */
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
        } catch (error) {
          managerCtx.logger?.warn?.(`dsh-safe-plugin-manager: verification failed: ${String(error?.message ?? error)}`)
        }
      }, 2_000)
      return () => clearTimeout(timer)
    }, 'dsh-safe-plugin-manager: startup verification')
  })

  /* The panel's read feed and the two same-origin actions. */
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
              sendJson(response, 200, { ok: true, ...cardStatus(await status(profile)) })
            } catch (error) {
              sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        },
        mutationRoute(ROUTE_APPLY, (target, selection) => applyInstalls(target, selection, {
          runScripts: config.runScripts,
          timeoutMs: config.installTimeoutMs,
          actor: { tool: TOOL_APPLY, source: 'panel' },
        }), profile),
        mutationRoute(ROUTE_DROP, (target, selection) => drop(target, selection), profile),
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
          'Queue a bundle install without touching the profile. Apply it from the Pending installs panel when '
          + 'ready; until then it can be dropped. Use it when a plugin_manager install would crash the running host '
          + '— providing a service other plugins inject (sandbox, filesystem, web, LLM, tools, session). Requires '
          + 'approval.',
        parameters: {
          type: 'object',
          properties: {
            target: {
              type: 'string',
              description: 'Same forms as plugin_manager install_bundle; link:/portal:/workspace: are refused.',
            },
            reason: {
              type: 'string',
              description: 'Why this install needs a restart.',
            },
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
            return { ok: true, ...result }
          } catch (error) {
            throw new Error(String(error?.message ?? error))
          }
        },
      }

      const applyDefinition = {
        name: TOOL_APPLY,
        description:
          'Apply queued installs: install their packages, add the dependencies and bundle rows, then ask the user '
          + 'to restart DSH. Applied installs can no longer be dropped. Requires approval.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Queue entry id; every pending entry when omitted.' },
          },
          required: [],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              applied: { type: 'array', items: { type: 'object' } },
              nextStep: { type: 'string' },
            },
            required: ['ok'],
          },
          render: (_args, value) => [{ type: 'text', text: renderApply(value) }],
        },
        timeoutMs: 300_000,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          try {
            await requireApproval(ctx, exec, TOOL_APPLY, `${TOOL_APPLY} (profile ${profile.dir})`, config)
            exec.signal?.throwIfAborted?.()
            const result = await applyInstalls(
              profile,
              { id: typeof args?.id === 'string' && args.id !== '' ? args.id : undefined },
              {
                runScripts: config.runScripts,
                timeoutMs: config.installTimeoutMs,
                signal: exec.signal,
                actor: { tool: TOOL_APPLY, session: exec.agent?.session?.id, agent: exec.agent?.id },
              },
            )
            return { ok: true, ...result }
          } catch (error) {
            throw new Error(String(error?.message ?? error))
          }
        },
      }

      const dropDefinition = {
        name: TOOL_DROP,
        description:
          'Drop a queued install before it is applied; nothing is installed and the profile is unchanged. Applied '
          + 'installs cannot be dropped. The newest pending entry when id is omitted. Requires approval.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Queue entry id; the newest pending entry when omitted.' },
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
            },
            required: ['ok'],
          },
          render: (_args, value) => [{ type: 'text', text: renderDrop(value) }],
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          try {
            await requireApproval(ctx, exec, TOOL_DROP, `${TOOL_DROP} ${args?.id ?? 'newest'} (profile ${profile.dir})`, config)
            exec.signal?.throwIfAborted?.()
            const result = await drop(profile, {
              id: typeof args?.id === 'string' && args.id !== '' ? args.id : undefined,
            })
            return { ok: true, ...result }
          } catch (error) {
            throw new Error(String(error?.message ?? error))
          }
        },
      }

      const disposers = [installDefinition, applyDefinition, dropDefinition].map((definition) =>
        toolCtx.tools.register(definition),
      )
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
