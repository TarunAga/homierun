import { StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { captureInvite } from '../lobby/invite'
import { LoadFailed, Unsupported } from './startup'
import { unsupportedReason } from './support'
import './style.css'

// First of all, so the invite never stays in the address bar, the history or a later request.
// Usually public/start.js has already removed it and kept it in memory for this call.
captureInvite()

const root = createRoot(document.getElementById('root')!)
const show = (page: ReactNode) => root.render(<StrictMode>{page}</StrictMode>)

// The game needs browser features that it uses while loading, so check before importing it.
const unsupported = unsupportedReason()
if (unsupported) show(<Unsupported reason={unsupported} />)
else import('./App').then(({ default: App }) => show(<App />), () => show(<LoadFailed />))
