#!/usr/bin/env node
/**
 * `dsh-safe-install` — the out-of-host half.
 *
 * Everything needed when DSH is down or broken: activate a staged bundle
 * selection, roll an install back, read status and the journal, and run the
 * filesystem half of verification. The CLI imports nothing from DSH, so it
 * works in a terminal with the host stopped.
 *
 * Usage:
 *   dsh-safe-install status   [--profile <dir> | --home <dir>]
 *   dsh-safe-install activate [--profile <dir>] [--id <id>] [--force] [--json]
 *   dsh-safe-install rollback [--profile <dir>] [--id <id>] [--force] [--json]
 *   dsh-safe-install verify   [--profile <dir>] [--json]
 *
 * @module dsh-safe-plugin-manager/cli
 */

import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { statePaths } from './paths.js'
import {
  activate,
  inspectInstalled,
  profileFromDir,
  readManifest,
  rollback,
  status,
} from './installer.js'

const USAGE = `dsh-safe-install — staged installs for DSH plugins that need a restart

Commands:
  status    Show the pending install, backups and recent journal
  activate  Add a staged bundle to the profile selection (run while DSH is down)
  rollback  Restore the files and package captured before staging (DSH down)
  verify    Check the installed files against the pending record

Flags:
  --profile <dir>   Profile directory (default: the only profile with a record)
  --home <dir>      DSH home used to find profiles (default: $DSH_HOME or ~/.config/dsh)
  --id <id>         Act on one recorded install
  --force           Proceed even when a live DSH process is detected
  --json            Machine-readable output
`

function parseArgs(argv) {
  const [command, ...rest] = argv
  const flags = { _: [] }
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (!arg.startsWith('--')) {
      flags._.push(arg)
      continue
    }
    const key = arg.slice(2)
    if (key === 'force' || key === 'json' || key === 'help') flags[key] = true
    else if (['profile', 'home', 'id'].includes(key)) {
      const value = rest[index + 1]
      if (value === undefined) throw new Error(`--${key} needs a value`)
      flags[key] = value
      index += 1
    } else {
      throw new Error(`unknown flag --${key}`)
    }
  }
  return { command, flags }
}

async function findProfiles(home) {
  const root = path.join(home, 'profiles')
  const names = await readdir(root).catch(() => [])
  const found = []
  for (const name of names) {
    const dir = path.join(root, name)
    try {
      const record = JSON.parse(await readFile(statePaths(dir).marker, 'utf8'))
      found.push({ dir, record })
    } catch {
      /* profile without an install record */
    }
  }
  found.sort((a, b) => String(b.record.updatedAt ?? '').localeCompare(String(a.record.updatedAt ?? '')))
  return found
}

async function resolveProfile(flags) {
  if (flags.profile) return profileFromDir(flags.profile)
  const home = flags.home || process.env.DSH_HOME || path.join(os.homedir(), '.config', 'dsh')
  const found = await findProfiles(home)
  if (found.length === 0) {
    throw new Error(`no profile with an install record under ${path.join(home, 'profiles')}; pass --profile <dir>`)
  }
  if (found.length > 1) {
    throw new Error(
      `several profiles have install records (${found.map((entry) => path.basename(entry.dir)).join(', ')}); pass --profile <dir>`,
    )
  }
  return profileFromDir(found[0].dir)
}

function print(value, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
    return
  }
  if (typeof value === 'string') {
    process.stdout.write(`${value}\n`)
    return
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

/** @param {string[]} argv */
export async function main(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv)

  if (!command || command === 'help' || flags.help) {
    print(USAGE, false)
    return 0
  }

  try {
    const profile = await resolveProfile(flags)

    if (command === 'status') {
      const snapshot = await status(profile)
      if (flags.json) {
        print(snapshot, true)
        return 0
      }
      const lines = [`Profile: ${snapshot.profile}`, `DSH running: ${snapshot.hostRunning ? 'yes' : 'no'}`]
      if (!snapshot.marker) lines.push('Pending install: none')
      else {
        lines.push(
          `Pending install: ${snapshot.marker.package?.name}@${snapshot.marker.package?.version} (${snapshot.marker.state})`,
        )
        lines.push(`Mode: ${snapshot.marker.mode}`)
        if (snapshot.marker.activation?.addBundle) {
          lines.push(`Activation: adds ${snapshot.marker.activation.addBundle} to the selection`)
        }
      }
      lines.push(`Backups: ${snapshot.backups.length}`)
      if (snapshot.journal.length > 0) {
        lines.push('Recent journal:')
        for (const item of snapshot.journal) lines.push(`  ${item.at} ${item.action}${item.ok === false ? ' (failed)' : ''}`)
      }
      print(lines.join('\n'), false)
      return 0
    }

    if (command === 'activate') {
      const result = await activate(profile, { id: flags.id, force: flags.force === true })
      print(flags.json ? result : `${result.nextStep}`, flags.json)
      return 0
    }

    if (command === 'rollback') {
      const result = await rollback(profile, { id: flags.id, force: flags.force === true })
      print(flags.json ? result : `${result.nextStep}`, flags.json)
      return 0
    }

    if (command === 'verify') {
      const markerFile = statePaths(profile.dir).marker
      const marker = JSON.parse(await readFile(markerFile, 'utf8'))
      const problems = []
      try {
        const installed = await inspectInstalled(profile, marker.package?.name)
        problems.push(...installed.problems)
        if (installed.manifest.version !== marker.package?.version) {
          problems.push({ code: 'version-moved', message: `installed ${installed.manifest.version}, expected ${marker.package?.version}` })
        }
      } catch (error) {
        problems.push({ code: 'not-installed', message: String(error?.message ?? error) })
      }
      const manifest = await readManifest(profile)
      const selected = (manifest?.dsh?.profile?.bundles ?? []).includes(marker.package?.name)
      if (marker.mode === 'new' && !selected) {
        problems.push({ code: 'not-selected', message: 'the staged bundle is not in the profile selection yet' })
      }
      const result = { id: marker.id, state: marker.state, selected, problems, ok: problems.length === 0 }
      if (flags.json) print(result, true)
      else {
        print(
          `${result.ok ? 'OK' : 'FAILED'} — ${marker.package?.name}@${marker.package?.version} (${marker.state}), selected: ${selected ? 'yes' : 'no'}`,
          false,
        )
        for (const problem of problems) print(`- ${problem.code}: ${problem.message}`, false)
      }
      return result.ok ? 0 : 1
    }

    throw new Error(`unknown command ${command}`)
  } catch (error) {
    process.stderr.write(`dsh-safe-install: ${String(error?.message ?? error)}\n`)
    return 1
  }
}
