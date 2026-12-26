import { Link } from 'react-router'
import { Message, Reload } from './startup'

export function NotFound() {
  return <Message title="Page not found">
    <p>This link doesn’t lead to a game. Check it, or ask the leader for a new invite.</p>
    <p><Link to="/">Back to home</Link></p>
  </Message>
}

export function MissingConfig({ names }: { names: string[] }) {
  return <>
    <p>This copy of HomieRun isn’t connected to a game server, so nobody can create or join a game here.</p>
    {names.length > 0 && <p>If you run this site, set {names.join(' and ')} and build it again.</p>}
  </>
}

export function Crashed() {
  return <Message title="Something went wrong">
    <p>HomieRun stopped unexpectedly, and location sharing on this page has ended. Reload to return to your game.</p>
    <Reload />
  </Message>
}
