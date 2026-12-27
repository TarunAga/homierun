export interface GameConfig {
  url: string
  publishableKey: string
  /** Null for a local backend, which has no human check. */
  turnstileSiteKey: string | null
}
export type ConfigResult = { config: GameConfig } | { missing: string[] }
type PublicEnv = Partial<Record<
  'VITE_SUPABASE_URL' | 'VITE_SUPABASE_PUBLISHABLE_KEY' | 'VITE_TURNSTILE_SITE_KEY', string>>

const localHosts = ['localhost', '127.0.0.1', '[::1]']

function backendUrl(value = '') {
  try {
    const url = new URL(value)
    const local = localHosts.includes(url.hostname)
    return url.protocol === 'https:' || (local && url.protocol === 'http:') ? { url: value, local } : null
  } catch {
    return null
  }
}

/** A server key skips every access rule. Older ones are tokens that name their role. */
function isServerKey(key: string) {
  if (key.startsWith('sb_secret_')) return true
  try {
    const claims = JSON.parse(atob(key.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { role?: unknown }
    return claims.role === 'service_role'
  } catch {
    return false
  }
}

/** Names the public settings that are absent or unusable, so the page can say what to fix. */
export function readConfig(env: PublicEnv): ConfigResult {
  const backend = backendUrl(env.VITE_SUPABASE_URL)
  const key = env.VITE_SUPABASE_PUBLISHABLE_KEY
  const publishableKey = key && !isServerKey(key) ? key : null
  const turnstileSiteKey = env.VITE_TURNSTILE_SITE_KEY || null
  if (!backend || !publishableKey || (!backend.local && !turnstileSiteKey)) {
    return { missing: [
      ...(backend ? [] : ['VITE_SUPABASE_URL']),
      ...(publishableKey ? [] : ['VITE_SUPABASE_PUBLISHABLE_KEY']),
      // Hosted guest signup is refused without a human check.
      ...(backend && !backend.local && !turnstileSiteKey ? ['VITE_TURNSTILE_SITE_KEY'] : []),
    ] }
  }
  return { config: { url: backend.url, publishableKey, turnstileSiteKey: backend.local ? null : turnstileSiteKey } }
}
