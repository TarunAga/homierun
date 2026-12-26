import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import tracked from './production.json'
import { checkDockerHost, chooseTarget, guardFetch, refuseProxy, Refusal, verifyAddress, type Target, type TargetInput } from './target'

const staging = 'stagingaaaaaaaaaaaaa'
const production = 'productionbbbbbbbbbb'
const jwt = (body: object) => ['{}', JSON.stringify(body), 'x']
  .map(part => Buffer.from(part).toString('base64url')).join('.')

const local = { VITE_SUPABASE_URL: 'http://127.0.0.1:60421', VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_local' }
const hosted = {
  VITE_SUPABASE_URL: `https://${staging}.supabase.co`, VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_staging',
  STAGING_PROJECT_REF: staging, PRODUCTION_PROJECT_REF: production, LOAD_STAGING_ORIGIN: `https://${staging}.supabase.co`,
}
const choose = (input: Partial<TargetInput>) =>
  chooseTarget({ name: 'local', shell: {}, file: local, localPort: 60421,
    production: { projectRefs: [production], hosts: ['play.example.com'] }, ...input })

describe('allowed targets', () => {
  it.each(['http://127.0.0.1:60421', 'http://localhost:60421', 'http://[::1]:60421/'])('accepts %s', url => {
    expect(choose({ file: { ...local, VITE_SUPABASE_URL: url } }).kind).toBe('local')
  })
  it('accepts the local anonymous key', () => {
    expect(choose({ file: { ...local, VITE_SUPABASE_PUBLISHABLE_KEY: jwt({ role: 'anon', iss: 'supabase-demo' }) } }).kind)
      .toBe('local')
  })
  it('accepts a staging project named in the shell', () => {
    expect(choose({ name: 'staging', shell: hosted, file: {} }))
      .toEqual({ kind: 'staging', origin: hosted.VITE_SUPABASE_URL, key: 'sb_publishable_staging' })
  })
})

describe('refused targets', () => {
  it.each([
    ['a hosted project', 'https://abcdefghijklmnopqrst.supabase.co'],
    ['the production project', `https://${production}.supabase.co`],
    ['another port, such as a tunnel', 'http://127.0.0.1:54321'],
    ['no port', 'http://127.0.0.1'],
    ['a name that resolves to loopback', 'http://127.0.0.1.nip.io:60421'],
    ['a name that starts like loopback', 'http://localhost.example.com:60421'],
    ['every interface', 'http://0.0.0.0:60421'],
    ['a neighbour on the network', 'http://192.168.1.20:60421'],
    ['TLS on loopback', 'https://127.0.0.1:60421'],
    ['credentials in the address', 'http://user:pass@127.0.0.1:60421'],
    ['a disguised host', 'http://127.0.0.1:60421@example.com'],
    ['a path', 'http://127.0.0.1:60421/proxy'],
    ['text that is no address', 'production'],
  ])('refuses %s', (_, url) => {
    expect(() => choose({ file: { ...local, VITE_SUPABASE_URL: url } })).toThrow(Refusal)
    expect(() => choose({ shell: { VITE_SUPABASE_URL: url } })).toThrow(Refusal)
  })

  it.each(['production', 'prod', 'Local', '', 'staging '])('refuses the target name "%s"', name => {
    expect(() => choose({ name, shell: hosted })).toThrow(Refusal)
  })

  it.each([
    ['a secret key', 'sb_secret_abc'],
    ['a service key', jwt({ role: 'service_role' })],
    ['a hosted key', jwt({ role: 'anon', ref: staging })],
    ['a production key', jwt({ role: 'anon', ref: production })],
    ['a damaged key', 'a.%%%.c'],
  ])('refuses %s on the local target', (_, key) => {
    expect(() => choose({ file: { ...local, VITE_SUPABASE_PUBLISHABLE_KEY: key }, shell: { PRODUCTION_PROJECT_REF: production } }))
      .toThrow(Refusal)
  })

  it('refuses an environment marked as production, in the shell or in the file', () => {
    for (const mark of [{ VITE_APP_ENV: 'production' }, { RELEASE_TARGET: 'Production ' }]) {
      expect(() => choose({ shell: mark })).toThrow(Refusal)
      expect(() => choose({ file: { ...local, ...mark } })).toThrow(Refusal)
      expect(() => choose({ name: 'staging', shell: hosted, file: mark })).toThrow(Refusal)
    }
  })

  it('cannot be opened for staging by a copied environment file', () => {
    expect(() => choose({ name: 'staging', shell: {}, file: hosted })).toThrow(Refusal)
    expect(() => choose({ file: hosted })).toThrow(Refusal)
  })

  it.each([
    ['no named origin', { LOAD_STAGING_ORIGIN: undefined }],
    ['another named origin', { LOAD_STAGING_ORIGIN: 'https://example.com' }],
    ['no production project to exclude', { PRODUCTION_PROJECT_REF: undefined }],
    ['staging and production being one project', { PRODUCTION_PROJECT_REF: staging }],
    ['a production address', { VITE_SUPABASE_URL: `https://${production}.supabase.co` }],
    ['a production address named as staging',
      { VITE_SUPABASE_URL: `https://${production}.supabase.co`, LOAD_STAGING_ORIGIN: `https://${production}.supabase.co` }],
    ['a custom domain', { VITE_SUPABASE_URL: 'https://api.example.com' }],
    ['plain HTTP', { VITE_SUPABASE_URL: `http://${staging}.supabase.co` }],
    ['the key of another project', { VITE_SUPABASE_PUBLISHABLE_KEY: jwt({ role: 'anon', ref: production }) }],
  ])('refuses staging with %s', (_, change) => {
    expect(() => choose({ name: 'staging', shell: { ...hosted, ...change }, file: {} })).toThrow(Refusal)
  })

  it('keeps staging closed while production is unknown', () => {
    expect(() => choose({ name: 'staging', shell: hosted, file: {}, production: { projectRefs: [], hosts: [] } })).toThrow(Refusal)
    // Holds for the tracked file until it names the real project.
    if (!tracked.projectRefs.length) {
      expect(() => chooseTarget({ name: 'staging', shell: hosted, file: {}, localPort: 60421 })).toThrow('production.json')
    }
  })

  it('refuses swapped references', () => {
    const swapped = { ...hosted, STAGING_PROJECT_REF: production, PRODUCTION_PROJECT_REF: staging,
      LOAD_STAGING_ORIGIN: `https://${production}.supabase.co`, VITE_SUPABASE_URL: `https://${production}.supabase.co` }
    expect(() => choose({ name: 'staging', shell: swapped, file: {} })).toThrow(Refusal)
    // The same mistake with an address that was right.
    expect(() => choose({ name: 'staging', shell: { ...hosted, PRODUCTION_PROJECT_REF: 'anotherccccccccccccc' }, file: {} }))
      .toThrow(Refusal)
  })

  it('refuses a proxy from the environment', () => {
    expect(() => refuseProxy({})).not.toThrow()
    expect(() => refuseProxy({ NODE_USE_ENV_PROXY: '0', HTTP_PROXY: 'http://example.com' })).not.toThrow()
    expect(() => refuseProxy({ NODE_USE_ENV_PROXY: '1' })).toThrow(Refusal)
    expect(() => refuseProxy({ NODE_OPTIONS: '--use-env-proxy' })).toThrow(Refusal)
    expect(() => refuseProxy({}, ['--use-env-proxy'])).toThrow(Refusal)
  })

  it('refuses the Docker engine of another computer', () => {
    for (const host of ['unix:///var/run/docker.sock', 'npipe:////./pipe/dockerDesktopLinuxEngine\n']) {
      expect(() => checkDockerHost(host)).not.toThrow()
    }
    for (const host of ['', 'tcp://10.0.0.5:2375', 'ssh://user@example.com', 'https://example.com', 'tcp://127.0.0.1:2375']) {
      expect(() => checkDockerHost(host)).toThrow(Refusal)
    }
  })

  it('refuses a local name that points at another computer', async () => {
    const target: Target = { kind: 'local', origin: 'http://localhost:60421', key: 'k' }
    await expect(verifyAddress(target, async () => [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]))
      .resolves.toBeUndefined()
    for (const addresses of [[], [{ address: '203.0.113.7', family: 4 }],
      [{ address: '127.0.0.1', family: 4 }, { address: '203.0.113.7', family: 4 }]]) {
      await expect(verifyAddress(target, async () => addresses)).rejects.toThrow(Refusal)
    }
  })
})

describe('requests during a run', () => {
  const servers: Server[] = []
  afterEach(() => { for (const server of servers.splice(0)) server.close() })
  async function serve(handler: Parameters<typeof createServer>[1]) {
    const server = createServer(handler)
    servers.push(server)
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it('never follows a redirect, even when the caller asks for it', async () => {
    let reached = 0
    const elsewhere = await serve((_, response) => { reached++; response.end('{}') })
    const origin = await serve((_, response) => response.writeHead(307, { Location: elsewhere }).end())
    const send = guardFetch({ kind: 'local', origin, key: 'k' }, fetch)
    await expect(send(origin + '/rest/v1/rpc/sync_v1', { method: 'POST', redirect: 'follow' })).rejects.toThrow()
    expect(reached).toBe(0)
  })

  it('never leaves the target', async () => {
    let sent = 0
    const send = guardFetch({ kind: 'local', origin: 'http://127.0.0.1:60421', key: 'k' },
      async () => { sent++; return new Response('{}') })
    for (const url of ['https://example.com/', 'http://127.0.0.1:60422/', 'http://127.0.0.1:60421@example.com/']) {
      await expect(send(url)).rejects.toThrow(Refusal)
      await expect(send(new Request(new URL(url).href.replace('127.0.0.1:60421@', '')))).rejects.toThrow(Refusal)
    }
    expect(sent).toBe(0)
    await send('http://127.0.0.1:60421/rest/v1/rpc/sync_v1')
    expect(sent).toBe(1)
  })
})
