import { lazy, Suspense } from 'react'
import type { ReactElement } from 'react'
import { Link, Route, Routes } from 'react-router'
import { MissingConfig, NotFound } from './messages'
import { Message } from './startup'

const LocationDiagnostics = import.meta.env.VITE_APP_ENV === 'staging'
  ? lazy(() => import('../location/LocationDiagnostics'))
  : null

// The offline round preview exists only in a build that has no game server to talk to.
const Preview = !import.meta.env.VITE_SUPABASE_URL
  && import.meta.env.VITE_APP_ENV !== 'production' && import.meta.env.VITE_APP_ENV !== 'staging'
  ? lazy(() => import('./Preview'))
  : null

const paths = {
  home: '/', join: '/join', lobby: '/lobby/:id', match: '/match/:id', results: '/results/:id',
} as const

type Screens = Partial<Record<keyof typeof paths, ReactElement>>

/** Without `screens` there is no game server, and every route explains that. */
export function AppRoutes({ screens = {}, missing = [] }: { screens?: Screens, missing?: string[] }) {
  const notConfigured = <Message title="HomieRun">
    <MissingConfig names={missing} />
    {Preview && <Link to="/">Explore the rounds</Link>}
  </Message>
  const home = Preview ? <>
    <Suspense fallback={<p role="status">Loading…</p>}><Preview /></Suspense>
    <aside><MissingConfig names={missing} /></aside>
  </> : notConfigured
  return <Routes>
    {Object.entries(paths).map(([key, path]) =>
      <Route key={key} path={path}
        element={screens[key as keyof Screens] ?? (key === 'home' ? home : notConfigured)} />)}
    {LocationDiagnostics && <Route path="/diagnostics/location" element={
      <Suspense fallback={<p role="status">Loading…</p>}><LocationDiagnostics /></Suspense>
    } />}
    <Route path="*" element={screens.home ? <NotFound /> : notConfigured} />
  </Routes>
}
