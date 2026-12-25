/**
 * dsh-plugin-cookie-guard — 宿主半边入口。
 *
 * **问题**（2026-11-06 真机崩溃的根因）：官方 `@deepseek-ai/dsh-client-connection`
 * 把本地鉴权 Cookie 命名成 `dsh-auth-<sha256(host:port)>`、Max-Age 30 天；桌面宿主
 * 每次启动都 `--port 0`（随机端口），于是**每启动一次就多一条永不重用、也不会被删的
 * Cookie**。浏览器匹配 Cookie 不看端口，它们全都会塞进同一个 `Cookie` 请求头；攒到
 * 约 71 条（≈16KB）就超过 Node `maxHeaderSize`（16384），本地欢迎页请求被
 * `431 Request Header Fields Too Large` 顶掉 —— 桌面壳随后在 connectDesktopWelcome
 * 抛 "Web authentication failed" 退出，重试无效。
 *
 * **做法**：只在宿主**本次响应真的签发新 Cookie** 的那一刻，把请求里带来的、
 * 不属于本次签发的 `dsh-auth-*` 全部置为过期（`Max-Age=0; Path=/`）。官方校验只认
 * 当前 authority 的名字（且 payload.authority 必须相等），旧名字本来就不可能通过，
 * 所以作废它们**不改变任何行为**，只是不再让废数据占用请求头。
 *
 * **边界**：不碰官方文件、不改 Cookie 格式、不改有效期；官方接口变了就自动降级为
 * "什么都不做"（只记一条 warn），不会把宿主拖挂。
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { attachGuard } from './src/guard.js'

export const name = 'cookie-guard'

/** webServer 给钩子，tools 给状态工具。 */
export const inject = ['webServer', 'tools']

export const VERSION = '0.2.1'

const LOG_MAX_BYTES = 256 * 1024

/** `$DSH_HOME`（默认 `~/.dsh`）。 */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/**
 * 追加一行日志（超过上限轮转成 `.1`），任何 IO 错误都吞掉。
 *
 * **为什么必须有落盘日志**：0.2.0 那次"看起来挂上了、其实一条都没清"，
 * 就是因为计数只在内存里、重启即清零，事后完全无法判断它有没有干活。
 */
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
      // 日志失败不影响钩子。
    }
  }
}

/**
 * `cookie_guard` 工具定义（单独导出，便于用测试盯住 schema 形状）。
 *
 * 注意：`output.schema` **不许写联合类型**（`type: ['number','null']` 这种）——
 * 宿主 `ctx.tools.register()` 只接受单个 type 字符串，写成数组会直接抛
 * `UNSUPPORTED_SCHEMA`，而异常被我们吞掉时就是"插件在、工具 0 个"的静默失败
 * （见 DSH 插件规范「output.schema 不许写联合类型」）。可空字段只写说明。
 */
export function toolDefinition(state) {
  return {
    name: 'cookie_guard',
    description: '查本地鉴权 Cookie 防爆是否生效：响应钩子挂上没有、至今作废了几条旧 Cookie。只读。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          plugin: { type: 'string' },
          version: { type: 'string' },
          attached: { type: 'boolean' },
          reason: { type: 'string', description: '未挂上时的原因，空串表示正常' },
          sweeps: { type: 'number' },
          expired: { type: 'number' },
          lastAt: { description: '最近一次作废的时间（毫秒时间戳），0 表示还没有' },
          maxIncoming: { type: 'number', description: '单次请求里见过的最多 dsh-auth-* 条数（约 71 = 431 临界点）' },
          logFile: { type: 'string', description: '落盘日志路径（跨重启可查）' },
        },
        required: ['plugin', 'version', 'attached', 'reason', 'sweeps', 'expired'],
      },
      render(_args, value) {
        const head = value?.attached
          ? `cookie-guard ${value.version}：已挂上响应钩子`
          : `cookie-guard ${value.version}：未挂上（${value?.reason || '原因未记录'}）`
        const tail = value?.expired
          ? `；至今作废 ${value.expired} 条旧 Cookie（${value.sweeps} 批）`
          : '；至今还没需要作废的旧 Cookie'
        const warn = (value?.maxIncoming ?? 0) >= 10
          ? `\n⚠ 单次请求最多见到 ${value.maxIncoming} 条 dsh-auth-*（约 71 条就 431）`
          : ''
        return [{ type: 'text', text: `${head}${tail}${warn}\n日志：${value?.logFile ?? ''}` }]
      },
    },
    async execute() {
      return { plugin: 'cookie-guard', version: VERSION, ...state, lastAt: state.lastAt ?? 0, logFile: state.logFile ?? '' }
    },
  }
}

export function apply(ctx) {
  const state = { attached: false, reason: '', sweeps: 0, expired: 0, lastAt: null, maxIncoming: 0, logFile: '' }
  const logFile = path.join(dshHome(), 'cookie-guard', 'guard.log')
  state.logFile = logFile
  const log = createLog(logFile)

  try {
    const server = ctx.webServer?.server
    if (server === undefined || typeof server.prependListener !== 'function') {
      state.reason = 'webServer.server 不可用（宿主接口变了？）'
      ctx.logger?.warn?.(`cookie-guard: ${state.reason}；本次不清理，不影响启动`)
      log(`${VERSION} 未挂上：${state.reason}`)
    } else {
      const detach = attachGuard(server, (names) => {
        state.sweeps += 1
        state.expired += names.length
        state.lastAt = Date.now()
        ctx.logger?.info?.(`cookie-guard: 作废 ${names.length} 条旧的本地鉴权 Cookie`)
        log(`作废 ${names.length} 条旧 Cookie（累计 ${state.expired}）：${names.slice(0, 6).map((n) => n.slice(-8)).join(',')}`)
      }, (count) => {
        // 只在"见过的最大值变高"时记一行：正常情况它一直是 1~2，日志不会被刷爆。
        if (count <= (state.maxIncoming ?? 0)) return
        state.maxIncoming = count
        if (count > 1) log(`请求头里出现 ${count} 条 dsh-auth-*（这个数字到约 71 就是 431 的临界点）`)
      })
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => detach(), 'cookie-guard: response hook')
      }
      state.attached = true
      log(`${VERSION} 已挂上响应钩子（日志 ${logFile}）`)
    }
  } catch (error) {
    state.reason = error?.message ?? String(error)
    ctx.logger?.warn?.(`cookie-guard: 装上失败，跳过（不影响启动）：${state.reason}`)
    log(`${VERSION} 装上失败：${state.reason}`)
  }

  try {
    ctx.tools?.register?.(toolDefinition(state))
  } catch (error) {
    ctx.logger?.warn?.(`cookie-guard: 状态工具注册失败：${error?.message ?? error}`)
  }
}
