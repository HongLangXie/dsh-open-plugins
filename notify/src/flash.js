/**
 * 任务栏闪烁：常驻一个 PowerShell 辅助进程，通过 stdin 收 flash / stop / exit。
 *
 * 为什么常驻：每次通知都新起一个 PowerShell 要 2~12 秒，闪烁会迟到；
 * 常驻进程在插件加载时就启动，Add-Type 只做一次，之后一条命令就闪。
 *
 * 只调用 user32!FlashWindowEx（不抢焦点、不挪鼠标、不模拟输入）：
 *   flash → FLASHW_ALL | FLASHW_TIMER（任务栏按钮持续闪黄，直到 stop）
 *   stop  → FLASHW_STOP
 * 非 Windows 平台直接跳过（返回 false）。
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HELPER = fileURLToPath(new URL('./flash.ps1', import.meta.url))

export function createFlasher({ logger, platform = process.platform, spawnImpl = spawn, shell = 'pwsh' } = {}) {
  const warn = (message) => logger?.warn?.(`notify: ${message}`)
  let child = null
  let currentShell = shell
  let disposed = false

  const ensure = () => {
    if (platform !== 'win32' || disposed) return null
    if (child !== null && child.exitCode === null && !child.killed) return child
    try {
      const next = spawnImpl(currentShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
      next.on('error', (error) => {
        warn(`任务栏闪烁辅助进程起不来（${currentShell}）：${error.message}`)
        if (child === next) child = null
        if (currentShell === 'pwsh') {
          currentShell = 'powershell.exe'
          try { next.kill?.() } catch { /* 已退出 */ }
        }
      })
      next.on('exit', () => { if (child === next) child = null })
      next.stderr?.on?.('data', (chunk) => {
        const text = String(chunk).trim()
        if (text !== '') warn(`任务栏闪烁辅助进程：${text.slice(0, 200)}`)
      })
      next.stdout?.on?.('data', () => {})
      child = next
      return next
    } catch (error) {
      warn(`任务栏闪烁辅助进程起不来：${error.message}`)
      child = null
      return null
    }
  }

  const send = (command) => {
    const proc = ensure()
    if (proc === null || proc.stdin === null || proc.stdin === undefined || proc.stdin.destroyed) return false
    try {
      proc.stdin.write(`${command}\n`)
      return true
    } catch (error) {
      warn(`任务栏闪烁命令发送失败：${error.message}`)
      return false
    }
  }

  return {
    start() { return send('flash') },
    stop() { return send('stop') },
    dispose() {
      disposed = true
      const proc = child
      child = null
      if (proc === null) return
      try { proc.stdin?.write?.('exit\n') } catch { /* 已关闭 */ }
      try { proc.kill?.() } catch { /* 已退出 */ }
    },
  }
}
