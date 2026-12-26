// One unattended load run: safety checks, guests, stages, results, cleanup.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { parseEnv } from 'node:util'
import { judge, predictRefusals, type Check, type StageFacts } from './budget'
import { conclude, configDiffers, provisionalReasons, unmeasured } from './conclusion'
import { Database, lockSampleMs } from './database'
import { attempt, Results } from './files'
import { applyPressure, playGame, settings, type GameResult, type GameSettings } from './game'
import { refresh, signUp, type Guest } from './guests'
import type { GameLedger } from './ledger'
import { percentiles, summarize, type RequestRecord } from './metrics'
import { createWire, networkDelayMs, pause, Phone, seeded, ServerClock, until, type World } from './phone'
import { chooseTarget, guardFetch, refuseProxy, Refusal, verifyAddress } from './target'

interface Stage {
  name: string
  lobbies: number
  players: number
  minMinutes: number
  /** All lobbies start this one together, so their deadlines coincide. */
  first: GameSettings
  /** Then each lobby plays on by itself in this order until the time is up. */
  then: GameSettings[]
}

const defaultGame = settings(200, 15, 25, 1, 30, [300, 240, 180, 120, 60])
const threeRounds = settings(150, 10, 20, 2, 15, [60, 45, 30])
const twoRounds = settings(100, 5, 15, 1, 15, [30, 30])
const oneRound = settings(120, 10, 15, 3, 20, [45])

export const modes: Record<string, (lobbies: number) => Stage[]> = {
  smoke: () => [{ name: 'smoke, 2 small lobbies', lobbies: 2, players: 6, minMinutes: 1, first: twoRounds, then: [] }],
  trial: lobbies => [{
    name: `trial, ${lobbies} full`, lobbies, players: 20, minMinutes: 2, first: twoRounds, then: [oneRound],
  }],
  full: lobbies => [
    { name: '1 full lobby', lobbies: 1, players: 20, minMinutes: 5, first: threeRounds, then: [twoRounds, threeRounds] },
    { name: `${lobbies} full lobbies`, lobbies, players: 20, minMinutes: 30, first: defaultGame,
      then: [threeRounds, oneRound, twoRounds] },
  ],
}

export interface Options { mode: string; target: string; seed: number; lobbies: number }

export function readOptions(args: readonly string[]): Options {
  const options = { mode: '', target: 'local', seed: 1, lobbies: 5 }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--target') options.target = args[++i] ?? ''
    else if (arg === '--seed') options.seed = Number(args[++i])
    else if (arg === '--lobbies') options.lobbies = Number(args[++i])
    else if (!arg.startsWith('-') && !options.mode) options.mode = arg
    else throw new Refusal(`Unknown option ${arg}.`)
  }
  if (!Object.hasOwn(modes, options.mode)) throw new Refusal(`Choose a mode: ${Object.keys(modes).join(', ')}.`)
  if (!Number.isInteger(options.seed) || options.seed < 0) throw new Refusal('The seed must be a whole number.')
  if (!Number.isInteger(options.lobbies) || options.lobbies < 1 || options.lobbies > 20) {
    throw new Refusal('Use 1 to 20 lobbies.')
  }
  return options
}

const root = new URL('../../', import.meta.url)

function read(name: string) {
  try { return readFileSync(new URL(name, root), 'utf8') } catch { return '' }
}

function git(...args: string[]) {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim() } catch { return 'unknown' }
}

/** Share of all processors in use, measured between two calls. */
function processorMeter() {
  const total = () => cpus().reduce((sum, { times }) => {
    const all = times.user + times.nice + times.sys + times.idle + times.irq
    return { all: sum.all + all, idle: sum.idle + times.idle }
  }, { all: 0, idle: 0 })
  let last = total()
  return () => {
    const now = total()
    const share = 100 * (1 - (now.idle - last.idle) / Math.max(1, now.all - last.all))
    last = now
    return Math.round(share * 10) / 10
  }
}

export async function main(args: readonly string[]): Promise<number> {
  const options = readOptions(args)
  refuseProxy(process.env, process.execArgv)
  const config = read('supabase/config.toml')
  const project = /^project_id = "([\w-]+)"/m.exec(config)?.[1] ?? ''
  const localPort = Number(/^\[api\][^[]*?^port = (\d+)/ms.exec(config)?.[1])
  const target = chooseTarget({ name: options.target, shell: process.env, file: parseEnv(read('.env.local')), localPort })
  await verifyAddress(target)
  const db = target.kind === 'local' ? new Database(project) : null
  await db?.confirm(localPort)
  // Before anything is read, written or removed.
  let loseClaim = (text: string) => { void text }
  await db?.claim(text => loseClaim(text))

  const stages = modes[options.mode]!(options.lobbies)
  const log = (text: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`)
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const files = new Results(root)
  const name = `${stamp}-${options.mode}`

  // The run has the machine to itself only if nobody else is busy before it starts.
  const meter = processorMeter()
  await pause(5000)
  const busyBefore = meter()

  const changes = git('status', '--porcelain')
  const marked = git('ls-files', '-v').split('\n').filter(line => /^[Sa-z] /.test(line)).map(line => line.slice(2))
  const hidden = marked.filter(file => file === 'supabase/config.toml'
    ? configDiffers(git('show', `HEAD:${file}`), read(file)) : git('show', `HEAD:${file}`) !== read(file).trim())
  const reasons = provisionalReasons({ mode: options.mode, busyPercent: busyBefore, changes, hidden })

  const report = {
    kind: 'homierun-load', version: 2,
    /** A provisional run is never evidence. */
    provisional: reasons.length > 0,
    reasons,
    outcome: 'missed' as string,
    /** Parts of T12 that this run cannot show, whatever the outcome. */
    unmeasured,
    complete: false,
    startedAt: new Date().toISOString(),
    endedAt: '',
    command: `npm run test:load -- ${args.join(' ')}`,
    seed: options.seed,
    commit: git('rev-parse', 'HEAD'),
    cleanTree: changes === '',
    /** Files whose local changes git status hides. */
    skipWorktree: marked,
    environment: {
      target: target.kind, node: process.version, platform: `${process.platform} ${process.arch}`,
      processor: cpus()[0]?.model.trim(), processors: cpus().length,
      busyBeforePercent: busyBefore,
      supabaseCli: (JSON.parse(read('package.json')) as { devDependencies: Record<string, string> }).devDependencies.supabase,
      postgres: await db?.query('show server_version;') ?? null,
      note: 'Phones, gateway and database share one computer.',
    },
    simulatedNetworkDelayMs: networkDelayMs,
    stages: [] as object[],
    /** Replaced once a minute, so that a killed run still leaves its numbers. */
    unfinishedStage: null as object | null,
    checks: [] as Check[],
    problems: [] as string[],
    cleanup: 'not run' as string,
  }
  const save = () => files.save(name, report, describe(report))

  const problems = new Map<string, number>()
  const problem = (text: string) => {
    if (!problems.has(text)) log(`Problem: ${text}`)
    problems.set(text, (problems.get(text) ?? 0) + 1)
    report.problems = [...problems].map(([name, count]) => count > 1 ? `${name} (${count} times)` : name)
  }
  loseClaim = problem
  let violations = 0
  /** The game broke one of its own rules, as opposed to trouble with the run. Either one fails the run. */
  const violation = (text: string) => {
    violations++
    problem(text)
  }
  let requests: RequestRecord[] = []
  let checkMs = 0
  const world: World = {
    target, clock: new ServerClock(), random: seeded(options.seed), stage: 'setup',
    record: request => { requests.push(request) },
    checked: ms => { checkMs += ms },
    violation,
    renew: guest => refresh(target, guest),
  }

  const guests: Guest[] = []
  const lobbies: string[] = []
  const phones: Phone[] = []
  // What a killed run leaves behind, so that the next one can tidy up. IDs and the match limit only.
  const old = files.recall(project)
  const before = old.admission ?? await db?.admission()
  const journal = () => files.remember({
    project, guests: [...old.guests ?? [], ...guests.map(({ id }) => id)],
    lobbies: [...old.lobbies ?? [], ...lobbies], ...(before ? { admission: before } : {}),
  })
  let stopping = false
  let interrupts = 0
  const interrupt = () => {
    stopping = true
    problem('The run was stopped early')
    if (++interrupts > 2) process.exit(130)
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  // A stray failure must not end an unattended run. It counts as a problem instead.
  const stray = (error: unknown) => problem(`Unexpected: ${error instanceof Error ? error.message : 'failure'}`)
  process.on('unhandledRejection', stray)
  process.on('uncaughtException', stray)

  globalThis.fetch = createWire(world, () => phones, guardFetch(target, globalThis.fetch))
  // The sync loop asks the page whether it is visible. These phones always are.
  Object.assign(globalThis, { document: { hidden: false, addEventListener() {}, removeEventListener() {} } })

  save()
  try {
    if (db) {
      if (old.guests?.length) {
        await db.remove(old.guests, old.lobbies ?? [])
        log(`Removed ${old.guests.length} guests that an earlier run left behind.`)
        old.guests = old.lobbies = []
      }
      journal()
    }
    const needed = Math.max(...stages.map(stage => stage.lobbies * stage.players)) + 3
    log(`Creating ${needed} synthetic guests on the ${target.kind} target.`)
    while (guests.length < needed && !stopping) {
      const batch = Array.from({ length: guests.length ? Math.min(4, needed - guests.length) : 1 },
        () => signUp(target, process.env.LOAD_CAPTCHA_TOKEN).then(guest => { guests.push(guest) }))
      const failed = (await Promise.allSettled(batch)).find(({ status }) => status === 'rejected')
      journal()
      if (failed) throw (failed as PromiseRejectedResult).reason
      if (db && guests.length === 1 && !await db.knows(guests[0]!.id)) {
        throw new Refusal('The first guest is not in the local database, so the address leads somewhere else.')
      }
    }
    const extra = guests.slice(-3).map((guest, i) => new Phone(needed - 3 + i, guest, world, 'pressure'))
    phones.push(...guests.slice(0, -3).map((guest, index) => new Phone(index, guest, world)), ...extra)
    await db?.startSampling(problem)

    for (const stage of stages) {
      if (stopping) break
      log(`${stage.name}: starting, at least ${stage.minMinutes} min.`)
      const { facts, details } = await playStage(stage, extra)
      report.stages.push(details)
      // Only now is there something better on disk.
      report.unfinishedStage = null
      report.checks.push(...judge(facts))
      save()
      for (const check of judge(facts)) {
        if (check.status !== 'met') log(`${check.status}: ${check.measure}, ${check.observed} (${check.target})`)
      }
    }
    report.complete = !stopping && report.stages.length === stages.length
  } catch (error) {
    problem(error instanceof Error ? error.message : 'The run failed')
  } finally {
    // An interrupted task may still try to send. Nothing leaves the process from here on.
    globalThis.fetch = async () => { throw new Refusal('The run is over.') }
    if (db) {
      await db.stop()
      report.cleanup = await tidy(db)
      db.release()
    } else {
      report.cleanup = 'No database access. Lobbies end by themselves and the hourly job deletes idle guests after 24 hours.'
    }
    process.off('SIGINT', interrupt).off('SIGTERM', interrupt)
  }

  const { outcome, code } = conclude({
    mode: options.mode, checks: report.checks, complete: report.complete, problems: problems.size, reasons,
  })
  report.outcome = outcome
  report.endedAt = new Date().toISOString()
  save()
  console.log(`\n${describe(report)}\nResults: tests/load/results/${name}.json`)
  return code

  const optional = <T>(what: string, ask: () => Promise<T>) => attempt(what, ask, problem)

  async function tidy(db: Database) {
    try {
      if (before) await db.setAdmission(before.open, before.max)
      if (await db.remove(guests.map(({ id }) => id), lobbies)) throw new Error('guests remain')
      files.forget()
      return `Removed ${guests.length} guests and ${lobbies.length} lobbies, and restored the match limit.`
    } catch (error) {
      problem('Cleanup failed')
      return `Failed: ${(error as Error).message}. The next run tries again.`
    }
  }

  async function playStage(stage: Stage, extra: Phone[]) {
    world.stage = stage.name
    requests = []
    checkMs = 0
    const early = violations
    const delay = monitorEventLoopDelay({ resolution: 10 })
    const from = await db?.now() ?? 0
    if (db) await db.setAdmission(true, stage.lobbies)
    const statementsBefore = await optional('Statement times', async () => db?.statements('sync_v1'))
    const healthBefore = await optional('Health', async () => db?.health())
    const since = Date.now() / 1000
    const alerts = new Set<string>()
    const watch = setInterval(() => {
      db?.health().then(health => { for (const alert of health.alerts) alerts.add(alert) }, () => problem('Health was not readable'))
      report.unfinishedStage = { name: stage.name, gamesFinished: results.length, ...summarize({
        requests, propagation: results.flatMap(({ propagation }) => propagation),
        // Lock waits are evaluated only at the end of a stage.
        sampling: null, lockSampleMs, minutes: elapsed(), matches: results.length, players: stage.players, brief: true,
      }) }
      save()
    }, 60_000)
    const own = process.cpuUsage()
    meter()

    const results: GameResult[] = []
    const mine: string[] = []
    const track = (id: string) => { mine.push(id); lobbies.push(id); journal() }
    const teams = Array.from({ length: stage.lobbies }, (_, i) => phones.slice(i * stage.players, (i + 1) * stage.players))
    let ready = 0
    let settled = 0
    let dropped: Phone[] = []
    const running: GameLedger[] = []
    let failedGames = 0
    let predictedRefusals = 0
    let reconnected = false
    let wave: Promise<void> | undefined
    let pressure: Awaited<ReturnType<typeof applyPressure>> | undefined
    const started = performance.now()
    const elapsed = () => (performance.now() - started) / 60_000

    /** A tenth of all phones lose their connection together and come back in one wave. */
    async function dropOut(roundOneEndsAt: number, roundMs: number) {
      await pause(roundOneEndsAt - roundMs * 0.55 - world.clock.at())
      dropped = teams.flatMap(team => team.slice(-Math.max(1, Math.round(team.length / 10))))
      for (const phone of dropped) phone.goOffline()
      await pause(Math.min(20_000, roundMs * 0.4))
      const back = world.clock.at()
      for (const phone of dropped) phone.goOnline()
      await pause(6000)
      reconnected = dropped.every(phone => phone.answeredAt > back)
      if (!reconnected && !stopping) violation('A phone did not recover after the reconnect wave')
    }

    delay.enable()
    const loops = teams.map(async (team, index) => {
      for (let game = 0; game === 0 || (stage.then.length > 0 && elapsed() < stage.minMinutes); game++) {
        if (stopping) return
        const together = game === 0
        const plan = together ? stage.first : stage.then[(game - 1 + index) % stage.then.length]!
        if (!together) await pause(world.random() * 5000)
        let waiting = together
        let lobbyId = ''
        predictedRefusals += predictRefusals(team.length, plan.roundSeconds.length)
        try {
          const result = await playGame({
            // Creating is limited to five lobbies per guest and hour, so the leader changes each time.
            world, phones: team, leader: team[game % team.length]!, settings: plan,
            onLobby: id => {
              lobbyId = id
              track(id)
            },
            stopping: () => stopping,
            ...(together ? {
              gate: async () => {
                ready++
                waiting = false
                await until(() => ready + settled === teams.length, 60_000, 'all lobbies are ready').catch(() => {})
              },
              onStart: ledger => {
                running.push(ledger)
                if (index !== 0) return
                wave = dropOut(ledger.roundOneEndsAt ?? 0, stage.first.roundSeconds[0]! * 1000)
                applyPressure(world, extra, twoRounds, db && {
                  lock: (id, seconds) => db.hold(id, seconds),
                  deadlines: () => running.flatMap(({ moments }) => moments),
                }, track)
                  .then(outcome => { pressure = outcome; outcome.problems.forEach(violation) })
                  .catch(error => problem(`Pressure: ${(error as Error).message}`))
              },
            } : {}),
          })
          results.push(result)
          log(`${stage.name}: lobby ${index + 1} finished game ${game + 1} with ${result.ledger.eliminations} eliminations.`)
        } catch (error) {
          if (waiting) settled++
          failedGames++
          if (!stopping) problem(`Game failed: ${(error as Error).message}`)
          if (lobbyId && db) {
            const status = await optional('A game that was given up', () => db.giveUp(lobbyId))
            log(`${stage.name}: gave up game ${game + 1} of lobby ${index + 1}, which was ${status}.`)
          }
        }
      }
    })
    await Promise.all(loops)
    if (!stopping) await wave
    // The extra lobby is small and short, but give it time to close itself.
    await until(() => pressure !== undefined || stopping, 45_000, 'the extra lobby').catch(() => problem('The extra lobby did not finish'))
    delay.disable()

    const minutes = (performance.now() - started) / 60_000
    const cpu = process.cpuUsage(own)
    const busy = meter()
    clearInterval(watch)
    // From here on nothing extra may cost the numbers of the phones.
    const sampled = await optional('Lock waits', async () => db && await db.drain(from, await db.now()))
    const health = await optional('Health', async () => db?.health())
    for (const alert of health?.alerts ?? []) alerts.add(alert)
    const jobs = await optional('Job times', async () => db?.jobs(since)) ?? null
    const statements = await optional('Statement times', async () => db?.statements('sync_v1'))
    const games = await optional('Outcomes in the database', async () => db?.games(mine)) ?? []
    for (const game of games) {
      const result = results.find(({ lobbyId }) => lobbyId === game.lobby)
      if (!result) continue
      if (game.matches !== 1) violation('A lobby does not have exactly one match')
      if (game.repeated) violation('A seat has more than one outcome')
      if (game.late) violation('An outcome was recorded outside its round')
      if (game.positions) violation('Positions remain after a game')
      if (game.status !== 'finished') violation('A finished game is not finished in the database')
      if (game.revision !== result.ledger.lastRevision) violation('The phones and the database disagree on the last revision')
    }

    const summary = summarize({
      requests, propagation: results.flatMap(({ propagation }) => propagation),
      sampling: sampled?.sampling ?? null, lockSampleMs, minutes, matches: results.length, players: stage.players,
    })
    const firstGames = [...results].sort((a, b) => a.startedAt - b.startedAt).slice(0, teams.length)
    const spread = (values: number[]) => values.length === teams.length ? Math.max(...values) - Math.min(...values) : Infinity
    const scenarios: Record<string, boolean> = {
      [`${stage.lobbies} concurrent ${stage.lobbies > 1 ? 'lobbies' : 'lobby'} of ${stage.players}`]:
        firstGames.length === teams.length && firstGames.every(({ players }) => players === stage.players),
      'one tenth dropped out and reconnected together': dropped.length > 0 && reconnected,
      'sealed elimination in round one': db ? games.some(({ sealed }) => sealed > 0) : results.length > 0,
      'visible elimination': summary.propagationMs.elimination !== null,
      'stop sharing and resume': results.some(({ stopped }) => stopped),
      'page reload': results.some(({ reloaded }) => reloaded),
      'start refused while full': pressure?.refused ?? false,
      'throttled phone backs off': pressure?.throttled ?? false,
      ...(db ? { 'queue behind a held lobby': pressure?.held ?? false } : {}),
      ...(stage.lobbies > 1 ? {
        'simultaneous starts': spread(firstGames.map(({ startedAt }) => startedAt)) < 1000,
        'synchronized deadlines': spread(firstGames.map(({ roundOneEndsAt }) => roundOneEndsAt)) < 1000,
      } : {}),
      // Tokens last an hour and are renewed after half of it.
      ...(stage.minMinutes >= 30 ? { 'session renewal': requests.some(({ name, result }) => name === 'auth_token' && result === 'ok') } : {}),
      ...(stage.then.length ? {
        'game turnover': results.length > teams.length,
        ...(stage.lobbies > 1 ? { 'staggered games':
          spread(results.slice(-teams.length).map(({ roundOneEndsAt }) => roundOneEndsAt)) > 2000 } : {}),
      } : {}),
    }
    const broken = violations - early
    const clientDelay = delay.percentile(99) / 1e6
    const facts: StageFacts = {
      name: stage.name, summary, minMinutes: stage.minMinutes, scenarios, violations: broken, failedGames,
      lobbies: stage.lobbies, players: stage.players, predictedRefusals,
      playerSeconds: results.reduce((sum, { players, startedAt, finishedAt }) => sum + players * (finishedAt - startedAt) / 1000, 0),
      alerts: health ? [...alerts] : null, jobs, clientDelayMs: clientDelay,
    }
    const calls = (statements?.calls ?? 0) - (statementsBefore?.calls ?? 0)
    const peak = (values: number[] = []) => percentiles(values)
    return {
      facts,
      details: {
        name: stage.name, ...summary, scenarios, violations: broken,
        startSpreadMs: Number.isFinite(spread(firstGames.map(({ startedAt }) => startedAt)))
          ? Math.round(spread(firstGames.map(({ startedAt }) => startedAt))) : null,
        // The runner's own cost, kept apart from the service.
        loadGenerator: {
          eventLoopDelayMs: { p50: round(delay.percentile(50) / 1e6), p99: round(clientDelay), max: round(delay.max / 1e6) },
          processorPercentOfOneCore: round((cpu.user + cpu.system) / 1000 / (minutes * 60_000) * 100),
          meanCheckMsPerReply: round(checkMs / Math.max(1, requests.length)),
        },
        database: db && {
          processorPercentOfOneCore: Object.fromEntries(Object.entries(sampled?.processor ?? {})
            .map(([name, values]) => [name, peak(values)])),
          connections: peak(sampled?.ticks.map(({ connections }) => connections)),
          activeConnections: peak(sampled?.ticks.map(({ active }) => active)),
          // Includes the few requests that queued behind the lock held on purpose.
          meanSyncStatementMsWithHeldLock: calls > 0 && statementsBefore ? round((statements!.ms - statementsBefore!.ms) / calls) : null,
          jobs, alerts: [...alerts],
          tables: Object.fromEntries(Object.entries(health?.tables ?? {}).map(([name, { rows, bytes }]) =>
            [name, { rows, bytes, grewBytes: bytes - (healthBefore?.tables[name]?.bytes ?? 0) }])),
        },
        computerBusyPercent: busy,
      },
    }
  }
}

const round = (value: number) => Math.round(value * 100) / 100

interface Described {
  provisional: boolean; reasons: readonly string[]; outcome: string; unmeasured: readonly string[]
  startedAt: string; endedAt: string; command: string; seed: number; commit: string; cleanTree: boolean; skipWorktree: string[]
  checks: Check[]; problems: string[]; cleanup: string
  environment: { target: string; node: string; platform: string; processors: number; busyBeforePercent: number }
}

/** The short version for people. */
export function describe(report: Described) {
  const { environment: env } = report
  return [
    `# Load run · ${report.provisional ? 'PROVISIONAL, not a T12 result' : 'full'} · ${report.endedAt ? report.outcome : 'still running'}`, '',
    ...report.reasons.map(text => `- Provisional — ${text}`),
    `- Command — \`${report.command}\``,
    `- Time — ${report.startedAt} to ${report.endedAt || 'now'}`,
    `- Seed ${report.seed}, commit ${report.commit}${report.cleanTree ? '' : ' with local changes'}`,
    ...report.skipWorktree.map(file => `- Local version of ${file}, which git status hides`),
    `- Target ${env.target}, Node ${env.node}, ${env.platform}, ${env.processors} processors, ${env.busyBeforePercent}% busy before the run`,
    `- Cleanup — ${report.cleanup}`,
    ...report.problems.map(text => `- Problem — ${text}`), '',
    'Not measured here, though T12 asks for it:', '',
    ...report.unmeasured.map(text => `- ${text}`), '',
    '| Stage | Measure | Limit | From | Observed | Result |', '| --- | --- | --- | --- | --- | --- |',
    ...report.checks.map(({ stage, measure, target, source, observed, status }) =>
      `| ${stage} | ${measure} | ${target} | ${source} | ${observed} | ${status} |`), '',
  ].join('\n')
}
