// W13 supplies the runner, test-origin allowlist and production denylist.
// Refuse every target until those safeguards and the runner land together.
console.error('Load tests are unavailable until W13 provides an isolated target and runner.')
process.exitCode = 1
