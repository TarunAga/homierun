import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { pathToFileURL } from 'node:url'
import { releaseConfig } from './release-config.mjs'

async function request(url, headers) {
  // Fetch rewrites Sec-Fetch-Mode to cors. The raw request preserves navigate.
  const get = url.protocol === 'https:' ? httpsGet : httpGet
  const response = await new Promise((resolve, reject) => {
    get(url, { headers, signal: AbortSignal.timeout(15_000) }, resolve).on('error', reject)
  })
  if (response.statusCode !== 200) {
    response.resume()
    assert.equal(response.statusCode, 200, `Unexpected status for ${url.pathname}`)
  }
  const chunks = []
  for await (const chunk of response) chunks.push(chunk)
  return new Response(Buffer.concat(chunks), { headers: response.headers })
}

export async function smoke(origin, expected, otherRef) {
  const manifestResponse = await request(new URL('/release.json', origin))
  assert.match(manifestResponse.headers.get('content-type') ?? '', /^application\/json/)
  assert.equal(manifestResponse.headers.get('cache-control'), 'no-store')
  const manifest = await manifestResponse.json()
  for (const [field, value] of Object.entries(expected)) {
    assert.equal(manifest[field], value, `Release field mismatch: ${field}`)
  }

  // Cloudflare's SPA fallback uses the browser's navigation request header.
  const result = await request(new URL('/join', origin), {
    'Sec-Fetch-Mode': 'navigate', Accept: 'text/html',
  })
  const headers = result.headers
  assert.match(headers.get('content-type') ?? '', /^text\/html/)
  assert.equal(headers.get('cache-control'), 'no-cache')
  assert.equal(headers.get('referrer-policy'), 'strict-origin-when-cross-origin')
  assert.equal(headers.get('x-frame-options'), 'DENY')
  assert.equal(headers.get('x-content-type-options'), 'nosniff')
  assert.match(headers.get('strict-transport-security') ?? '', /^max-age=31536000$/)
  assert.match(headers.get('permissions-policy') ?? '', /geolocation=\(self\)/)
  const csp = headers.get('content-security-policy') ?? ''
  assert.ok(csp.startsWith("default-src 'none';"), 'CSP default source must be restricted.')
  assert.ok(csp.includes("frame-ancestors 'none'"), 'CSP must prevent framing.')
  assert.ok(csp.includes(`https://${expected.supabaseProjectRef}.supabase.co`), 'CSP omitted this Supabase origin.')
  assert.ok(!csp.includes(otherRef), 'CSP contains the other release target.')
  assert.ok(csp.includes('https://api.maptiler.com'), 'CSP omitted MapTiler.')
  assert.ok(csp.includes('https://challenges.cloudflare.com'), 'CSP omitted Turnstile.')

  const html = await result.text()
  assert.match(html, /<div id="root">/)
  const assets = Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+-[\w-]+\.(?:css|js))"/g), match => match[1])
  assert.ok(assets.some(asset => asset.endsWith('.js')), 'Expected a hashed JS entry point.')
  // A missing file would come back as the page itself.
  assert.match(html, /<script src="\/start\.js">/)
  const first = await request(new URL('/start.js', origin))
  assert.match(first.headers.get('content-type') ?? '', /javascript/)
  assert.equal(first.headers.get('cache-control'), 'no-cache')
  await first.arrayBuffer()
  for (const asset of assets) {
    const response = await request(new URL(asset, origin))
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    const type = response.headers.get('content-type') ?? ''
    assert.match(type, asset.endsWith('.js') ? /javascript/ : /^text\/css/)
    await response.arrayBuffer()
  }
  console.log(`Smoke passed for ${expected.target} at ${manifest.commit}.`)
  return manifest
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const config = releaseConfig(process.env)
  const expected = {
    target: config.target,
    worker: config.active.worker,
    supabaseProjectRef: config.active.ref,
  }
  const commit = process.argv[2]
  if (commit && !/^[a-f0-9]{40}$/.test(commit)) throw new Error('Use the full expected commit SHA.')
  if (commit) expected.commit = commit
  if (process.argv[3] === '--built') {
    const built = JSON.parse(await readFile('dist/release.json', 'utf8'))
    assert.equal(built.commit, commit)
    Object.assign(expected, built)
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      await smoke(config.active.origin, expected, config.other.ref)
      break
    } catch (error) {
      if (attempt === 5) throw error
      await new Promise(resolve => setTimeout(resolve, 4000))
    }
  }
}
