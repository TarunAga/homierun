import { limitMatches } from './database'

export default function setup() {
  limitMatches(10)
  return () => limitMatches(1)
}
