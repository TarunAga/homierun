import { afterEach, describe, expect, it, vi } from 'vitest'
import { Database } from './database'
import { fakeDocker } from './fakeDocker'
import { lockWaitBound } from './metrics'
import { Refusal } from './target'

const pipe = 'npipe:////./pipe/docker_engine'
const guest = '10000000-0000-4000-8000-000000000001'

describe('the local database', () => {
  afterEach(() => vi.unstubAllEnvs())
  const stack = (context: string, port: string) =>
    new Database('test', fakeDocker(args => args.startsWith('context') ? context : args.startsWith('port') ? port : '1').launch)

  it('is accepted on this computer and on the port of this checkout', async () => {
    vi.stubEnv('DOCKER_HOST', '')
    await expect(stack(pipe, '8000/tcp -> 0.0.0.0:60421').confirm(60421)).resolves.toBeUndefined()
  })
  it.each([['a remote engine', 'ssh://user@example.com', '0.0.0.0:60421'], ['no engine', '', '0.0.0.0:60421'],
    ['another port', pipe, '0.0.0.0:54321']])('is refused with %s', async (_, context, port) => {
    vi.stubEnv('DOCKER_HOST', '')
    await expect(stack(context, port).confirm(60421)).rejects.toThrow(Refusal)
  })
  it('is refused when DOCKER_HOST points elsewhere', async () => {
    vi.stubEnv('DOCKER_HOST', 'tcp://10.0.0.5:2375')
    await expect(stack(pipe, '0.0.0.0:60421').confirm(60421)).rejects.toThrow(Refusal)
  })
  it('knows only its own guests', async () => {
    expect(await new Database('test', fakeDocker(() => '1').launch).knows(guest)).toBe(true)
    expect(await new Database('test', fakeDocker(() => '0').launch).knows(guest)).toBe(false)
  })
})

describe('a game that was given up', () => {
  const lobby = '20000000-0000-4000-8000-000000000001'
  const giveUp = async (status: string) => {
    const docker = fakeDocker((_, sql) => sql.includes('cancel_match') ? status : '0')
    expect(await new Database('test', docker.launch).giveUp(lobby)).toBe(status)
    return docker.started.map(({ input }) => input).join()
  }

  it('is cancelled through the operator function', async () => {
    const sql = await giveUp('cancelled')
    expect(sql).toContain(`game.cancel_match((array['${lobby}']`)
    expect(sql).not.toContain('delete')
  })
  it('loses its lobby when there was no match yet', async () => {
    expect(await giveUp('waiting')).toMatch(/delete from game\.lobbies where id = any \(array\['20000000/)
  })
})

describe('the claim of one run', () => {
  const claiming = (reply: string) => {
    const docker = fakeDocker(() => undefined)
    const db = new Database('test', docker.launch)
    const lost: string[] = []
    const claim = db.claim(text => lost.push(text))
    const session = docker.started[0]!
    setTimeout(() => reply ? session.stdout.write(reply + '\n') : session.end('', 1), 5)
    return { db, claim, session, lost }
  }

  it('is held until it is released', async () => {
    const { db, claim, session, lost } = claiming('t')
    await claim
    expect(session.killed).toBe(false)
    db.release()
    session.end()
    await new Promise(done => setTimeout(done, 20))
    expect([session.killed, lost]).toEqual([true, []])
  })
  it('is refused while another run holds it, or without an answer', async () => {
    await expect(claiming('f').claim).rejects.toThrow('Another load run')
    await expect(claiming('').claim).rejects.toThrow(Refusal)
  })
  it('is missed when its session ends during the run', async () => {
    const { claim, session, lost } = claiming('t')
    await claim
    session.end('', 1)
    await vi.waitFor(() => expect(lost).toHaveLength(1))
  })
})

describe('the lock sampler', () => {
  const tick = (at: number, waits: [string, number, string, boolean?][] = []) => [at, 10, 1, JSON.stringify(waits)].join('|')

  it('keeps requests on one pooled connection apart', async () => {
    const db = new Database('test', fakeDocker(() => '').launch)
    // Ten connections each serve ten requests in a row, and every one of them waits for 200 ms.
    for (let step = 0; step < 40; step++) {
      const at = 1000 + step * 0.05
      const turn = Math.floor(step / 4)
      db.tick(tick(at, Array.from({ length: 10 }, (_, i) => [`${i}/${turn}`, 1000 + turn * 0.2, 'transactionid'])))
    }
    const { sampling } = await db.drain(1000, 1001.95)
    expect(sampling.waits).toHaveLength(100)
    expect(lockWaitBound(sampling, 1000, 50)!.p95).toBeGreaterThanOrEqual(200)
  })

  it('counts the two waits of one request as one', async () => {
    const db = new Database('test', fakeDocker(() => '').launch)
    db.tick(tick(1000, [['3/7', 999.98, 'tuple']]))
    db.tick(tick(1000.05, [['3/7', 1000.03, 'transactionid']]))
    db.tick(tick(1000.1))
    const { sampling } = await db.drain(999.95, 1000.1)
    expect(sampling.waits).toEqual([{ ms: expect.closeTo(70, 0), type: 'tuple' }])
  })

  it('leaves out only the requests behind the lock that is held on purpose', async () => {
    const db = new Database('test', fakeDocker(() => '').launch)
    // Both wait at the same time. The second is an ordinary game that happens to be slow.
    db.tick(tick(1000, [['3/7', 999.98, 'tuple', false], ['4/1', 999.99, 'transactionid', false]]))
    db.tick(tick(1000.05, [['3/7', 999.98, 'tuple', true], ['4/1', 999.99, 'transactionid', false]]))
    const { sampling } = await db.drain(999.95, 1000.05)
    expect(sampling.waits).toEqual([{ ms: expect.closeTo(60, 0), type: 'transactionid' }])
  })

  it('measures its own silence, also at both ends', async () => {
    const db = new Database('test', fakeDocker(() => '').launch)
    for (let i = 0; i <= 20; i++) db.tick(tick(1002 + i * 0.05))
    const { sampling } = await db.drain(1000, 1003)
    expect(sampling.coverage).toBeCloseTo(0.35)
    expect(sampling.gaps).toEqual([expect.closeTo(2000, 0)])
    expect((await db.drain(1003, 1004)).sampling.coverage).toBe(0)
  }, 10_000)

  it('reports a sampler that dies or complains, but not one that is stopped', async () => {
    const docker = fakeDocker((args, sql) => sql.includes('pg_terminate_backend') ? '1' : undefined)
    const db = new Database('test', docker.launch)
    const lost: string[] = []
    await db.startSampling(text => lost.push(text))
    const [locks, stats] = docker.started.slice(-2)
    stats!.stderr.write('no such container\n')
    locks!.end('', 1)
    await vi.waitFor(() => expect(lost).toHaveLength(2))
    expect(lost.join()).toMatch(/lock sampler stopped with code 1/)
    await db.stop()
    stats!.end('', 1)
    await new Promise(done => setTimeout(done, 30))
    expect(lost).toHaveLength(2)
  })
})
