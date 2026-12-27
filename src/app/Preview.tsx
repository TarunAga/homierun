import { useState } from 'react'
import { computeSchedule, defaultTiming } from '../contracts'
import park from './park.svg'

const { rounds, totalSeconds } = computeSchedule(defaultTiming)
function duration(seconds: number) {
  return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
}

export default function Preview() {
  const [index, selectRound] = useState(0)
  const round = rounds[index]!
  const next = rounds[index + 1]
  return <main className="preview">
    <header>
      <strong><i aria-hidden="true">↗</i> HomieRun</strong>
      <span>Game preview</span>
    </header>
    <div className="layout">
      <section>
        <p className="eyebrow">Outdoor tag &nbsp; / &nbsp; 3–20 players</p>
        <h1>Stay inside.<br /><em>Stay free.</em></h1>
        <p>Spread out for 30 seconds. Taggers stay secret until the first round ends. Then the circle shrinks.</p>
        <nav aria-label="Preview a round">
          {rounds.map((_, i) => <button key={i} aria-label={'Round ' + (i + 1)}
            aria-pressed={index === i} onClick={() => selectRound(i)}>0{i + 1}</button>)}
        </nav>
        <dl aria-live="polite">
          <div><dt>Round time</dt><dd>{duration(round.endSeconds - round.startSeconds)}</dd></div>
          <div><dt>Radius</dt><dd>{Number(round.radiusM.toFixed(1))} m</dd></div>
          <div><dt>Break after</dt><dd>{next ? round.breakSeconds + ' s' : 'Finish'}</dd></div>
        </dl>
      </section>
      <figure>
        <svg viewBox="0 0 440 440" role="img" aria-label={'Round ' + (index+1) + ' zone preview'}>
          <image href={park} width="440" height="440" />
          <circle cx="220" cy="220" r={round.radiusM * 0.84} fill="#a5fc6724" stroke="#b5ff65" strokeWidth="3" />
          {next && <circle cx="220" cy="220" r={next.radiusM * 0.84} fill="none" stroke="white" strokeWidth="2" strokeDasharray="6 6" />}
          <circle cx="220" cy="220" r="6" fill="#fff" stroke="#15332a" strokeWidth="3" />
        </svg>
        <figcaption><span>Current zone</span>{next && <span>Next zone</span>}</figcaption>
      </figure>
    </div>
    <footer>Default match <b>{duration(totalSeconds)} total</b></footer>
  </main>
}
