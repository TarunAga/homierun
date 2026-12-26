import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { Launch, Process } from './database'

export class FakeProcess extends EventEmitter implements Process {
  stdout = new PassThrough()
  stderr = new PassThrough()
  stdin = new PassThrough()
  killed = false
  input = ''
  constructor(readonly args: string[]) {
    super()
    this.stdin.setEncoding('utf8').on('data', chunk => { this.input += chunk })
  }

  kill() { this.killed = true }
  end(output = '', code = 0) {
    this.stdout.end(output)
    // Let the reader have the text first, like a real process does.
    setTimeout(() => this.emit('close', code), 5)
  }
}

/** Answers each Docker command from a function of its arguments and SQL. No answer leaves it running. */
export function fakeDocker(answer: (args: string, sql: string) => string | Error | undefined) {
  const started: FakeProcess[] = []
  const launch: Launch = (_, args) => {
    const child = new FakeProcess(args)
    started.push(child)
    setTimeout(() => {
      const reply = answer(args.join(' '), child.input)
      if (reply instanceof Error) {
        child.stderr.end(reply.message)
        child.end('', 1)
      } else if (reply !== undefined) child.end(reply)
    }, 5)
    return child
  }
  return { launch, started }
}
