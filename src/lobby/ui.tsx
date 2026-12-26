import { useEffect, useId, useLayoutEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react'
import './style.css'

export function Screen({ title, children }: { title: string, children: ReactNode }) {
  return <main className="lobby-ui">
    <p className="lobby-brand">HomieRun</p>
    <h1>{title}</h1>
    {children}
  </main>
}

/** The region stays mounted so screen readers announce text placed into it. */
export function Alert({ children }: { children?: ReactNode }) {
  return <div role="alert" className="lobby-alert">{children && <p>{children}</p>}</div>
}

export function Field({ label, error, hint, ...input }:
  { label: string, error?: string | undefined, hint?: string | undefined } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId()
  return <div className="lobby-field">
    <label htmlFor={id}>{label}</label>
    <input id={id} {...input} aria-invalid={error ? true : undefined}
      aria-describedby={[error && id + 'e', hint && id + 'h'].filter(Boolean).join(' ') || undefined} />
    {hint && <small id={id + 'h'}>{hint}</small>}
    {error && <span className="lobby-error" id={id + 'e'}>{error}</span>}
  </div>
}

export function ConfirmButton({ label, question, confirm, disabled, onConfirm }: {
  label: string, question: string, confirm: string, disabled?: boolean, onConfirm: () => void
}) {
  const [asking, setAsking] = useState(false)
  if (!asking) return <button type="button" disabled={disabled} onClick={() => setAsking(true)}>{label}</button>
  return <div className="lobby-confirm" role="group" aria-label={question}>
    <span>{question}</span>
    <button type="button" autoFocus onClick={() => setAsking(false)}>Go back</button>
    <button type="button" className="lobby-danger" disabled={disabled}
      onClick={() => { setAsking(false); onConfirm() }}>{confirm}</button>
  </div>
}

export function useNow(running: boolean) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [running])
  return now
}

/** False once the screen is gone, so a late reply cannot pull the player back. */
export function useMounted() {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  return mounted
}

/**
 * For a button that is disabled while its own request runs, which drops focus to the page. Gives focus back
 * once the button is enabled again, unless the player has moved on.
 */
export function useFocusReturn(disabled: boolean) {
  const button = useRef<HTMLButtonElement>(null)
  const lost = useRef(false)
  useLayoutEffect(() => {
    if (disabled) lost.current = document.activeElement === button.current
    else if (lost.current) {
      lost.current = false
      if (!document.activeElement || document.activeElement === document.body) button.current?.focus()
    }
  }, [disabled])
  return button
}

/** Honors retryAfterMs: `waiting` stays true until the server's delay has passed. */
export function useCooldown() {
  const [until, setUntil] = useState(0)
  const now = useNow(until > 0)
  return {
    waiting: now < until,
    start(retryAfterMs: number | undefined) {
      if (retryAfterMs) setUntil(Date.now() + retryAfterMs)
    },
  }
}
