// Copies test output from stdin to stdout, and to a file when one is named, without anything private.
// Test data is synthetic, but the logs of a public repository should not teach anyone where to look.
import { createWriteStream, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const rules = [
  [/eyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?/g, '[token]'],
  [/\bsb_(?:publishable|secret)_[\w-]+/g, '[key]'],
  // "field": "value", also when the JSON sits inside another string.
  [/((?:access_?token|refresh_?token|provider_?token|apikey|authorization|inviteToken|joinCode|password)\\*["']?\s*[:=]\s*\\*["']?)[^\s"'\\,}]+(?: [^\s"'\\,}]+)?/gi, '$1[private]'],
  // Also right after an escape such as %22, whose digits look like part of the invite.
  [/(%[0-9a-f]{2}|(?<![0-9a-f]))[0-9a-f]{32}(?![0-9a-f])/gi, '$1[invite]'],
  [/(:\/\/[^\s:/@]+:)[^\s@]+@/g, '$1[private]@'],
  [/\b[A-HJ-NP-Z2-9]{8}\b/g, '[code]'],
  [/((?:lat|lng|latitude|longitude)\\*["']?\s*[:=]\s*\\*["']?)-?\d[\d.e+-]*/gi, '$1[position]'],
  // A pair with a fraction in it, as in GeoJSON or WKT.
  [/(\[\s*|\(\s*)(?=[^\])]*\d(?:\.\d|e-))-?\d[\d.e+-]*(?:\s*,\s*|\s+)-?\d[\d.e+-]*/gi, '$1[position]'],
  // Coordinate lists and form fields have no label on their own line.
  [/-?\b\d{1,3}\.\d{4,}(?:e[+-]?\d+)?/gi, '[position]'],
]

/** @param {string} line */
export function redact(line) {
  return rules.reduce((text, [pattern, value]) => text.replace(pattern, value), stripVTControlCharacters(line))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const path = process.argv[2]
  if (path) mkdirSync(dirname(path), { recursive: true })
  const file = path && createWriteStream(path)
  for await (const line of createInterface({ input: process.stdin })) {
    const safe = redact(line) + '\n'
    process.stdout.write(safe)
    if (file) file.write(safe)
  }
  if (file) file.end()
}
