/**
 * dsh-plugin-client-guard — **写盘前**拦住非法 client.js。
 *
 * ## 它补的是哪一半
 *
 * 安全机制有两半：
 *   - **防开不起来**：`crash-guard`（崩了以后把 profile 接回去）；
 *   - **防被会话搞崩**：本插件。
 *
 * 原来的"防搞崩"只有 `pnpm run check` 里的 `[client]` 段——**提交时**才跑。
 * 2026-11-24 的真机崩溃证明这不够：子智能体在 10:13:31 把
 * `plugins/toolbox-panels-sdk/client.js` 写到一半，HMR 立刻把它拉进渲染器，
 * 10:14:28 `web boot: 2 entries did not activate`（另一个是 `toolbox-console`），
 * 崩溃保护把 profile 摘成 2 个 bundle。**闸门一次都没跑过，因为还没提交。**
 *
 * ## 它怎么拦
 *
 * 宿主 `@deepseek-ai/dsh-tools` 的 `tools.guard(fn)` 在**工具派发前**同步执行，
 * 拿到 `{ name, arguments }`。对 `write` / `edit` 落到 client bundle 的调用：
 *   1. 算出"写完之后文件会是什么"（`write` 取 content；`edit` 在现有内容上做替换）；
 *   2. 用与 `tools/check-client-bundles.mjs` **同一套 stub** 真跑 `load()` + `factory()` + `apply()`；
 *   3. 过不了就**拒绝这次写入**，理由里带具体错误。
 *
 * 半成品因此到不了磁盘，HMR 也就拉不到——崩溃在源头被掐掉，而不是崩了再修。
 *
 * ## 边界（诚实写下来）
 *
 * - **只拦 client bundle**（`exports["./client"]` 指向的文件），普通源码/文档不碰；
 * - **拿不准就放行**：`old_string` 找不到、`replace_all` 有歧义、读不到当前文件——
 *   这些工具自己会报错，闸门不抢它的活；
 * - **内部错误一律放行**：闸门绝不能把工具调用搞崩；
 * - **`apply()` 的异步失败判不了**（同步闸门等不了 Promise），仍由提交前的 `check` 兜住；
 * - **跨 bundle 的顶层 `const` 撞名**单文件判不出来，也由提交前的 `check` 兜住；
 * - **stub 模块拿不到时降级为"只查语法"**（仍能拦住"文件写了一半"），并在日志里写明。
 */
import { appendFileSync, mkdirSync, statSync, renameSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { decideWrite } from './src/decide.js'

export const name = 'client-guard'

/** 硬依赖 `tools`：闸门挂在 `tools.guard()` 上。 */
export const inject = ['tools']

const VERSION = '0.2.0'
const LOG_MAX_BYTES = 256 * 1024

/** `$DSH_HOME`（默认 `~/.dsh`）。 */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/** 追加一行日志；超过上限先轮转成 `.1`。任何 IO 错误都吞掉（日志不能影响闸门）。 */
function createLog(file) {
  let ready = false
  return (line) => {
    try {
      if (!ready) {
        mkdirSync(path.dirname(file), { recursive: true })
        ready = true
      }
      try {
        if (statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.1`)
      } catch {
        // 文件还不存在：正常。
      }
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
    } catch {
      // 日志失败不影响闸门。
    }
  }
}

/**
 * 载入与 `pnpm run check` 同一套 stub。
 *
 * 插件是 `link:` 装进 profile 的（junction 指向本仓库），所以相对路径能解析到
 * `src/client-bundle-stubs.mjs`。拿不到（例如从 npm 装的独立副本）就返回 null，
 * 闸门降级为"只查语法"——**不假装自己验了全套**。
 */
async function loadStubs() {
  const url = new URL('./src/client-bundle-stubs.mjs', import.meta.url)
  try {
    return await import(url.href)
  } catch {
    return null
  }
}

export async function apply(ctx, config = {}) {
  const logFile = typeof config?.logFile === 'string' && config.logFile.trim() !== ''
    ? config.logFile.trim()
    : path.join(dshHome(), 'client-guard', 'guard.log')
  const log = createLog(logFile)

  const stubs = await loadStubs()
  const stats = { checks: 0, denied: 0, reloadBlocks: 0, lastDenial: null, lastDenialAt: null }

  if (stubs === null) {
    log('stub 模块拿不到（src/client-bundle-stubs.mjs）：闸门降级为只查语法')
    ctx.logger?.warn?.('client-guard: 拿不到 stub 模块，闸门降级为只查语法（仍能拦住写了一半的文件）')
  } else {
    log(`已加载：stub 齐全（load + factory + apply 全验），日志 ${logFile}`)
  }

  const tools = ctx.tools
  if (!tools || typeof tools.guard !== 'function') {
    log('宿主没有提供 tools.guard()：本次装不了闸门')
    ctx.logger?.warn?.('client-guard: 宿主没有提供 tools.guard()，闸门未安装')
    return
  }

  try {
    tools.guard((exec) => {
      let decision
      try {
        decision = decideWrite(exec, { stubs })
      } catch (error) {
        // 闸门绝不能把工具调用搞崩：内部错误一律放行，只记一笔。
        log(`内部错误（本次放行）：${String(error?.message ?? error)}`)
        return undefined
      }
      if (decision.action !== 'deny') return undefined
      stats.denied += 1
      if (decision.kind === 'reload') stats.reloadBlocks += 1
      stats.lastDenial = decision.reason
      stats.lastDenialAt = new Date().toISOString()
      // 只记前 200 字符：pwsh 的命令可能很长（真机踩过：整段 here-string 被抄进日志）。
      const target = String(exec?.arguments?.file_path ?? exec?.arguments?.command ?? '?').slice(0, 200)
      log(`拒绝[${decision.kind}] ${String(exec?.name)} → ${target}`)
      return decision.reason
    })
    log('闸门已安装（tools.guard）')
  } catch (error) {
    log(`注册闸门失败：${String(error?.message ?? error)}`)
    ctx.logger?.warn?.(`client-guard: 注册闸门失败：${String(error?.message ?? error)}`)
    return
  }

  // 只读状态：装没装上、拦过几次、最近一次为什么拦。
  tools.register({
    name: 'client_guard_status',
    description: '只读：client-guard 闸门是否生效、拦过几次写入、最近一次拒绝的理由',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          plugin: { type: 'string' },
          version: { type: 'string' },
          mode: { type: 'string' },
          denied: { type: 'number' },
          reloadBlocks: { type: 'number' },
          lastDenialAt: { type: 'string' },
          lastDenial: { type: 'string' },
          logFile: { type: 'string' },
        },
        required: ['plugin', 'version', 'mode', 'denied'],
      },
      render(args, value) {
        const lines = [
          `${value?.plugin} ${value?.version}：闸门${value?.mode === 'full' ? '全验（load + factory + apply）' : '降级（只查语法）'}`,
          `已拒绝 ${value?.denied ?? 0} 次（其中"让渲染器重载" ${value?.reloadBlocks ?? 0} 次）`,
        ]
        if (value?.lastDenial) lines.push(`最近一次（${value.lastDenialAt}）：\n${value.lastDenial}`)
        lines.push(`日志：${value?.logFile}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute() {
      return {
        plugin: 'dsh-plugin-client-guard',
        version: VERSION,
        mode: stubs === null ? 'syntax-only' : 'full',
        denied: stats.denied,
        reloadBlocks: stats.reloadBlocks,
        lastDenialAt: stats.lastDenialAt ?? '',
        lastDenial: stats.lastDenial ?? '',
        logFile,
      }
    },
  })
}
