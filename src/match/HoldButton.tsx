import { useEffect, useRef, useState } from 'react'
import { createHold } from './hold'

/** A button that a pocket cannot press: it acts only after a steady press. */
export function HoldButton({ label, hint, className, durationMs, disabled = false, onComplete }: {
  label: string, hint: string, className?: string, durationMs?: number, disabled?: boolean, onComplete: () => void
}) {
  const [progress, setProgress] = useState(0)
  const pointer = useRef<number | null>(null)
  const complete = useRef(onComplete)
  const hold = useRef<ReturnType<typeof createHold>>(null)

  useEffect(() => {
    complete.current = onComplete
  }, [onComplete])

  useEffect(() => {
    const active = createHold({
      onProgress: setProgress, onComplete: () => complete.current(), ...(durationMs && { durationMs }),
    })
    hold.current = active
    // Lost visibility or focus must never leave a press running in a pocket.
    const cancel = () => { pointer.current = null; active.cancel() }
    document.addEventListener('visibilitychange', cancel)
    window.addEventListener('blur', cancel)
    return () => {
      cancel()
      document.removeEventListener('visibilitychange', cancel)
      window.removeEventListener('blur', cancel)
    }
  }, [durationMs])
  // A disabled button gets no release events.
  useEffect(() => { if (disabled) { pointer.current = null; hold.current?.cancel() } }, [disabled])

  function release(id?: number) {
    if (id !== undefined && id !== pointer.current) return
    pointer.current = null
    hold.current?.cancel()
  }

  return <button type="button" className={`pocket__hold ${className ?? ''}`} disabled={disabled}
    onPointerDown={event => {
      if (event.button !== 0 || pointer.current !== null) return
      pointer.current = event.pointerId
      hold.current?.start()
    }}
    onPointerUp={event => release(event.pointerId)}
    onPointerCancel={event => release(event.pointerId)}
    onPointerLeave={event => release(event.pointerId)}
    onPointerMove={event => {
      const box = event.currentTarget.getBoundingClientRect()
      if (event.clientX < box.left || event.clientX > box.right
        || event.clientY < box.top || event.clientY > box.bottom) release(event.pointerId)
    }}
    onContextMenu={event => event.preventDefault()}
    onKeyDown={event => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      if (!event.repeat) hold.current?.start()
    }}
    onKeyUp={event => {
      if (event.key === 'Enter' || event.key === ' ') release()
    }}
    onBlur={() => release()}>
    <span className="pocket__progress" style={{ transform: `scaleX(${progress})` }} aria-hidden="true" />
    <span className="pocket__hold-label">{label}</span>
    <small>{progress > 0 ? 'Keep holding…' : hint}</small>
  </button>
}
