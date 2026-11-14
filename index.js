/**
 * dsh-safe-plugin-manager — host half.
 *
 * One Agent tool, `install_restart_plugin`, for installs that must finish on a
 * restart, plus the host route the pending card reads. The package is written
 * dependency-only first (HMR does not recompose for that), then a new bundle is
 * appended to the selection. The marker keeps the "restart required" state
 * visible until the next start verifies it.
 *
 * @module dsh-safe-plugin-manager
 */

import {
  plan,
  profileFromDir,
  rollback,
  stage,
  status,
  verify,
} from './lib/installer.js'

export const name = 'dsh-safe-plugin-manager'

const TOOL = 'install_restart_plugin'
const ROUTE_STATUS = '/safe-install/status'
const ROUTE_ROLLBACK = '/safe-install/rollback'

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
 * Approve an install before anything runs. A grant is `'allowed-once'` (the
 * only outcome that permits execution); without an approval channel the call
 * is refused unless the session already runs with danger-full-access.
 */
async function requireApproval(ctx, exec, reason, config) {
  if (!config.requireApproval) return
  const approval = ctx.get?.('approval')
  if (approval?.request) {
    let outcome
    try {
      outcome = await approval.request({
        agent: exec.agent,
        toolName: TOOL,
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
    throw new Error('no approval channel is composed; refusing to install host code')
  }
}

/** @param {Record<string, any>} value */
function renderResult(value) {
  if (value.ok !== true) return `Install refused: ${value.error}`
  if (value.dryRun) {
    const lines = [
      `Plan: ${value.target.spec} → ${value.name ?? 'unknown package'}`,
      `Selection: ${value.mode === 'new' ? 'adds a new bundle row' : 'bundle already selected'}`,
    ]
    for (const problem of value.problems ?? []) lines.push(`- ${problem.code}: ${problem.message}`)
    return lines.join('\n')
  }
  const lines = [
    `Installed ${value.package.name}@${value.package.version} (${value.mode === 'new' ? 'new bundle' : 'update'}).`,
    value.nextStep,
  ]
  if (value.output) lines.push(`\n${value.output}`)
  return lines.join('\n')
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

function readBody(request, limit = 64 * 1024) {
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
  const keep = ['restart-required', 'failed']
  return {
    entries: (snapshot.entries ?? [])
      .filter((entry) => keep.includes(entry.state))
      .map((entry) => ({
        id: entry.id,
        state: entry.state,
        name: entry.package?.name,
        version: entry.package?.version,
        mode: entry.mode,
        selectionAdded: entry.selectionAdded === true,
        updatedAt: entry.updatedAt,
        reason: entry.reason ?? '',
        verification: entry.verification ?? null,
      })),
  }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const pc = ctx.profileContext
  if (!pc?.dir) return

  const profile = profileFromDir(pc.dir, { name: pc.name, patchPath: pc.patchPath })
  profile.packageManager = pc.packageManager
  /* Installs recorded before this value belong to this start; later ones wait
   * for the next one. */
  const processStartedAt = Date.now() - Math.round(process.uptime() * 1000)

  /* Verify a pending install once the composition has settled. */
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

  /* The pending card's data and its rollback action. Loopback only: these are
   * local profile actions, not a remote API. */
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
        {
          kind: 'exact',
          method: 'POST',
          path: ROUTE_ROLLBACK,
          handler: async (request, response) => {
            if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
            if (!isLoopback(request)) return sendJson(response, 403, { ok: false, error: 'loopback only' })
            let body = {}
            try {
              const raw = await readBody(request)
              if (raw.trim() !== '') body = JSON.parse(raw)
            } catch (error) {
              return sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
            }
            try {
              const result = await rollback(profile, {
                id: typeof body?.id === 'string' && body.id !== '' ? body.id : undefined,
              })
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
      const definition = {
        name: TOOL,
        description:
          'Install a DSH plugin bundle whose activation needs a restart: a local packed tarball or package directory '
          + '(absolute path), an npm spec, or a GitHub repository. Use this instead of plugin_manager when the new '
          + 'code or a new bundle must not be relied on until DSH restarts; link:/portal: sources are out of scope. '
          + 'The package is written dependency-only first (no live recomposition), then a new bundle is appended to '
          + 'the profile selection. The call backs up the profile and package, records a pending restart, and returns '
          + 'the next step; the sidebar row shows it until the next start verifies it. Every call requires approval. '
          + 'dryRun returns the plan without writing or downloading.',
        parameters: {
          type: 'object',
          properties: {
            source: {
              type: 'string',
              enum: ['local', 'npm', 'github'],
              description: 'Where the package comes from.',
            },
            target: {
              type: 'string',
              description:
                'Absolute path to a .tgz or package directory (local), an npm spec such as name@1.2.3 (npm), '
                + 'or github:owner/repo#ref / a GitHub HTTPS URL (github).',
            },
            name: {
              type: 'string',
              description: 'Package name, only when it cannot be inferred from the artifact or spec.',
            },
            reason: {
              type: 'string',
              description: 'Why this install needs a restart; recorded in the audit journal.',
            },
            dryRun: {
              type: 'boolean',
              description: 'Plan only; write nothing and download nothing.',
            },
          },
          required: ['source', 'target'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              error: { type: 'string' },
              dryRun: { type: 'boolean' },
              id: { type: 'string' },
              state: { type: 'string' },
              restartRequired: { type: 'boolean' },
              mode: { type: 'string' },
              selectionAdded: { type: 'boolean' },
              name: { type: 'string' },
              target: { type: 'object' },
              problems: { type: 'array', items: { type: 'object' } },
              package: { type: 'object' },
              nextStep: { type: 'string' },
              output: { type: 'string' },
            },
            required: ['ok'],
          },
          render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
        },
        timeoutMs: 300_000,
        isConcurrencySafe: () => false,
        async execute(args, exec) {
          try {
            const input = {
              source: args?.source,
              target: args?.target,
              name: typeof args?.name === 'string' && args.name !== '' ? args.name : undefined,
              reason: typeof args?.reason === 'string' ? args.reason : '',
              dryRun: args?.dryRun === true,
            }
            if (input.dryRun) {
              const planned = await plan(profile, input, config)
              return { ok: true, dryRun: true, ...planned }
            }
            await requireApproval(
              ctx,
              exec,
              `${TOOL} ${input.source}:${input.target} (profile ${profile.dir})`,
              config,
            )
            exec.signal?.throwIfAborted?.()

            const staged = await stage(profile, input, {
              ...config,
              timeoutMs: config.installTimeoutMs,
              signal: exec.signal,
              actor: {
                tool: TOOL,
                session: exec.agent?.session?.id,
                agent: exec.agent?.id,
              },
            })
            return { ok: true, ...staged }
          } catch (error) {
            /* A refusal is an error, not a successful result. The harness marks
             * the call failed and the model sees the reason. */
            throw new Error(String(error?.message ?? error))
          }
        },
      }
      const dispose = toolCtx.tools.register(definition)
      return () => {
        try {
          dispose?.()
        } catch {
          /* unloading must not throw */
        }
      }
    }, 'dsh-safe-plugin-manager: install_restart_plugin')
  })
}
