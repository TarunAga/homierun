import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter'
import { seed } from '../../seed'
import { describeLobby } from './database'

/** Adds the seed to every run, and the server's own view of the game to every failure. */
export default class ServerState implements Reporter {
  onBegin() {
    console.log(`Seed ${seed}. Repeat this run with TEST_SEED=${seed}.`)
  }

  onTestEnd(test: TestCase, result: TestResult) {
    if (result.status === test.expectedStatus || result.status === 'skipped') return
    console.log(`Failed: ${test.title}. Seed ${seed}.`)
    for (const { type, description } of result.annotations) {
      if (type !== 'lobby' || !description) continue
      try {
        console.log(`Observed on the server: ${describeLobby(description)}`)
      } catch {
        console.log('The database did not answer.')
      }
    }
  }

  printsToStdio() { return false }
}
