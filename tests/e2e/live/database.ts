// Reaches into the local test database. Only for arranging games and checking what the public interface must hide.
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const config = readFileSync(new URL('../../../supabase/config.toml', import.meta.url), 'utf8')
const project = /^project_id = "([\w-]+)"/m.exec(config)?.[1]
if (!project) throw new Error('Could not read the local project ID.')
const psql = ['exec', '-i', `supabase_db_${project}`, 'psql', '-U', 'postgres', '-d', 'postgres',
  '-XqAt', '-F', '\t', '-v', 'ON_ERROR_STOP=1']

export function query(sql: string) {
  return execFileSync('docker', psql, { input: sql, encoding: 'utf8' })
    .trim().split('\n').filter(Boolean).map(line => line.trim().split('\t'))
}

function safe(id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Expected a lobby ID.')
  return id
}

/** Nickname to role, which no client may learn before the reveal. */
export function roles(lobbyId: string) {
  return new Map(query(`select m.nickname, a.role from game.assignments a
    join game.members m using (lobby_id, seat_id) where a.lobby_id = '${safe(lobbyId)}'`) as [string, string][])
}

/** Nickname to outcome, as recorded so far. */
export function outcomes(lobbyId: string) {
  return new Map(query(`select m.nickname, o.reason from game.outcomes o join game.matches g on g.id = o.match_id
    join game.members m on m.lobby_id = g.lobby_id and m.seat_id = o.seat_id
    where g.lobby_id = '${safe(lobbyId)}'`) as [string, string][])
}

/** Stored positions of every player in this lobby. */
export function storedFixes(lobbyId: string) {
  return Number(query(`select count(*) from game.latest_fixes f join game.matches g on g.id = f.match_id
    where g.lobby_id = '${safe(lobbyId)}'`)[0]![0])
}

/** Ages a waiting lobby past its lifetime, which otherwise takes half an hour. */
export function expire(lobbyId: string) {
  query(`update game.lobbies set expires_at = clock_timestamp() - interval '1 second' where id = '${safe(lobbyId)}'`)
}

/** Sets how many matches may run at once. One is the default, and these games run side by side. */
export function limitMatches(count: number) {
  query(`select game.set_admission(true, ${Math.trunc(count)})`)
}

/** Gives the tagger role to exactly these players, so that a seed can repeat a game. Only before anyone plays. */
export function deal(lobbyId: string, taggers: string[]) {
  if (!taggers.every(name => /^[\w ]+$/.test(name))) throw new Error('Expected plain names.')
  const names = taggers.map(name => `'${name}'`).join(',')
  const dealt = query(`update game.assignments a set role = case when m.nickname in (${names}) then 'tagger' else 'hider' end
    from game.members m where a.lobby_id = '${safe(lobbyId)}' and m.lobby_id = a.lobby_id and m.seat_id = a.seat_id
    returning a.role`)
  if (dealt.filter(([role]) => role === 'tagger').length !== taggers.length) throw new Error('Could not deal the roles.')
}

/** Puts this power into a hider's closed mystery box, which otherwise is a coin toss. */
export function fillBox(lobbyId: string, name: string, power: 'shield' | 'danger') {
  if (!/^\w+$/.test(name)) throw new Error('Expected a plain name.')
  const filled = query(`update game.boxes b set power = '${power}' from game.matches g, game.members m
    where g.lobby_id = '${safe(lobbyId)}' and g.revealed_at is null and b.match_id = g.id and m.lobby_id = g.lobby_id
      and m.seat_id = b.seat_id and m.nickname = '${name}' and b.power <> 'sonar' returning 1`)
  if (filled.length !== 1) throw new Error('This player holds no box.')
}

/** Moves the whole schedule so that the next deadline is this many seconds away. Negative is in the past. */
export function moveDeadline(lobbyId: string, seconds: number) {
  return query(`begin;
    create temp table shift on commit drop as
      select id, date_trunc('milliseconds', clock_timestamp()) + interval '${Number(seconds)} seconds' - deadline as by
        from game.matches where lobby_id = '${safe(lobbyId)}';
    update game.matches m set anchor_at = anchor_at + by, deadline = deadline + by from shift where shift.id = m.id;
    update game.rounds r set starts_at = starts_at + by, ends_at = ends_at + by from shift where shift.id = r.match_id;
    select game.wire_time(deadline) from game.matches where lobby_id = '${lobbyId}';
    commit;`)[0]![0]!
}

/** What the server knows about a lobby, for a failure report. No positions, invites or guest IDs. */
export function describeLobby(lobbyId: string) {
  return query(`select jsonb_build_object('lobby', l.status, 'revision', l.revision, 'settingsVersion', l.settings_version,
      'phase', g.phase, 'round', g.round_index, 'winner', g.winner, 'reason', g.terminal_reason,
      'secondsLeft', round(extract(epoch from g.deadline - clock_timestamp()), 1),
      'players', (select jsonb_agg(concat_ws(' ', m.nickname, a.role, o.reason, 'round ' || o.round_index) order by m.nickname)
        from game.members m left join game.assignments a using (lobby_id, seat_id)
        left join game.outcomes o on o.match_id = g.id and o.seat_id = m.seat_id where m.lobby_id = l.id))
    from game.lobbies l left join game.matches g on g.lobby_id = l.id where l.id = '${safe(lobbyId)}'`)[0]?.[0] ?? 'no such lobby'
}

/** Holds a lobby's row in another connection, so that requests queue behind it and overlap for certain. */
export async function hold(lobbyId: string) {
  const holder = spawn('docker', psql, { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: holder.stdout })[Symbol.asyncIterator]()
  holder.stdin.write(`begin; select 1 from game.lobbies where id = '${safe(lobbyId)}' for update;\n`)
  if ((await lines.next()).value !== '1') throw new Error('Could not hold the lobby.')
  return {
    /** Resolves once this many API requests are waiting for a lock. */
    async waiting(count: number) {
      for (let attempt = 0; attempt < 60; attempt++) {
        const waiting = Number(query(`select count(*) from pg_stat_activity
          where usename = 'authenticator' and wait_event_type = 'Lock'`)[0]![0])
        if (waiting === count) return
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      throw new Error(`Expected ${count} requests to wait for the lobby.`)
    },
    async release() {
      const closed = new Promise(resolve => holder.once('close', resolve))
      holder.stdin.end('commit;\n')
      await closed
    },
  }
}

/** Matches that count against the admission limit right now. */
export const liveMatches = () => Number(query('select game.live_matches()')[0]![0])

/** Ends a match on the clock, even if nobody has noticed. It then stops counting against the limit. */
export const outlive = (lobbyId: string) => { moveDeadline(lobbyId, -7200) }
