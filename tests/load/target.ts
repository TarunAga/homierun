// Decides whether a load run may start at all. Everything is refused unless it is this checkout's
// own local stack, or a staging project that somebody named on purpose for this one command.
import { lookup } from 'node:dns/promises'
import { BlockList } from 'node:net'
import denylist from './production.json'

type Env = Record<string, string | undefined>

export interface Target {
  kind: 'local' | 'staging'
  origin: string
  key: string
}

export class Refusal extends Error {}

export interface TargetInput {
  /** From the command line. Anything but local needs more than an environment file. */
  name: string
  shell: Env
  /** Contents of .env.local, which may have been copied from anywhere. */
  file: Env
  /** The API port in this checkout's supabase/config.toml. */
  localPort: number
  /** The tracked list of production projects. Tests pass their own. */
  production?: { projectRefs: string[]; hosts: string[] }
}

const refPattern = /^[a-z0-9]{20}$/

function claims(key: string): Record<string, unknown> | null {
  const [, body, signature] = key.split('.')
  if (!body || !signature) return null
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    throw new Refusal('The API key is not readable.')
  }
}

export function chooseTarget({ name, shell, file, localPort, production: listed = denylist }: TargetInput): Target {
  if (name !== 'local' && name !== 'staging') throw new Refusal('Load tests run against local or staging only.')
  const rawUrl = shell.VITE_SUPABASE_URL ?? file.VITE_SUPABASE_URL
  const key = shell.VITE_SUPABASE_PUBLISHABLE_KEY ?? file.VITE_SUPABASE_PUBLISHABLE_KEY
  if (!rawUrl || !key) throw new Refusal('Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY.')

  for (const env of [shell, file]) {
    if ([env.VITE_APP_ENV, env.RELEASE_TARGET].some(value => value?.trim().toLowerCase() === 'production')) {
      throw new Refusal('This environment is marked as production.')
    }
  }

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Refusal('VITE_SUPABASE_URL is not a URL.')
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Refusal('VITE_SUPABASE_URL must be a plain origin.')
  }

  const claimed = claims(key)
  if (key.startsWith('sb_secret_') || (claimed && claimed.role !== 'anon')) {
    throw new Refusal('Use the publishable key. Load tests never take a secret key.')
  }
  const production = [...listed.projectRefs, ...listed.hosts,
    ...[shell, file].flatMap(env => [env.PRODUCTION_PROJECT_REF, env.PRODUCTION_ORIGIN])]
    .filter(value => value !== undefined && value.trim() !== '')
    .map(value => value!.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
  if (production.some(value => url.hostname.includes(value) || claimed?.ref === value)) {
    throw new Refusal('This is the production project.')
  }

  if (name === 'local') {
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Refusal('The local target must be a loopback address.')
    }
    // Another port could be a tunnel to a hosted project or a neighbour's stack.
    if (Number(url.port || 80) !== localPort) throw new Refusal(`The local target must use port ${localPort}.`)
    if (claimed?.ref !== undefined) throw new Refusal('This key belongs to a hosted project.')
    return { kind: 'local', origin: url.origin, key }
  }

  // Read from the shell only, so a copied .env.local can never open a hosted target.
  const staging = shell.STAGING_PROJECT_REF ?? ''
  const live = shell.PRODUCTION_PROJECT_REF ?? ''
  if (!refPattern.test(staging) || !refPattern.test(live) || staging === live) {
    throw new Refusal('Set STAGING_PROJECT_REF and a different PRODUCTION_PROJECT_REF in the shell.')
  }
  // The two variables are easy to swap. Only the tracked list says which project is production.
  if (!listed.projectRefs.length) {
    throw new Refusal('Staging stays closed until tests/load/production.json names the production project.')
  }
  if (!listed.projectRefs.includes(live)) {
    throw new Refusal('PRODUCTION_PROJECT_REF is not in tests/load/production.json. Check that the two references are not swapped.')
  }
  const origin = `https://${staging}.supabase.co`
  if (shell.LOAD_STAGING_ORIGIN !== origin) {
    throw new Refusal('Set LOAD_STAGING_ORIGIN in the shell to the origin of the staging project.')
  }
  if (url.origin !== origin) throw new Refusal('VITE_SUPABASE_URL is not the staging project.')
  if (claimed && claimed.ref !== staging) throw new Refusal('The API key belongs to another project.')
  return { kind: 'staging', origin, key }
}

/** A proxy taken from the environment would receive every request, loopback included, with its token. */
export function refuseProxy(env: Env, flags: readonly string[] = []) {
  const on = env.NODE_USE_ENV_PROXY !== undefined && !['', '0'].includes(env.NODE_USE_ENV_PROXY.trim())
  if (on || [...flags, env.NODE_OPTIONS ?? ''].some(flag => flag.includes('use-env-proxy'))) {
    throw new Refusal('Node would send requests through a proxy. Unset NODE_USE_ENV_PROXY and --use-env-proxy.')
  }
}

/** The database commands must reach the Docker engine of this computer. */
export function checkDockerHost(host: string) {
  if (!/^(unix|npipe):\/\/\S+$/.test(host.trim())) throw new Refusal('Docker points at another computer.')
}

const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')

/** A name such as localhost can be pointed elsewhere by a hosts file. */
export async function verifyAddress(target: Target,
  resolve = (host: string) => lookup(host, { all: true })): Promise<void> {
  if (target.kind !== 'local') return
  const host = new URL(target.origin).hostname.replace(/^\[|\]$/g, '')
  const addresses = await resolve(host)
  if (!addresses.length || !addresses.every(({ address, family }) =>
    loopback.check(address, family === 6 ? 'ipv6' : 'ipv4'))) {
    throw new Refusal('The local name does not resolve to this computer.')
  }
}

/** The only way out of the process during a run. Other origins and every redirect fail. */
export function guardFetch(target: Target, send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== target.origin) throw new Refusal('A request left the allowed target.')
    return send(input, { ...init, redirect: 'error' })
  }
}
