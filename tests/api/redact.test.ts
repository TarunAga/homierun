import { expect, it } from 'vitest'
import { redact } from '../redact.mjs'

it.each([
  ['Bearer eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl', /eyJ|c2ln/],
  ['apikey: sb_publishable_Synthetic-Key_1', /Synthetic/],
  ['Expected substring: not "/join#00112233445566778899aabbccddeeff"', /0011/],
  ['\u001b[31m+   "K7MNPQRS",\u001b[39m', /K7MN/],
  ['{\\"joinCode\\":\\"k7mnpqrs\\"}', /k7mn/],
  ['"refresh_token":"synthetic1a"', /synthetic/],
  ['Authorization: Bearer synthetic', /synthetic/],
  ['{"center":{"lat":0.00123,"lng":-1e-5}}', /0\.0|1e/],
  ['  latitude: 12.5,', /12/],
  ['+     -73.98765,', /73/],
])('hides what is private in %j', (line, secret) => {
  expect(redact(line)).not.toMatch(secret)
})

it('keeps what explains a failure', () => {
  for (const line of [
    'Seed 188567431. Repeat this run with TEST_SEED=188567431.',
    'Observed on the server: {"phase": "active", "round": 1, "players": ["Ada tagger", "Ben hider caught round 1"], "secondsLeft": 12.9}',
    '-   "code": "NOT_MEMBER",', '+   "code": "RATE_LIMITED",', 'tests/api/live/races.live.ts:36:26', '  5 passed (1.2m)',
  ]) expect(redact(line)).toBe(line)
})
