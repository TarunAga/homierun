/** Why this browser cannot run the game, or null. Runs before any game code loads. */
export function unsupportedReason(scope: typeof globalThis = globalThis): 'insecure' | 'outdated' | null {
  if (scope.isSecureContext === false) return 'insecure'
  const present = typeof scope.crypto?.randomUUID === 'function'
    && typeof scope.Intl?.Segmenter === 'function'
    && typeof scope.AbortSignal?.any === 'function'
    && typeof scope.AbortSignal?.timeout === 'function'
  return present ? null : 'outdated'
}
