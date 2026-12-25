/**
 * "Open a login window": start Microsoft Edge with the browser-control extension
 * loaded, on a profile this plugin owns, then wait until the bridge reports the
 * extension attached.
 *
 * Why a browser has to be started at all: the plugin never sees the Youdao
 * session cookie. The user logs in inside that window (captcha / QR code are
 * theirs to complete), and every later operation runs as a same-origin `fetch`
 * in that logged-in tab.
 *
 * Boundaries that are deliberate (docs/设计/youdao.md, "设置页与登录入口"):
 *   - the profile directory is **fixed** (`<DSH_HOME>/edge-dsh-profile`), which
 *     is what makes the second visit skip the login entirely;
 *   - `detached: true, stdio: 'ignore'` + `unref()`: Edge is not a child of this
 *     host, nothing is piped, and the window is not pulled to the foreground;
 *   - **no existing Edge process is touched** - a separate `--user-data-dir`
 *     already gives a separate instance; killing browsers is never acceptable;
 *   - nothing here is Windows-only *in the code path*: on other platforms no
 *     candidate executable exists, so `launchEdge()` answers `launched: false`
 *     with a readable reason instead of throwing.
 */
import { spawn as spawnProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { bridgeStatus } from './bridge.js'

/**
 * Where Edge installs itself on Windows. `(x86)` first because that is where the
 * 64-bit installer puts it on both 32- and 64-bit Windows.
 */
export const EDGE_EXECUTABLES = Object.freeze([
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
])

/** Poll the bridge while Edge boots. Bounded on purpose: 15s, every 500ms. */
export const EDGE_POLL_INTERVAL_MS = 500
export const EDGE_POLL_TIMEOUT_MS = 15_000

const PROFILE_DIR_NAME = 'edge-dsh-profile'
const EXTENSION_SEGMENTS = ['browser-control-extension', 'extension']

/**
 * The dedicated profile directory. Fixed on purpose: "same profile" is the whole
 * reason the second login is not needed.
 * @param {string} dshHome
 */
export function edgeProfileDir(dshHome) {
  return path.join(dshHome, PROFILE_DIR_NAME)
}

/**
 * The unpacked browser-control extension this repo's bridge ships with.
 *
 * Built from `dshHome` instead of a literal `C:\Users\<name>\.dsh\...`, so no
 * user name is ever hard-coded (and `DSH_HOME` being somewhere else keeps
 * working).
 * @param {string} dshHome
 */
export function browserControlExtensionDir(dshHome) {
  return path.join(dshHome, ...EXTENSION_SEGMENTS)
}

/**
 * The argument vector. Every flag is its own array element - a single string
 * would be handed to Edge as one unparsable argument.
 * @param {string} dshHome
 * @returns {string[]}
 */
export function edgeLaunchArgs(dshHome) {
  return [
    `--user-data-dir=${edgeProfileDir(dshHome)}`,
    `--load-extension=${browserControlExtensionDir(dshHome)}`,
    '--no-first-run',
    '--no-default-browser-check',
  ]
}

/**
 * First Edge executable that actually exists on this machine.
 * @param {{ platform?: string, exists?: (file: string) => boolean }} [options]
 * @returns {string} `''` when none (not Windows, or Edge not installed)
 */
export function findEdgeExecutable(options = {}) {
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  if (platform !== 'win32') return ''
  for (const candidate of EDGE_EXECUTABLES) {
    if (exists(candidate)) return candidate
  }
  return ''
}

/**
 * Start Edge detached with the extension loaded. Never throws, never waits.
 *
 * @param {{ dshHome: string, spawn?: Function, exists?: (file: string) => boolean,
 *   platform?: string }} options
 * @returns {{ launched: boolean, exe: string, args: string[], profileDir: string,
 *   extensionDir: string, extensionPresent: boolean, error: string }}
 */
export function launchEdge(options) {
  const dshHome = options.dshHome
  const spawn = options.spawn ?? spawnProcess
  const exists = options.exists ?? existsSync
  const profileDir = edgeProfileDir(dshHome)
  const extensionDir = browserControlExtensionDir(dshHome)
  const base = {
    launched: false,
    exe: '',
    args: [],
    profileDir,
    extensionDir,
    extensionPresent: exists(extensionDir),
    error: '',
  }
  const exe = findEdgeExecutable({ platform: options.platform, exists })
  if (!exe) {
    return {
      ...base,
      error: '没找到 Microsoft Edge（只在 Windows 上自动找 Program Files 里的 msedge.exe）。'
        + '手动打开一个装了浏览器控制扩展的浏览器，登录 note.youdao.com 也可以。',
    }
  }
  const args = edgeLaunchArgs(dshHome)
  try {
    const child = spawn(exe, args, { detached: true, stdio: 'ignore' })
    // A detached child that fails to exec reports it on the child, not to us;
    // without a listener Node would turn that into an uncaught exception.
    if (child && typeof child.on === 'function') child.on('error', () => {})
    if (child && typeof child.unref === 'function') child.unref()
    return { ...base, launched: true, exe, args }
  } catch (error) {
    return { ...base, exe, args, error: `启动 Edge 失败：${String(error?.message ?? error)}` }
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    // Do not hold the host open just to finish a poll.
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
}

/**
 * Wait for the freshly started browser to attach the extension, asking the
 * bridge every `intervalMs` until `timeoutMs` is up.
 *
 * `now` and `sleep` are injected by the suite so the wait is deterministic and
 * instant; production passes neither.
 *
 * @param {{ port?: number, fetchImpl?: typeof fetch, timeoutMs?: number,
 *   intervalMs?: number, now?: () => number, sleep?: (ms: number) => Promise<unknown> }} [options]
 * @returns {Promise<{ ready: boolean, attempts: number, waitedMs: number,
 *   status: Awaited<ReturnType<typeof bridgeStatus>> }>}
 */
export async function waitForBridge(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : EDGE_POLL_TIMEOUT_MS
  const intervalMs = Number.isFinite(options.intervalMs) ? Number(options.intervalMs) : EDGE_POLL_INTERVAL_MS
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? defaultSleep
  const ask = () => bridgeStatus({ port: options.port, fetchImpl: options.fetchImpl, timeoutMs: 3_000 })
  const started = now()
  let attempts = 1
  let status = await ask()
  while (!(status.reachable === true && status.extensionConnected === true) && now() - started < timeoutMs) {
    await sleep(intervalMs)
    attempts += 1
    status = await ask()
  }
  return {
    ready: status.reachable === true && status.extensionConnected === true,
    attempts,
    waitedMs: Math.max(0, now() - started),
    status,
  }
}
