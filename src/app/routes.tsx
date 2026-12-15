import type { ReactElement } from 'react'
import { Link, Route, Routes } from 'react-router'
import { Preview } from './Preview'

const paths = {
  home: '/', join: '/join', lobby: '/lobby/:id', match: '/match/:id', results: '/results/:id',
} as const

// W07 and W08 supply the screens. W11 injects connected elements here.
type Screens = Partial<Record<keyof typeof paths, ReactElement>>
export function AppRoutes({ screens = {} }: { screens?: Screens }) {
  const fallback = <main className="fallback">
    <h1>HomieRun</h1>
    <p>Live games aren’t available in this preview.</p>
    <Link to="/">Explore the rounds</Link>
  </main>
  return <Routes>
    {Object.entries({ ...paths }).map(([key, path]) =>
      <Route key={key} path={path}
        element={screens[key as keyof Screens] ?? (key === 'home' ? <Preview /> : fallback)} />)}
    <Route path="*" element={fallback} />
  </Routes>
}
