// Where a run keeps its results and what it still has to tidy up. Not under test-results/, which Playwright empties.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

/** Replaces the file in one step, so that a killed run never leaves half of it. */
export function writeWhole(file: URL, text: string) {
  const draft = new URL(file.href + '.draft')
  writeFileSync(draft, text)
  renameSync(draft, file)
}

export interface Leftovers {
  project?: string
  guests?: string[]
  lobbies?: string[]
  admission?: { open: boolean; max: number }
}

export class Results {
  readonly folder: URL
  private readonly journal: URL
  constructor(root: URL) {
    this.folder = new URL('tests/load/results/', root)
    this.journal = new URL('leftovers.json', this.folder)
    mkdirSync(this.folder, { recursive: true })
  }

  /** IDs of synthetic guests and lobbies, and the match limit to restore. */
  remember(left: Leftovers) { writeWhole(this.journal, JSON.stringify(left)) }
  forget() { rmSync(this.journal, { force: true }) }
  /** What an earlier run on the same local project left behind. */
  recall(project: string): Leftovers {
    let left: Leftovers
    try {
      left = JSON.parse(readFileSync(this.journal, 'utf8')) as Leftovers
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw new Error('tests/load/results/leftovers.json is not readable. Check what an earlier run left behind, then delete it.',
        { cause: error })
    }
    return left.project === project ? left : {}
  }

  save(name: string, report: object, summary: string) {
    writeWhole(new URL(`${name}.json`, this.folder), JSON.stringify(report, null, 2) + '\n')
    writeWhole(new URL(`${name}.md`, this.folder), summary)
  }
}

/** A failed query costs its own measure and marks the run, but never the rest of the results. */
export async function attempt<T>(what: string, ask: () => Promise<T>, problem: (text: string) => void): Promise<T | null> {
  try {
    return await ask()
  } catch (error) {
    problem(`${what} could not be read: ${(error as Error).message}`)
    return null
  }
}
