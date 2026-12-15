import { spawnSync } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { checkDatabaseUrl, releaseConfig } from './release-config.mjs'

// Pinned CLI JSON includes local and remote version strings, with blanks for missing versions.
export function pendingMigrations(output, versions) {
  let history
  try {
    history = JSON.parse(output)
  } catch {
    throw new Error('Could not parse the Supabase migration history.')
  }
  if (!history || !Object.hasOwn(history, 'migrations')) throw new Error('Supabase response omitted migration history.')
  const rows = history.migrations ?? []
  if (!Array.isArray(rows)) throw new Error('Unexpected Supabase migration history.')
  const pending = []
  const seen = []
  let encounteredPending = false
  for (const { local, remote } of rows) {
    if (typeof local !== 'string' || typeof remote !== 'string') {
      throw new Error('Unexpected Supabase migration history row.')
    }
    if (!local || (remote && remote !== local) || (remote && encounteredPending)) {
      throw new Error('Local and remote migration histories diverge.')
    }
    seen.push(local)
    if (!remote) {
      encounteredPending = true
      pending.push(local)
    }
  }
  if (seen.join(',') !== versions.join(',')) throw new Error('Migration history omitted local versions.')
  return pending
}

function runSupabase(args) {
  // This script runs in the Linux release job. Keep raw CLI output out of shared logs.
  const result = spawnSync('./node_modules/.bin/supabase', [
    ...args, '--db-url', process.env.SUPABASE_DB_URL, '--agent', 'no',
  ], { encoding: 'utf8', timeout: 240_000 })
  if (result.status !== 0) {
    throw new Error(`Supabase ${args.slice(0, 2).join(' ')} failed. Inspect target history from a protected shell.`)
  }
  return result.stdout
}

async function checkedMigrationPlan(operation) {
  const config = releaseConfig(process.env)
  checkDatabaseUrl(process.env.SUPABASE_DB_URL, config.active.ref)
  const filenames = await readdir('supabase/migrations').catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const migrations = filenames.filter(file => file.endsWith('.sql')).sort()
  const versions = migrations.map(file => {
    if (!/^\d{14}_.+\.sql$/.test(file)) throw new Error('Invalid migration filename.')
    return file.slice(0, 14)
  })
  if (new Set(versions).size !== versions.length) throw new Error('Duplicate migration versions.')
  const readPending = () => pendingMigrations(runSupabase(['migration', 'list', '--output-format', 'json']), versions)
  const planned = readPending().join(',') || 'none'
  runSupabase(['db', 'push', '--dry-run', '--skip-vault'])
  console.log(`Reviewed migration input for ${config.target}: ${planned}`)
  if (operation === 'plan') return
  if (planned !== process.env.REVIEWED_MIGRATIONS) {
    throw new Error('Pending migrations changed. Run plan and review the resulting migration list.')
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    runSupabase(['db', 'push', '--yes', '--skip-vault'])
    if (readPending().length) throw new Error('Database is missing migrations after push.')
  }
  console.log('Migration history matches the checkout after both pushes.')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const operation = process.argv[2]
  if (operation !== 'plan' && operation !== 'deploy') throw new Error('Choose plan or deploy.')
  await checkedMigrationPlan(operation)
}
