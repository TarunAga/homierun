// Reads the local database beside the load: lock waits, connections, processor time, jobs and table sizes.
// Every command is a separate process, because waiting for one here would hold up the simulated phones.
import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import type { LockWait } from './metrics'
import { checkDockerHost, Refusal } from './target'

const sampler = 'homierun-load-sampler'
const holder = 'homierun-load-hold'
export const lockSampleMs = 50

/** The parts of a child process that are used here, so that tests can stand in for Docker. */
export interface Process {
  stdout: Readable
  stderr: Readable
  stdin: Writable
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'close', listener: (code: number | null) => void): unknown
  kill(): unknown
}
export type Launch = (command: string, args: string[]) => Process
const launchProcess: Launch = (command, args) => spawn(command, args, { windowsHide: true })

function run(launch: Launch, command: string, args: string[], input = ''): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = launch(command, args)
    let out = ''
    let errors = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk })
    child.on('error', reject)
    child.stdin.on('error', () => {})
    child.on('close', code => code === 0 ? resolve(out.trim())
      : reject(new Error(`${command} failed: ${errors.trim().split('\n').at(-1)?.slice(0, 300) ?? code}`)))
    child.stdin.end(input)
  })
}

export function list(ids: readonly string[]) {
  if (!ids.every(id => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) throw new Error('Expected IDs.')
  return `array[${ids.map(id => `'${id}'`).join(',')}]::uuid[]`
}

export interface GameFacts {
  lobby: string
  status: string
  revision: number
  matches: number
  taggers: number
  /** Seats with more than one outcome. */
  repeated: number
  /** Outcomes recorded outside the round that they belong to. */
  late: number
  sealed: number
  positions: number
}

export interface Health {
  alerts: string[]
  tables: Record<string, { rows: number; bytes: number }>
}

interface Tick { at: number; connections: number; active: number }

/** What the lock sampler saw of one stage. Seconds are server time. */
export interface Sampling {
  waits: LockWait[]
  /** Share of the expected samples that arrived. */
  coverage: number
  /** Times without a sample that were longer than usual, in milliseconds. */
  gaps: number[]
  spanMs: number
}

/** A pause of up to half an interval more is normal. A wait can hide completely only in a longer one. */
const usualGapMs = lockSampleMs * 1.5

export class Database {
  private readonly container: string
  private readonly children: Process[] = []
  /** By transaction. A pooled connection serves many requests, but each request is one transaction. */
  private readonly open = new Map<string, { start: number; last: number; type: string; held: boolean }>()
  private ticks: Tick[] = []
  private processor = new Map<string, number[]>()

  constructor(private readonly project: string, private readonly launch: Launch = launchProcess) {
    this.container = `supabase_db_${project}`
  }

  /** The port must belong to this checkout's own gateway and not to a tunnel that listens there. */
  async confirm(apiPort: number) {
    if (process.env.DOCKER_HOST) checkDockerHost(process.env.DOCKER_HOST)
    checkDockerHost(await run(this.launch, 'docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
      .catch(() => ''))
    const ports = await run(this.launch, 'docker', ['port', `supabase_kong_${this.project}`]).catch(() => '')
    if (!ports.split('\n').some(line => line.trim().endsWith(`:${apiPort}`))) {
      throw new Refusal('The local stack of this checkout is not running on this port.')
    }
    await this.query('select 1;')
  }

  query(sql: string) {
    return run(this.launch, 'docker', ['exec', '-i', this.container, 'psql', '-U', 'postgres', '-d', 'postgres', '-XqAt',
      '-v', 'ON_ERROR_STOP=1'], sql)
  }

  private async json<T>(sql: string) { return JSON.parse(await this.query(sql)) as T }

  /**
   * Claims this stack for one run, whichever checkout it was started from. The claim lives in a database session
   * that ends with our process, so a killed run cannot leave it behind.
   */
  async claim(lost: (text: string) => void) {
    const child = this.launch('docker', ['exec', '-i', '-e', 'PGAPPNAME=homierun-load-claim', this.container,
      'psql', '-U', 'postgres', '-d', 'postgres', '-XqAt'])
    let held = false
    const answer = await new Promise<string>(resolve => {
      this.lines(child, resolve)
      child.on('error', () => resolve(''))
      child.on('close', () => {
        resolve('')
        if (held) lost('The claim on the database ended early')
      })
      child.stdin.on('error', () => {})
      // Keep the input open. The session ends when it closes.
      child.stdin.write('select pg_try_advisory_lock(1731, 0);\n')
    })
    held = answer.trim() === 't'
    this.release = () => {
      held = false
      child.stdin.end()
      child.kill()
    }
    if (held) return
    this.release()
    throw new Refusal(answer.trim() === 'f' ? 'Another load run is using this database.' : 'The database could not be claimed for this run.')
  }

  release = () => {}

  /** Proves that this database belongs to the address that the guests came from. */
  async knows(guest: string) {
    return await this.query(`select count(*) from auth.users where is_anonymous and id = any (${list([guest])});`) === '1'
  }

  health() { return this.json<Health>('select game.health();') }

  admission() {
    return this.json<{ open: boolean; max: number }>(
      `select json_build_object('open', is_open, 'max', max_live) from game.admission;`)
  }

  setAdmission(open: boolean, max: number) {
    return this.query(`select * from game.set_admission(${open}, ${Math.trunc(max)});`)
  }

  /** Runs of the minute job since a server time in seconds. */
  jobs(since: number) {
    return this.json<{ runs: number; failed: number; slowestMs: number | null; meanMs: number | null }>(`
      select json_build_object('runs', count(*), 'failed', count(*) filter (where status = 'failed'),
        'slowestMs', round(1000 * max(extract(epoch from end_time - start_time)), 1),
        'meanMs', round(1000 * avg(extract(epoch from end_time - start_time)), 1))
      from cron.job_run_details join cron.job using (jobid)
      where jobname = 'homierun-minute' and start_time >= to_timestamp(${since}) and end_time is not null;`)
  }

  /** Time that Postgres itself spent on one operation, from the start of its statistics. */
  statements(operation: string) {
    return this.json<{ calls: number; ms: number }>(`
      select json_build_object('calls', coalesce(sum(calls), 0), 'ms', coalesce(sum(total_exec_time), 0))
      from extensions.pg_stat_statements where query like '%"${operation}"(%' and query like '%pgrst%';`)
  }

  games(ids: readonly string[]) {
    return this.json<GameFacts[]>(`select coalesce(json_agg(json_build_object('lobby', l.id, 'status', l.status,
        'revision', l.revision,
        'matches', (select count(*) from game.matches m where m.lobby_id = l.id),
        'taggers', (select count(*) from game.assignments a where a.lobby_id = l.id and a.role = 'tagger'),
        'repeated', (select count(*) from (select from game.outcomes o join game.matches m on m.id = o.match_id
          where m.lobby_id = l.id group by o.seat_id having count(*) > 1) x),
        'late', (select count(*) from game.outcomes o join game.matches m on m.id = o.match_id
          join game.rounds r on r.match_id = o.match_id and r.round_index = o.round_index
          where m.lobby_id = l.id and o.reason in ('caught','disqualified')
            and not (o.decided_at >= r.starts_at and o.decided_at < r.ends_at)),
        'sealed', (select count(*) from game.outcomes o join game.matches m on m.id = o.match_id
          where m.lobby_id = l.id and o.round_index = 1 and o.reason in ('caught','disqualified')),
        'positions', (select count(*) from game.latest_fixes f join game.matches m on m.id = f.match_id
          where m.lobby_id = l.id))), '[]')
      from game.lobbies l where l.id = any (${list(ids)});`)
  }

  /** Keeps one lobby busy, so that its phones have to queue. Only requests that queue behind it leave the budget. */
  async hold(lobby: string, seconds: number) {
    const lines = (await this.query(`set application_name = '${holder}'; begin;
      select 'locked' from game.lobbies where id = any (${list([lobby])}) for update;
      select pg_sleep(${seconds}); commit;`)).split('\n')
    return lines.includes('locked')
  }

  /** Ends a game that was given up. Otherwise its players stay seated and cannot play again. */
  async giveUp(lobby: string) {
    const status = await this.query(`select status from game.cancel_match((${list([lobby])})[1]);`)
    // There was no match to cancel yet.
    if (status === 'waiting') await this.remove([], [lobby])
    return status
  }

  async remove(guests: readonly string[], lobbies: readonly string[]) {
    // Guests keep a seat until their lobby is gone, whichever lobby that is.
    await this.query(`begin;
      delete from game.lobbies where id = any (${list(lobbies)})
        or id in (select lobby_id from game.members where guest_id = any (${list(guests)}));
      delete from auth.users where id = any (${list(guests)}) and is_anonymous; commit;`)
    return Number(await this.query(`select count(*) from auth.users where id = any (${list(guests)});`))
  }

  /** `lost` hears of a sampler that ends or complains while it should run. */
  async startSampling(lost: (text: string) => void) {
    await this.stopSampler()
    this.sampling = true
    const locks = this.launch('docker', ['exec', '-i', '-e', `PGAPPNAME=${sampler}`, this.container,
      'psql', '-U', 'postgres', '-d', 'postgres', '-XqAt'])
    this.children.push(locks)
    this.guard(locks, 'The lock sampler', lost)
    this.lines(locks, line => this.tick(line))
    // Requests queue behind each other, so follow the chain from the session that holds the lock on purpose.
    locks.stdin.end(`with recursive waiting as materialized (
      select virtualtransaction, pid, waitstart, locktype, pg_blocking_pids(pid) as blockers
        from pg_locks where not granted and waitstart is not null),
      held(pid) as (select pid from pg_stat_activity where application_name = '${holder}'
        union select w.pid from waiting w join held h on h.pid = any (w.blockers))
      select extract(epoch from clock_timestamp()),
      (select count(*) from pg_stat_activity where backend_type = 'client backend' and application_name <> '${sampler}'),
      (select count(*) from pg_stat_activity where backend_type = 'client backend' and application_name <> '${sampler}'
        and state = 'active'),
      (select coalesce(json_agg(json_build_array(virtualtransaction, extract(epoch from waitstart), locktype,
        pid in (select pid from held))), '[]') from waiting) \\watch i=${lockSampleMs / 1000}\n`)

    const containers = ['db', 'rest', 'auth', 'kong'].map(part => `supabase_${part}_${this.project}`)
    const stats = this.launch('docker', ['stats', '--format', '{{.Name}} {{.CPUPerc}}', ...containers])
    this.children.push(stats)
    this.guard(stats, 'The processor sampler', lost)
    this.lines(stats, line => {
      const found = /supabase_(db|rest|auth|kong)_\S+ ([\d.]+)%/.exec(line)
      if (found) this.processor.set(found[1]!, [...this.processor.get(found[1]!) ?? [], Number(found[2])])
    })
  }

  private sampling = false
  private guard(child: Process, name: string, lost: (text: string) => void) {
    let complained = false
    child.on('error', error => { if (this.sampling) lost(`${name} failed: ${error.message}`) })
    child.on('close', code => { if (this.sampling) lost(`${name} stopped with code ${code}`) })
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      if (this.sampling && !complained) lost(`${name} reported: ${text.trim().split('\n')[0]!.slice(0, 200)}`)
      complained = true
    })
  }

  private lines(child: Process, take: (line: string) => void) {
    let rest = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const parts = (rest + chunk).split('\n')
      rest = parts.pop() ?? ''
      parts.forEach(take)
    })
  }

  tick(line: string) {
    const [now, connections, active, waits] = line.split('|')
    if (!waits?.startsWith('[')) return
    const at = Number(now)
    this.ticks.push({ at, connections: Number(connections), active: Number(active) })
    for (const [transaction, start, type, held] of JSON.parse(waits) as [string, number, string, boolean][]) {
      // A request can queue for the row and then for its owner. Count both, and the time between, as one wait.
      const known = this.open.get(transaction)
      if (known) Object.assign(known, { last: at, held: known.held || held })
      else this.open.set(transaction, { start, last: at, type, held })
    }
  }

  /** Server time in seconds. */
  async now() { return Number(await this.query('select extract(epoch from clock_timestamp());')) }

  /** Everything sampled between two server times. Forgets it afterwards. */
  async drain(from: number, to: number) {
    // The last samples can still be on their way.
    for (let i = 0; i < 20 && (this.ticks.at(-1)?.at ?? 0) < to; i++) await new Promise(done => setTimeout(done, 100))
    const ticks = this.ticks.filter(({ at }) => at >= from && at <= to)
    const edges = [from, ...ticks.map(({ at }) => at), to]
    const sampling: Sampling = {
      waits: [...this.open.values()].filter(({ start, held }) => start >= from && start <= to && !held)
        .map(({ start, last, type }) => ({ ms: Math.max(0, last - start) * 1000, type })),
      coverage: ticks.length / Math.max(1, (to - from) * 1000 / lockSampleMs),
      gaps: edges.slice(1).map((at, i) => (at - edges[i]!) * 1000).filter(gap => gap > usualGapMs),
      spanMs: (to - from) * 1000,
    }
    const result = { sampling, ticks, processor: Object.fromEntries(this.processor) }
    this.open.clear()
    this.ticks = []
    this.processor = new Map()
    return result
  }

  private async stopSampler() {
    // Closing our end does not stop a client that runs inside the container.
    await this.query(`select count(pg_terminate_backend(pid)) from pg_stat_activity where application_name = '${sampler}';`)
  }

  async stop() {
    this.sampling = false
    await this.stopSampler().catch(() => {})
    for (const child of this.children.splice(0)) child.kill()
  }
}
