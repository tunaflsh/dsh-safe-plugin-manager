/**
 * dsh-safe-plugin-manager — host half.
 *
 * Registers one Agent tool, `install_restart_plugin`, for the case the normal
 * `plugin_manager` flow is wrong for: an install whose activation must happen
 * on a restart. The tool stages the package and the manifest dependency, but
 * never changes the ordered bundle selection while DSH runs.
 *
 * It also verifies a staged install on the next start and records the result.
 * Activation and rollback live in the CLI, so they keep working when this
 * plugin cannot load.
 *
 * @module dsh-safe-plugin-manager
 */

import { readJson, writeJsonAtomic } from './lib/paths.js'
import {
  plan,
  profileFromDir,
  stage,
  verify,
} from './lib/installer.js'

export const name = 'dsh-safe-plugin-manager'

const TOOL = 'install_restart_plugin'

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
        tool: TOOL,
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
      `Plan: ${value.target.spec} → ${value.name ?? 'unknown package'}${value.problems?.length ? '' : ' (no blocking problems found before download)'}`,
      `Selection: ${value.mode === 'new' ? 'adds a new bundle row' : 'bundle already selected'}`,
    ]
    for (const problem of value.problems ?? []) lines.push(`- ${problem.code}: ${problem.message}`)
    return lines.join('\n')
  }
  const lines = [
    `Staged ${value.package.name}@${value.package.version} (${value.mode === 'new' ? 'new bundle' : 'update'}).`,
  ]
  if (value.state === 'staged') lines.push(`Restart required. ${value.nextStep}`)
  else lines.push(`Restart required. ${value.nextStep}`)
  if (value.output) lines.push(`\n${value.output}`)
  return lines.join('\n')
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const pc = ctx.profileContext
  if (!pc?.dir) return

  const profile = profileFromDir(pc.dir, { name: pc.name, patchPath: pc.patchPath })
  profile.packageManager = pc.packageManager

  /* A pid the CLI can check: activation of a composition change must not run
   * while this host is alive. */
  const recordHost = () =>
    writeJsonAtomic(profile.paths.host, {
      pid: process.pid,
      startedAt: Date.now(),
      profile: profile.dir,
    }).catch(() => {})

  void recordHost()

  /* Verify a staged install once the composition has settled. */
  ctx.inject(['pluginManager'], (managerCtx) => {
    managerCtx.effect(() => {
      const marker = profile.paths.marker
      const timer = setTimeout(async () => {
        try {
          const seen = await readJson(marker)
          if (!seen || !['activated', 'restart-required'].includes(seen.state)) return
          const bundles = await managerCtx.pluginManager.listBundles().catch(() => undefined)
          await verify(profile, {
            bundles,
            startedBundles: pc.startedBundles,
            actor: { source: 'startup' },
          })
        } catch (error) {
          managerCtx.logger?.warn?.(`dsh-safe-plugin-manager: verification failed: ${String(error?.message ?? error)}`)
        }
      }, 2_000)
      return () => clearTimeout(timer)
    }, 'dsh-safe-plugin-manager: startup verification')
  })

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => {
      const definition = {
        name: TOOL,
        description:
          'Install a DSH plugin bundle whose activation needs a restart. Use this only when a restart is acceptable '
          + 'or already required — for ordinary installs use plugin_manager instead. Sources: a local packed tarball or '
          + 'package directory (absolute path), an npm spec, or a GitHub repository. link:/portal: sources are out of '
          + 'scope. The package and its manifest dependency are written now; a new bundle row is staged and only '
          + 'selected by dsh-safe-install activate while DSH is stopped, so live recomposition never runs. Every call '
          + 'requires approval and writes a backup, a journal entry and a restart marker. dryRun returns the plan '
          + 'without writing.',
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
              mode: { type: 'string' },
              name: { type: 'string' },
              target: { type: 'object' },
              problems: { type: 'array', items: { type: 'object' } },
              package: { type: 'object' },
              activation: { type: 'object' },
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
            return { ok: false, error: String(error?.message ?? error) }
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
