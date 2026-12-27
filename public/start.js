// Runs before the app, and also in a browser that cannot run the app at all, so keep the syntax old.
// An invite must not stay in the address bar or the history. It waits in memory until captureInvite() takes it.
(function (page) {
  var hash = page.location.hash
  if (hash.length > 1 && /^\/join\/*$/i.test(page.location.pathname)) {
    page.homierunInvite = hash.slice(1)
    page.history.replaceState(page.history.state, '', '/join')
  }
})(window)
