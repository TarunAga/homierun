import type { ReactNode } from 'react'

// Shown when the game itself cannot run, so this file imports none of it.
export function Message({ title, children }: { title: string, children: ReactNode }) {
  return <main className="message">
    <p className="eyebrow">HomieRun</p>
    <h1>{title}</h1>
    {children}
  </main>
}

export function Reload() {
  return <button type="button" onClick={() => window.location.reload()}>Reload</button>
}

export function Unsupported({ reason }: { reason: 'insecure' | 'outdated' }) {
  return reason === 'insecure'
    ? <Message title="Open HomieRun over HTTPS">
      <p>Browsers share location only with secure pages. Ask the leader for a link that starts with https://.</p>
    </Message>
    : <Message title="Update your browser">
      <p>This browser is missing features the game needs. Update it, or open the link in a current version of Safari
        or Chrome.</p>
    </Message>
}

export function LoadFailed() {
  return <Message title="HomieRun didn’t load">
    <p>Check your connection, then reload. If you came from an invite, open it again.</p>
    <Reload />
  </Message>
}
