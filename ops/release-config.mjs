import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'vite'
import { checkModules, listModules } from './bundle-modules.mjs'

const publicNames = [
  'VITE_APP_ENV',
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_PUBLISHABLE_KEY',
  'VITE_MAPTILER_KEY',
  'VITE_TURNSTILE_SITE_KEY',
]

export function releaseConfig(env) {
  const target = env.RELEASE_TARGET
  if (target !== 'staging' && target !== 'production') throw new Error('Unsupported release target.')

  const targets = Object.fromEntries(['staging', 'production'].map(name => {
    const prefix = name.toUpperCase()
    const ref = env[`${prefix}_PROJECT_REF`]
    const origin = env[`${prefix}_ORIGIN`]
    const worker = `homierun-${name}`
    const expectedOrigin = new RegExp(`^https://${worker}\\.[a-z0-9][a-z0-9-]*\\.workers\\.dev$`)
    if (!ref || !/^[a-z0-9]{20}$/.test(ref)) throw new Error(`Invalid ${prefix}_PROJECT_REF.`)
    if (!origin || !expectedOrigin.test(origin)) throw new Error(`Invalid ${prefix}_ORIGIN.`)
    return [name, { ref, origin, worker, api: `https://${ref}.supabase.co` }]
  }))
  if (targets.staging.ref === targets.production.ref) throw new Error('Supabase projects must differ.')

  const active = targets[target]
  if (env.VITE_APP_ENV !== target || env.VITE_SUPABASE_URL !== active.api) {
    throw new Error('Browser environment does not match the chosen target.')
  }
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(env.VITE_SUPABASE_PUBLISHABLE_KEY ?? '')) {
    throw new Error('Set VITE_SUPABASE_PUBLISHABLE_KEY to a Supabase publishable key.')
  }
  for (const field of ['VITE_MAPTILER_KEY', 'VITE_TURNSTILE_SITE_KEY']) {
    if (!/^[A-Za-z0-9_-]+$/.test(env[field] ?? '')) throw new Error(`Invalid ${field}.`)
  }
  if (Object.keys(env).some(name => name.startsWith('VITE_') && !publicNames.includes(name))) {
    throw new Error('Unexpected VITE_ variable in the release build.')
  }
  if (!/^[a-f0-9]{40}$/.test(env.RELEASE_SHA ?? '')) throw new Error('Invalid release SHA.')

  return {
    target,
    active,
    other: targets[target === 'staging' ? 'production' : 'staging'],
    sha: env.RELEASE_SHA,
  }
}

export function checkDatabaseUrl(rawUrl, ref) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('Invalid SUPABASE_DB_URL.')
  }
  const direct = url.hostname === `db.${ref}.supabase.co` && url.username === 'postgres'
  const pooler = /^aws-[0-9]+-[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname) &&
    url.username === `postgres.${ref}`
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || (!direct && !pooler) ||
      url.port !== '5432' || url.pathname !== '/postgres' || !url.password || url.hash ||
      url.search !== '?sslmode=verify-full') {
    throw new Error('SUPABASE_DB_URL must use the target project and TLS hostname verification.')
  }
}

async function checkPublicApi(config) {
  const response = await fetch(`${config.active.api}/auth/v1/settings`, {
    headers: { apikey: process.env.VITE_SUPABASE_PUBLISHABLE_KEY },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`Supabase Auth settings probe failed (HTTP ${response.status}).`)
  const settings = await response.json()
  if (settings.external?.anonymous_users !== true) {
    throw new Error('Anonymous sign-in is disabled for this Supabase project.')
  }
}

async function verifyWorker(config) {
  const wrangler = JSON.parse(await readFile('wrangler.jsonc', 'utf8'))
  const workerConfig = wrangler.env?.[config.target]
  if (workerConfig?.name !== config.active.worker || workerConfig.workers_dev !== true ||
      workerConfig.preview_urls !== false) throw new Error('Wrangler target does not match the release origin.')
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, PREVIOUS_SHA: previous } = process.env
  if (!/^[a-f0-9]{32}$/.test(account ?? '') || !token) throw new Error('Missing Cloudflare deployment credentials.')
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}/workers`
  const request = path => fetch(base + path, {
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  const response = await request('/subdomain')
  if (!response.ok) throw new Error(`Cloudflare account check failed (HTTP ${response.status}).`)
  const accountInfo = await response.json()
  if (!accountInfo.success || `https://${config.active.worker}.${accountInfo.result.subdomain}.workers.dev` !== config.active.origin) {
    throw new Error('Cloudflare account does not match the configured Worker origin.')
  }
  if (previous === 'first-release') {
    const worker = await request(`/workers/${config.active.worker}`)
    const workerInfo = await worker.json()
    if (worker.status !== 404 || !workerInfo.errors?.some(error => error.code === 10007)) {
      throw new Error('Confirm the Worker is absent before using first-release.')
    }
  }
}

async function buildTarget(config) {
  const { env } = process
  if (env.SUPABASE_DB_URL || env.CLOUDFLARE_API_TOKEN || env.SUPABASE_ACCESS_TOKEN) {
    throw new Error('Build the frontend in a step without deployment credentials.')
  }
  const modules = listModules(process.cwd())
  await build({ envDir: false, mode: 'production', plugins: [modules.plugin] })
  const problems = await checkModules(modules.files(), { staging: config.target === 'staging' })
  if (problems.length) throw new Error(`The build contains files that must not be released.\n${problems.join('\n')}`)
  const markers = JSON.parse(await readFile('ops/production-markers.json', 'utf8')).map(marker => marker.text)
  const files = await readdir('dist', { recursive: true, withFileTypes: true })
  for (const file of files.filter(file => file.isFile() && /\.(js|css|html|json)$/.test(file.name))) {
    const contents = await readFile(join(file.parentPath, file.name), 'utf8')
    if ([config.other.ref, config.other.origin].some(value => contents.includes(value))) {
      throw new Error('Build contains another release target.')
    }
    if (/sb_secret_[\w-]+|postgres(?:ql)?:\/\//.test(contents)) {
      throw new Error('Build contains a server credential pattern.')
    }
    if (config.target === 'production' &&
        (markers.some(marker => contents.includes(marker)) ||
         /LocationDiagnostics/i.test(file.name))) {
      throw new Error('Production bundle contains staging diagnostics or test material.')
    }
  }
  const headers = await readFile('ops/headers.template', 'utf8')
  await writeFile('dist/_headers', headers.replaceAll('{SUPABASE_ORIGIN}', config.active.api))
  const migrationFiles = await readdir('supabase/migrations').catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const contracts = await readFile('src/contracts/index.ts', 'utf8')
  const ruleset = /ruleset:\s*['"]([^'"]+)['"]/.exec(contracts)?.[1]
  if (!ruleset) throw new Error('Could not read the ruleset version.')
  const manifest = {
    target: config.target,
    worker: config.active.worker,
    supabaseProjectRef: config.active.ref,
    commit: config.sha,
    lockfileSha256: createHash('sha256').update(await readFile('package-lock.json')).digest('hex'),
    migrationHead: migrationFiles.filter(name => /^\d{14}_.+\.sql$/.test(name)).sort().at(-1)?.slice(0, 14) ?? null,
    ruleset,
  }
  await writeFile('dist/release.json', `${JSON.stringify(manifest, null, 2)}\n`)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const config = releaseConfig(process.env)
  switch (process.argv[2]) {
    case 'build':
      await buildTarget(config)
      break
    case 'database':
      checkDatabaseUrl(process.env.SUPABASE_DB_URL, config.active.ref)
      await checkPublicApi(config)
      break
    case 'worker':
      await verifyWorker(config)
      break
    default:
      throw new Error('Choose build, database, or worker.')
  }
}
