import { afterEach, describe, expect, it, vi } from 'vitest'
import { Database } from './database'
import { fakeDocker } from './fakeDocker'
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
