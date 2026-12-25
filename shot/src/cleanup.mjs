/**
 * shot/src/cleanup.mjs —— 收尾：**把那个 headless 浏览器彻底收干净**。
 *
 * 负责：从 CDP 拿真正的浏览器 pid、按 pid 杀进程树、按 profile 路径兜底扫杀、
 *       等进程退出、删临时 profile（删后复查，删不掉就重试）、把残留写成人话。
 *
 * 边界：只管"进程与临时目录"，不碰 CDP 业务调用（截图流程在 capture.mjs）；
 *       不读页面、不写截图文件。所有函数都只在被调用时动作，顶层无副作用。
 *
 * 为什么这么麻烦（2026-11-25 真机实测）：
 *   - `spawn('msedge.exe', …)` 起的是 Edge 的**启动器**，它把浏览器拉起来后自己先退出；
 *     启动器 pid 既不是浏览器 pid，也不在它的进程树里 → `taskkill /PID <启动器>` 杀不到
 *     真正在写 profile 的那个进程，目录删完又被写回来（一次留过 704 文件 / 43 MB）。
 *   - 所以主路是 `SystemInfo.getProcessInfo` 拿 `type === 'browser'` 的 pid 再 `/T /F`；
 *     兜底是按 profile 路径扫命令行（**绝不按镜像名杀**，那会误伤使用者自己的 Edge）。
 *   - 删目录要"删 → 等 400ms 复查 → 还在就再来一轮"，因为子进程会在 `rmSync` 返回后又写文件。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'

/** 删目录时每轮之间的等待：给子进程一点时间把句柄放掉。 */
const RECHECK_MS = 400

/** 删目录的总预算：超过就放弃并如实报告（不无限重试）。 */
const CLEANUP_BUDGET_MS = 5000

/** 等启动器退出的上限。 */
const EXIT_WAIT_MS = 1500

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 从 CDP 拿**真正的浏览器进程** pid（`type === 'browser'` 那条）。
 * 拿不到就返回 null，由调用方走"按 profile 路径扫杀"的兜底。
 *
 * @param {{ send: Function } | null} cdp
 * @returns {Promise<number | null>}
 */
export async function browserPidOf(cdp) {
  if (!cdp) return null
  try {
    const info = await cdp.send('SystemInfo.getProcessInfo')
    const list = Array.isArray(info?.processInfo) ? info.processInfo : []
    const hit = list.find((item) => item && item.type === 'browser')
    return Number.isInteger(hit?.id) ? hit.id : null
  } catch {
    return null
  }
}

/** 按 pid 杀整棵进程树（`/T` 连子进程一起）。 */
export function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    // windowsHide 不能省：taskkill.exe 是控制台程序（Subsystem=3），宿主是 GUI 进程（Subsystem=2），
    // 不带它 Windows 会**新建一个控制台窗口并抢走前台焦点**（2026-11-26 对照实验已复现）。
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
    })
  } catch {
    /* 兜底失败就算了，后面还会按 profile 路径再扫一遍 */
  }
}

/**
 * 按 **profile 路径**杀进程：只杀命令行里带这个临时目录的进程。
 *
 * 绝不按镜像名（msedge.exe）杀 —— 那会误伤使用者自己开着的 Edge。
 * 路径通过环境变量传进 PowerShell，避免反斜杠/引号在命令行里被吃掉。
 */
export function killByProfile(profileDir) {
  if (process.platform !== 'win32' || !profileDir) return
  const script = [
    '$p = $env:DSH_SHOT_PROFILE;',
    'if (-not $p) { exit 0 };',
    'Get-CimInstance Win32_Process |',
    '  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($p) } |',
    '  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
  ].join(' ')
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore',
      timeout: 8000,
      windowsHide: true,
      env: { ...process.env, DSH_SHOT_PROFILE: profileDir },
    })
  } catch {
    /* 兜底失败就算了，最终会写 cleanupWarning */
  }
}

/** 数一个目录里还剩多少文件（只用于把"残留了多少"写清楚；数不清就返回 -1）。 */
export function countFiles(dir) {
  let total = 0
  const walk = (current) => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(current, entry.name))
      else total += 1
    }
  }
  try {
    walk(dir)
    return total
  } catch {
    return -1
  }
}

/**
 * 删临时 profile：删 → 等 400ms 复查 → 还在就再来一轮（最多 8 轮 / 5 秒）。
 *
 * 第 2 轮仍存在时调一次 `onStuck()`（按 profile 路径杀进程），再继续删。
 *
 * @param {string} dir
 * @param {{ onStuck?: () => void }} [options]
 * @returns {Promise<{ removed: boolean, attempts: number, remainingFiles: number }>}
 */
export async function removeProfileDir(dir, { onStuck } = {}) {
  const startedAt = Date.now()
  let attempts = 0
  for (;;) {
    attempts += 1
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 这一轮没删掉也继续：下一轮可能就放开了 */
    }
    await delay(RECHECK_MS)
    if (!existsSync(dir)) return { removed: true, attempts, remainingFiles: 0 }
    if (attempts === 2 && typeof onStuck === 'function') onStuck()
    if (attempts >= 8 || Date.now() - startedAt >= CLEANUP_BUDGET_MS) {
      return { removed: false, attempts, remainingFiles: countFiles(dir) }
    }
  }
}

/** 等子进程真的退出（最多 `timeoutMs`）；返回 true = 已退出。 */
export function waitForChildExit(child, timeoutMs = EXIT_WAIT_MS) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        child.removeListener('exit', onExit)
      } catch {
        /* 忽略 */
      }
      resolve(value)
    }
    const onExit = () => finish(true)
    timer = setTimeout(() => finish(false), Math.max(100, timeoutMs))
    child.once('exit', onExit)
  })
}

/** 杀启动器本身：先礼貌 kill，Windows 上再 `taskkill /T /F`。 */
export function killTree(child) {
  if (!child || typeof child.kill !== 'function') return
  try {
    child.kill()
  } catch {
    /* 已经退出了 */
  }
  if (process.platform === 'win32' && Number.isInteger(child.pid) && child.pid > 0) {
    killPidTree(child.pid)
  }
}

/**
 * 收尾入口：杀浏览器 → 杀启动器 → 等退出 → 删临时 profile。
 *
 * 顺序不能换：先杀**真正的浏览器**（pid 来自 CDP），否则它会在删完之后继续往目录里写。
 *
 * @param {{ child?: object | null, browserPid?: number | null, profileDir?: string | null }} input
 * @returns {Promise<{ cleanupWarning: string | null, exited: boolean, removed: boolean }>}
 *   `cleanupWarning` 为 null 表示"干净收尾"；非空时调用方应原样带进结果。
 */
export async function cleanupBrowser({ child = null, browserPid = null, profileDir = null } = {}) {
  killPidTree(browserPid)
  killTree(child)
  const exited = await waitForChildExit(child, EXIT_WAIT_MS)
  // 拿不到浏览器 pid 时（CDP 没连上/太早失败），先按 profile 路径扫一遍，别等删的时候才发现。
  if (!browserPid && profileDir) killByProfile(profileDir)

  let cleanupWarning = null
  let removed = true
  if (profileDir) {
    let last = await removeProfileDir(profileDir, { onStuck: () => killByProfile(profileDir) })
    // "删掉了"不等于"不会再出现"：真机实测浏览器会在 rmSync 返回后又把目录写回来（714 文件 / 60 MB）。
    // 所以删成功后等 1.5 秒复查，还在就再删一轮；最多补 2 轮（合计 3 轮）。
    for (let round = 0; round < 2 && last.removed; round += 1) {
      await delay(1500)
      if (!existsSync(profileDir)) break
      last = await removeProfileDir(profileDir, { onStuck: () => killByProfile(profileDir) })
    }
    // 最终复查：最后一轮报"删掉了"但目录又出现，也算没删干净（不报 null）。
    if (last.removed && existsSync(profileDir)) {
      last = { removed: false, attempts: last.attempts, remainingFiles: countFiles(profileDir) }
    }
    removed = last.removed
    if (!last.removed) {
      // 不静默：把残留路径与剩余文件数写进结果，下次一眼能看出是"没删掉"而不是"正常"。
      const files = last.remainingFiles >= 0 ? `${last.remainingFiles} 个文件` : '若干文件'
      cleanupWarning = `临时 profile 没删掉（删了 ${last.attempts} 轮，仍有 ${files}）：${profileDir}`
    }
  }
  if (!exited) {
    const note = '浏览器启动器在 1.5 秒内没有退出（已发过 taskkill）'
    cleanupWarning = cleanupWarning ? `${cleanupWarning}；${note}` : note
  }
  return { cleanupWarning, exited, removed }
}
