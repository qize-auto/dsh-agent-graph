import { execFile } from 'node:child_process'

const running = new Set()

function execute(detected, options) {
  // npm on Windows ships as a .cmd shim. Only invoke the fixed npm command
  // through cmd, never interpolate a project's script text or a caller's path.
  const npmShim = process.platform === 'win32' && detected.command === 'npm'
  const command = npmShim ? 'cmd.exe' : detected.command
  const args = npmShim ? ['/d', '/c', 'npm test --silent'] : detected.args
  return new Promise(resolve => {
    execFile(command, args, options, (error, stdout, stderr) => resolve({
      status: error ? error.code ?? null : 0, error: error?.message,
      signal: error?.signal, stdout, stderr,
    }))
  })
}

// Exit zero is suite evidence only. No inference about file or claim coverage.
export async function runAutoVerify(store, timeoutSec = 180, run = execute) {
  if (running.has(store.id)) return { ok: false, error: 'test command already running' }
  const before = store.refreshIfDirty(true)
  if (!before.ok || store.truncated) return { ok: false, error: before.error || 'incomplete index' }
  const detected = store.detectTestCommand()
  if (!detected) return { ok: false, error: 'no supported test command detected' }
  const revision = store.graph.revision
  const started = Date.now()
  running.add(store.id)
  try {
    const result = await run(detected, {
      cwd: store.root, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      timeout: Math.max(10, Math.min(900, Number(timeoutSec) || 180)) * 1000,
    })
    const after = store.refreshIfDirty(true)
    const changed = !after.ok || store.graph.revision !== revision
    const error = changed ? after.error || 'project changed during tests'
      : result.status === 0 ? '' : result.error || 'tests failed, exit ' + (result.status ?? result.signal)
    const status = changed ? 'invalidated' : error ? 'fail' : 'pass'
    const ms = Date.now() - started
    const source = detected.command === 'npm' ? 'npm test' : detected.label
    const row = store.recordEvidence({ path: '@suite', kind: 'suite', status, actor: 'autoverify',
      source, detail: JSON.stringify({ startRevision: revision, exit: result.status, ms }) })
    const reason = error || row.error
    if (reason) store.appendFailure({ kind: 'autoverify_failed', path: detected.source,
      message: reason.slice(0, 500), actor: 'autoverify' })
    store.appendEvent('autoverify.' + (reason ? 'failed' : 'passed'), { command: source, ms, revision })
    return { ok: !reason, command: source, exit: result.status, error: reason, verified: 0,
      remainingStale: store.counts().stale, ms, output: ((result.stdout || '') + (result.stderr || '')).slice(-6000) }
  } finally {
    running.delete(store.id)
  }
}
