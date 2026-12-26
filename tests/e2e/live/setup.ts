import { limitMatches } from './database'

export default function setup() {
  // The most the server allows. Unfinished matches count until their last deadline, also those of the run before.
  limitMatches(100)
  return () => limitMatches(1)
}
