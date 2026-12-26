import { Component, type ReactNode } from 'react'
import { BrowserRouter } from 'react-router'
import { readConfig } from './config'
import { createGame } from './game'
import { Crashed } from './messages'
import { AppRoutes } from './routes'
import { gameScreens } from './screens'

class CrashBoundary extends Component<{ children: ReactNode }, { crashed: boolean }> {
  override state = { crashed: false }
  static getDerivedStateFromError() { return { crashed: true } }
  // Unmounting the screens has already stopped the GPS watch and the sync loop.
  override render() { return this.state.crashed ? <Crashed /> : this.props.children }
}

const result = readConfig({
  VITE_SUPABASE_URL: import.meta.env.VITE_SUPABASE_URL,
  VITE_SUPABASE_PUBLISHABLE_KEY: import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY,
  VITE_TURNSTILE_SITE_KEY: import.meta.env.VITE_TURNSTILE_SITE_KEY,
})
// Outside React, so no render can create a second session, sync loop or GPS watch.
const routes = 'config' in result
  ? { screens: gameScreens(createGame(result.config)) } : { missing: result.missing }

export default function App() {
  return <CrashBoundary><BrowserRouter><AppRoutes {...routes} /></BrowserRouter></CrashBoundary>
}
