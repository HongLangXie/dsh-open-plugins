/**
 * dsh-plugin-ui-guard — **工具派发前**机械拒绝"用 pwsh/bash 驱动真桌面"的调用。
 *
 * ## 它补的是哪一半
 *
 * 仓库 `AGENTS.md` 铁律 7 早就写明了：绝对禁止 Win32 抢焦点 / 真实鼠标键盘。
 * 但那条禁令**只活在对话上下文里**——上下文一长（压缩、换会话、子智能体）就失效。
 * 2026-11 实测：有个会话反复用 `pwsh` 内联 C# + `user32.dll` 做
 * `SetForegroundWindow` / `SetCursorPos` / `mouse_event`，抢走使用者的前台焦点
 * 并移动他的真实鼠标，**已投诉两次**。
 *
 * 所以这里把它做成**机械闸门**：不靠模型"记得"，而是根本不把那种调用派发出去。
 *
 * ## 它怎么拦
 *
 * 宿主 `@deepseek-ai/dsh-tools` 的 `tools.guard(fn)` 在**工具派发前**同步执行，
 * 拿到 `{ name, arguments }`；回调返回**字符串**就表示"拒绝，这就是理由"，
 * 返回 `undefined` 表示放行。判定逻辑全在 `src/decide.js`（纯函数，可单测、可校准）。
 *
 * ## 边界（诚实写下来）
 *
 * - **只看 `pwsh` / `bash` 的 `arguments.command`**：`arguments.command` 不是字符串就放行；
 *   `write` / `edit` / `grep` / `read` 等工具一眼都不看。
 * - **拿不准就放行**：判据是"声明位"与"调用位"，不是"命令里出现某个 API 名"——
 *   否则 `Select-String -Pattern 'SetCursorPos'`、提交信息里列举禁令都会被误伤
 *   （700 条真机命令上校准过：命中 36 条该拦的，检索类误伤 0 条）。
 * - **内部错误一律放行**：闸门绝不能把工具调用搞崩，出错只记一笔日志。
 * - **已知缺口**：`plugins/vpn` 的 EasyConnect 自动登录在**插件进程内**跑
 *   （`child_process` 直接调客户端），不经过工具派发，guard 拦不到。详见 README。
 */
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path, { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { decideUi, SCRIPT_MAX_CHARS } from './src/decide.js'
import { applyToolResult, looksFailed, REMIND_REASON, takeReminder } from './src/remind.js'

export const name = 'ui-guard'

/** 硬依赖 `tools`：闸门挂在 `tools.guard()` 上，状态工具挂在 `tools.register()` 上。 */
export const inject = ['tools']

/**
 * 插件版本号：**从同目录 `package.json` 读**，不手写常量。
 *
 * 原先这里是 `const VERSION = '0.1.0'`，而 `package.json` 早就升到 0.2.0 ——
 * 状态工具于是长期报旧版本号，2026-12-02 排查闸门时据此误判"没生效"（真机已拦）。
 * 读不到就退回 `'unknown'`：**不许因为读不到让插件挂掉**（闸门本身比版本号重要）。
 */
const HERE = dirname(fileURLToPath(import.meta.url))
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
})()

/** 拒绝记录上限：超了就只留最新 500 条（有界，别让日志无限长）。 */
const LOG_MAX_LINES = 500

/** 状态里"最近几次拒绝"取几条。 */
const RECENT_LIMIT = 5

/**
 * 拒绝记录里的命令预览：**双端 + 原长 + 短哈希**。
 *
 * 为什么不再只留前 80 字：真机上 pwsh 命令可能是一整段 here-string，而命中的关键词
 * 常在中间偏后（例如 `; node -e "..."` 的后半段）。2026-12-02 有一条拒绝记录的 `cmd`
 * 被截成 80 字、payload 一个字符都没留下，查"是正常拦截还是误伤"花了半小时。
 */
const CMD_HEAD = 300
const CMD_TAIL = 120
/** sha1 留前 12 位：够在解压后的会话里精确定位原文，又不占日志。 */
const CMD_SHA_LEN = 12

/**
 * 门路 B 的 reader：闸门里**同步**读脚本内容（`decide.js` 自己不碰盘）。
 *
 * **有界读**：只读前 `SCRIPT_MAX_CHARS + 1` 字节。闸门是同步的，`readFileSync` 会把整份文件
 * 一次性读进内存 —— 万一那条命令要跑的是一个几百 MB 的日志/镜像，工具派发就会被卡住。
 * 多读 1 字节是为了让 `decide.js` 知道"文件比上限长"（它会截断判并记一条 info）。
 *
 * 读不出来（文件不存在 / 没权限 / 是目录）就抛：由 `decide.js` 兜成
 * "本次放行 + 一条 `script-unreadable` 的 error 日志"，绝不把工具调用搞崩。
 */
function readScriptFile(file) {
  try {
    const fd = openSync(file, 'r')
    try {
      const buffer = Buffer.allocUnsafe(SCRIPT_MAX_CHARS + 1)
      const read = readSync(fd, buffer, 0, buffer.length, 0)
      return buffer.subarray(0, read).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    throw new Error(`readFileSync(${file}) 失败：${String(error?.message ?? error)}`)
  }
}

/**
 * 拒绝记录里的命令字段：**按工具取**。
 *
 * shell 取 `command`；`write` / `edit` 取 `file_path` —— 否则写脚本那条拒绝记录里
 * 预览会是空串，事后复核看不出拦的是哪个文件。
 *
 * 返回（`cmd` 与 `cmdHead` 相同，前者只为向后兼容老的日志读法）：
 * `cmd` / `cmdHead` 前 300 字、`cmdTail` 后 120 字、`cmdLength` 原长、`cmdSha1` 整条 sha1 前 12 位。
 * 取不到内容就返回 `{ cmd: '' }`，不产生半截字段。
 *
 * **绝不抛**：闸门在这里之外没有 try，读 `arguments` 的 getter 抛异常会把工具调用搞崩。
 */
function commandFieldsOf(exec) {
  try {
    const args = exec?.arguments
    if (!args || typeof args !== 'object') return { cmd: '' }
    const text = typeof args.command === 'string'
      ? args.command
      : (typeof args.file_path === 'string' ? args.file_path : '')
    if (text === '') return { cmd: '' }
    const head = text.length > CMD_HEAD ? text.slice(0, CMD_HEAD) : text
    return {
      cmd: head,
      cmdHead: head,
      cmdTail: text.slice(-CMD_TAIL),
      cmdLength: text.length,
      cmdSha1: createHash('sha1').update(text, 'utf8').digest('hex').slice(0, CMD_SHA_LEN),
    }
  } catch {
    return { cmd: '' }
  }
}

/** `$DSH_HOME`（默认 `~/.dsh`）。 */
function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/**
 * 有界日志：每行一个 JSON（`type` 区分 info / deny / error）。
 *
 * 为什么整份重写而不是只追加：上限 500 行，文件很小（每条几十字节），
 * 重写的代价可以忽略；而"追加 + 定期截断"会让行数在两次截断之间无限涨，
 * 与"最多保留 500 行"的字面要求不符。
 *
 * 任何 IO 错误都吞掉 —— 日志绝不能影响闸门。
 */
function createLog(file) {
  let lines = null
  const load = () => {
    if (lines !== null) return lines
    lines = []
    try {
      const text = readFileSync(file, 'utf8')
      lines = text.split('\n').filter((line) => line.trim() !== '')
    } catch {
      // 文件还不存在：正常。
    }
    return lines
  }

  return {
    file,
    /** 追加一条；超上限只留最新 500 条。 */
    push(entry) {
      try {
        mkdirSync(path.dirname(file), { recursive: true })
        const all = load()
        all.push(JSON.stringify({ at: new Date().toISOString(), ...entry }))
        if (all.length > LOG_MAX_LINES) all.splice(0, all.length - LOG_MAX_LINES)
        writeFileSync(file, `${all.join('\n')}\n`, 'utf8')
      } catch {
        // 日志失败不影响闸门。
      }
    },
    /** 读回记录（解析失败的行跳过）。 */
    entries() {
      return load().map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      }).filter((entry) => entry && typeof entry === 'object')
    },
  }
}

export async function apply(ctx, config = {}) {
  const logFile = typeof config?.logFile === 'string' && config.logFile.trim() !== ''
    ? config.logFile.trim()
    : path.join(dshHome(), 'ui-guard', 'guard.log')
  const log = createLog(logFile)

  const stats = { denied: 0, mounted: false, lastDenial: null, lastDenialAt: null }

  /**
   * 解禁状态（使用者 2026-12-05 定）：**解禁一次，到他发下一条消息前一直有效**。
   *
   * 判据用 `turn/start`：使用者发消息 → 新回合开始 → 解禁自动失效。
   * 不是"每条命令确认一次"（那样等于没有闸门，只是烦人）。
   */
  let unlock = null

  /** 连续失败熔断状态（宪法铁律 9 的机械半边）：`{ streak, reminded }`。 */
  let remindState = { streak: 0, reminded: false }

  const tools = ctx?.tools
  if (!tools || typeof tools.guard !== 'function') {
    log.push({ type: 'info', msg: '宿主没有提供 tools.guard()：闸门未安装' })
    ctx?.logger?.warn?.('ui-guard: 宿主没有提供 tools.guard()，闸门未安装')
    return
  }

  try {
    tools.guard((exec) => {
      // 闸门内部任何异常一律放行：闸门绝不能把工具调用搞崩（2026-12-05 两次死锁的教训）。
      try {
      // 计划表协议（宪法铁律 10）：改文件 / 跑命令之前必须有「计划表 + 已开始的节点」。
      // 读文件、检索、看网页不受限（探索不需要计划）。
      // 计划表是**自愿**用的（宪法铁律 10）：不做硬闸门——死板的闸门会连自己都卡住
      // （2026-12-05 两次死锁的教训）。这里只保留"改文件/跑命令"的判定变量，供日志用。
      const toolName = String(exec?.name ?? '')
      void toolName

      // 连续失败熔断（宪法铁律 9）：先提醒"上报卡点"，只拒一次，下一次放行。
      const remind = takeReminder(remindState)
      if (remind.remind) {
        remindState = remind.state
        log.push({ type: 'remind', tool: String(exec?.name ?? '?') })
        return REMIND_REASON
      }

      let decision
      try {
        // 注入 reader 与 env：门路 B 要读被执行的脚本文件再判（decide.js 自己不碰盘、不读 process.env）。
        decision = decideUi(exec, { readFile: readScriptFile, env: process.env })
      } catch (error) {
        // 闸门绝不能把工具调用搞崩：内部错误一律放行，只记一笔。
        log.push({ type: 'error', msg: `内部错误（本次放行）：${String(error?.message ?? error)}` })
        return undefined
      }
      if (!decision || decision.action !== 'deny') {
        // 放行也可能带 notes：路径解析不到（unresolved）、脚本读不出来（error）。
        for (const note of Array.isArray(decision?.notes) ? decision.notes : []) {
          if (!note || typeof note !== 'object') continue
          log.push({
            type: note.type === 'error' ? 'error' : 'info',
            tool: String(exec?.name ?? '?'),
            ...(note.kind ? { kind: String(note.kind) } : {}),
            ...(note.type === 'unresolved' ? { unresolved: true } : {}),
            ...(note.path ? { path: String(note.path) } : {}),
            msg: String(note.msg ?? ''),
          })
        }
        return undefined
      }

      // 解禁：使用者已同意，且他还没发新消息 → 放行（留痕，便于事后复核）。
      if (unlock) {
        log.push({
          type: 'unlock-allow',
          tool: String(exec?.name ?? '?'),
          kind: String(decision.kind ?? '?'),
          ...commandFieldsOf(exec),
        })
        return undefined
      }

      stats.denied += 1
      stats.lastDenialAt = new Date().toISOString()
      stats.lastDenial = decision.reason
      // 宿主契约里已有这两个身份：`exec.callId`（哪一次调用）、`exec.agent?.id`（哪个会话/子智能体）。
      // 子智能体的自测 harness 撞上闸门时，没有 sessionId 就只能去翻会话记录。
      const callId = typeof exec?.callId === 'string' ? exec.callId : ''
      const sessionId = typeof exec?.agent?.id === 'string' ? exec.agent.id : ''
      log.push({
        type: 'deny',
        tool: String(exec?.name ?? '?'),
        kind: String(decision.kind ?? '?'),
        ...(callId !== '' ? { callId } : {}),
        ...(sessionId !== '' ? { sessionId } : {}),
        ...(decision.path ? { path: String(decision.path) } : {}),
        ...commandFieldsOf(exec),
      })
      return decision.reason
      } catch (error) {
        log.push({ type: 'error', msg: `闸门内部错误（本次放行）：${String(error?.message ?? error)}` })
        return undefined
      }
    })
    stats.mounted = true
    log.push({ type: 'info', msg: `闸门已安装（tools.guard），日志 ${logFile}` })

    // 使用者发新消息（新回合开始）→ 解禁自动失效。
    if (typeof ctx?.on === 'function') {
      try {
        ctx.on('session/event', (_session, event) => {
          if (!event || typeof event.type !== 'string') return
          if (event.type === 'turn/start') {
            if (unlock) {
              unlock = null
              log.push({ type: 'info', msg: '解禁已失效（新回合开始）' })
            }
            remindState = { streak: 0, reminded: false }
            return
          }
          // 连续失败熔断：`isError` 或正文里的非零退出码都算失败（实测 pwsh 非零退出 isError 仍是 false）。
          if (event.type === 'tool/result') {
            remindState = applyToolResult(remindState, looksFailed(event?.data?.message))
          }
        })
      } catch (error) {
        log.push({ type: 'error', msg: `注册 session/event 失败：${String(error?.message ?? error)}` })
      }
    }
  } catch (error) {
    log.push({ type: 'error', msg: `注册闸门失败：${String(error?.message ?? error)}` })
    ctx?.logger?.warn?.(`ui-guard: 注册闸门失败：${String(error?.message ?? error)}`)
    return
  }

  if (typeof tools.register !== 'function') {
    log.push({ type: 'info', msg: '宿主没有提供 tools.register()：状态工具未注册' })
    return
  }

  // 只读状态：装没装上、拦过几次、最近 5 次为什么拦。
  tools.register({
    name: 'ui_guard_status',
    description: '只读：ui-guard 闸门是否已挂上、至今拒绝几次、最近 5 次拒绝记录（工具名/类型/时间/命令预览）',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          plugin: { type: 'string' },
          version: { type: 'string' },
          mounted: { type: 'boolean' },
          denied: { type: 'number' },
          logFile: { type: 'string' },
          recent: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                at: { type: 'string' },
                tool: { type: 'string' },
                kind: { type: 'string' },
                cmd: { type: 'string' },
              },
            },
          },
        },
        required: ['plugin', 'version', 'mounted', 'denied'],
      },
      render(args, value) {
        const lines = [
          `${value?.plugin} ${value?.version}：闸门${value?.mounted === true ? '已挂上（tools.guard）' : '未挂上'}`,
          `至今拒绝 ${value?.denied ?? 0} 次`,
        ]
        const recent = Array.isArray(value?.recent) ? value.recent : []
        if (recent.length) {
          lines.push('最近几次：')
          for (const item of recent) {
            lines.push(`  ${item.at} [${item.kind}] ${item.tool} → ${item.cmd}`)
          }
        } else {
          lines.push('最近没有拒绝记录。')
        }
        lines.push(`日志：${value?.logFile}`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute() {
      const denials = log.entries().filter((entry) => entry.type === 'deny')
      return {
        plugin: 'dsh-plugin-ui-guard',
        version: VERSION,
        mounted: stats.mounted,
        // 以落盘记录为准（进程重启后仍能回答"至今拒绝几次"）；本进程计数只作兜底。
        denied: denials.length > 0 ? denials.length : stats.denied,
        logFile,
        recent: denials.slice(-RECENT_LIMIT).reverse().map((entry) => ({
          at: String(entry.at ?? ''),
          tool: String(entry.tool ?? '?'),
          kind: String(entry.kind ?? '?'),
          cmd: String(entry.cmd ?? ''),
        })),
      }
    },
  })
  log.push({ type: 'info', msg: '状态工具已注册：ui_guard_status' })

  // 解禁工具：使用者同意后调用；解禁到"他发下一条消息"为止（turn/start 自动失效）。
  tools.register({
    name: 'guard_unlock',
    description:
      '解禁 ui-guard 闸门：解禁后，在使用者发送下一条消息前，闸门不再拦截（不是每条命令确认一次）。**必须先征得使用者同意**再调用——先弹确认卡（ask_user_question），他点了同意才调这个工具。',
    parameters: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: '必须显式 true（表示使用者已同意）' },
        reason: { type: 'string', description: '为什么需要解禁（写进日志，便于事后复核）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          summary: { type: 'string' },
          unlocked: { type: 'boolean' },
        },
        required: ['ok', 'summary'],
      },
      render(_args, value) {
        return [{ type: 'text', text: String(value?.summary ?? '') }]
      },
    },
    async execute(args) {
      if (args?.confirm !== true) {
        return {
          ok: false,
          summary: '还没解禁：要显式 confirm: true，并且必须先征得使用者同意（弹确认卡）。',
          unlocked: unlock !== null,
        }
      }
      unlock = Date.now()
      log.push({ type: 'unlock', reason: String(args?.reason ?? '').slice(0, 200) })
      return { ok: true, summary: '已解禁：在你发送下一条消息前，闸门不再拦截。', unlocked: true }
    },
  })
  log.push({ type: 'info', msg: '解禁工具已注册：guard_unlock' })
}
