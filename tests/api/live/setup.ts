import { limitMatches } from '../../e2e/live/database'
import { seed } from '../../seed'

export default function setup() {
  console.log(`Seed ${seed}. Repeat this run with TEST_SEED=${seed}.`)
  limitMatches(10)
  return () => limitMatches(1)
}
