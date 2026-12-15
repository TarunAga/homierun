export * from './inputs'
export * from './responses'
export * from './ports'
export * from './schedule'

export const versions = { api: 'v1', ruleset: 'v1', fixtures: 'v1' } as const
export const defaultTiming = {
  startRadiusM: 200,
  shrinkPct: 15,
  dispersalSeconds: 30,
  roundSeconds: [300, 240, 180, 120, 60],
} as const
