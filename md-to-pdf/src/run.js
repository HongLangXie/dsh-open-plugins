/**
 * Running an external program -- bounded and one at a time.
 *
 * Two rules are implemented here rather than left to the caller:
 *
 * 1. **Every command has a deadline.** A conversion that hangs (a locked file, a
 *    wedged office engine) must not hold the tool open forever. On expiry the
 *    whole process tree is killed, because the LibreOffice CLI is a parent of
 *    the engine process that does the actual work.
 * 2. **Conversions are serialized.** `md_to_pdf` is declared concurrency-unsafe,
 *    and on top of that this module keeps a single-file queue, so two
 *    conversions can never race for the scratch directory or for CPU.
 */
import { spawn } from 'node:child_process'

/** Cap on captured output; anything beyond this is discarded, not buffered. */
const MAX_CAPTURE_BYTES = 1_000_000

/** Hard floor: a deadline that has nearly run out still needs a usable slice. */
const MIN_SLICE_MS = 1_000

function killTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try {
      // The CLI starts the native engine as a child; killing only the shim
      // would leave that engine running and holding its private profile.
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      }).on('error', () => {})
    } catch {
      // best effort only -- the kill below is the real fallback
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // already gone
  }
}

/**
 * Run one program and wait for it, or for the deadline.
 *
 * Never rejects: a non-zero exit is data (`code`), and a timeout is data
 * (`timedOut: true`). Callers decide what a failure means, so the error message
 * can name the thing that actually went wrong.
 *
 * @returns {Promise<{ code: number|null, signal: string|null, stdout: string, stderr: string, timedOut: boolean, durationMs: number, spawnError: string|null }>}
 */
export function runProcess(options) {
  const {
    command,
    args = [],
    timeoutMs = 120_000,
    cwd,
    env = process.env,
    label = command,
  } = options

  return new Promise((resolve) => {
    const startedAt = Date.now()
    let settled = false
    let timedOut = false
    let spawnError = null
    let stdout = ''
    let stderr = ''

    const finish = (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        code,
        signal: signal ?? null,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
        spawnError,
      })
    }

    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      spawnError = String(error?.message ?? error)
      finish(null, null)
      return
    }

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => {
      spawnError = `${error?.code ?? 'spawn-failed'}: ${error?.message ?? error}`
      finish(null, null)
    })
    child.on('close', (code, signal) => finish(code, signal))

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
      // Do not wait for `close` forever after a kill; report what we have.
      setTimeout(() => finish(null, 'SIGKILL'), 2_000).unref?.()
    }, Math.max(MIN_SLICE_MS, Number(timeoutMs) || 0))
    timer.unref?.()

    if (!child.pid) {
      spawnError = `${label} 没能启动（没有 pid）`
      finish(null, null)
    }
  })
}

/** One-at-a-time queue: the next task starts only after the previous settles. */
let queueTail = Promise.resolve()

/**
 * Run `task` after every previously queued task has settled.
 * A rejected task does not poison the queue.
 */
export function withLock(task) {
  const result = queueTail.then(() => task())
  queueTail = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

/** Remaining milliseconds until `deadline`, never below {@link MIN_SLICE_MS}. */
export function remainingMs(deadline) {
  return Math.max(MIN_SLICE_MS, deadline - Date.now())
}
