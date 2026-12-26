import { limitMatches } from '../../e2e/live/database'
import { seed } from '../../seed'

export default function setup() {
  console.log(`Seed ${seed}. Repeat this run with TEST_SEED=${seed}.`)
  // The most the server allows. Unfinished matches count until their last deadline, also those of the run before.
  limitMatches(100)
  return () => limitMatches(1)
}
