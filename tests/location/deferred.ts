export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((release, deny) => {
    resolve = release
    reject = deny
  })
  return { promise, resolve, reject }
}
