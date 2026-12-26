// Cloudflare Turnstile, used once per new hosted guest. Nothing here loads for a local backend.
const scriptUrl = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
const loadTimeoutMs = 15_000

interface Turnstile {
  render(element: HTMLElement, options: Record<string, unknown>): string | undefined
  remove(id: string): void
}
const api = () => (window as { turnstile?: Turnstile }).turnstile

let loading: Promise<Turnstile> | undefined
function load() {
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script')
    const timer = setTimeout(() => fail(), loadTimeoutMs)
    function fail() {
      clearTimeout(timer)
      script.remove()
      // A later attempt starts from scratch.
      loading = undefined
      reject(new Error('Human check unavailable'))
    }
    script.src = scriptUrl
    script.onerror = fail
    script.onload = () => {
      const turnstile = api()
      if (!turnstile) return fail()
      clearTimeout(timer)
      resolve(turnstile)
    }
    document.head.append(script)
  })
  return loading
}

/** Asks for one fresh proof. Rejects if the player cancels or leaves the page, or the check fails. */
export function createCaptcha(siteKey: string) {
  return async function captchaToken(): Promise<string> {
    const dialog = document.createElement('dialog')
    dialog.className = 'human-check'
    dialog.setAttribute('aria-labelledby', 'human-check')
    const title = document.createElement('h2')
    title.id = 'human-check'
    title.textContent = 'Checking you’re a person'
    const note = document.createElement('p')
    note.textContent = 'This happens once per browser, before you create or join a game.'
    const widget = document.createElement('div')
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = 'Cancel'
    dialog.append(title, note, widget, cancel)
    document.body.append(dialog)
    dialog.showModal()
    let id: string | undefined
    // The dialog blocks the page behind it, so only Back or Forward can take the player away.
    let leave = () => {}
    const left = () => leave()
    window.addEventListener('popstate', left)
    try {
      return await new Promise<string>((resolve, reject) => {
        const fail = () => {
          reject(new Error('Human check failed'))
          return true
        }
        cancel.onclick = leave = fail
        // Escape closes the dialog.
        dialog.onclose = fail
        load().then(turnstile => {
          if (!dialog.open) return
          id = turnstile.render(widget, {
            sitekey: siteKey, theme: 'dark', retry: 'never',
            // The normal widget is 300 pixels wide.
            size: widget.clientWidth < 300 ? 'compact' : 'normal',
            callback: resolve, 'error-callback': fail, 'timeout-callback': fail, 'unsupported-callback': fail,
          })
        }).catch(fail)
      })
    } finally {
      if (id !== undefined) api()?.remove(id)
      window.removeEventListener('popstate', left)
      dialog.onclose = null
      // Closing also gives focus back to a control that can still take it.
      dialog.close()
      dialog.remove()
    }
  }
}
