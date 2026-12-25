/**
 * agent 工具层：`page_*`（打开 / 读文 / 快照 / 点击 / 输入 / 按键 / 求值 / 状态 / 多页 / 站点）。
 *
 * 每个工具只做三件事：**校验参数** → **把命令入队** → **等客户端回话**。
 * 真正的 webview 操作全在客户端半边（`client.js`）——宿主进程里没有 DOM，
 * 也不该为了这些工具去碰 `webContents.executeJavaScript`（那会绕开"人也在看同一个页面"这条前提）。
 *
 * 两个例外，都在命令表里显式标出来，不在这里偷偷分支：
 *   - `local`：**纯宿主命令**（`page_sites` 读 webvault 的设置文件；`page_history` / `page_favorite` /
 *     `page_library` 读自己那份账本；`page_login` 由宿主编排现成的命令），根本不下发客户端；
 *   - `dispatch`：**复合工具**（`page_tabs` 按 action 挑一条底层命令），命令名与超时仍取自那张表。
 *
 * 命令表在 `src/commands.js`，入队与超时判定在 `src/runner.js`；这里只负责注册与念结论。
 * 失败一律返回**原文原因**，不许返回一个"大概成功"的空壳。
 *
 * 0.5.0 起命令表有**三张**：`commands.js`（最初的 12 个）、`library.js`（历史 / 收藏 / library）、
 * `login.js`（一键登录）。拆文件只有一个理由——`commands.js` 已经贴着单文件 600 行的硬上限，
 * 不是另立一套规格：三张表同一个形状（tool / cmd / parameters / build / render），在这里合并。
 *
 * 0.6.0：站点可人工增删 / 排序，于是又多了一张 `site-tools.js`（`page_site_edit` /
 * `page_site_password`），登录那条工具表也从 `login.js` 拆到了 `login-tool.js`——
 * 同样是为了不顶破单文件 600 行，合并口径一点没变。
 */
import { autofillLine, maybeAutofill } from './autofill.js'
import { COMMANDS } from './commands.js'
import { exportAfterNavigation, restoreCookiesBeforeNavigate } from './cookie-vault.js'
import { LIBRARY_COMMANDS, pushLibraryQuietly, rememberVisit } from './library.js'
import { LOGIN_COMMANDS } from './login-tool.js'
import { DEFAULT_WAIT_MS, jsonSafe, runPageCommand } from './runner.js'
import { resumeSessionForVisit } from './session-resume.js'
import { SESSION_COMMANDS } from './session-tools.js'
import { LOGOUT_COMMANDS } from './site-logout.js'
import { SITES_COMMANDS } from './site-tools.js'

/** 命令表的合并处（顺序：最初的 → 历史收藏 → 登录 → 站点 → 解除登录 → 会话快照；`byCmd` 建索引，重复的命令名后者覆盖前者）。 */
const ALL_COMMANDS = [
  ...COMMANDS,
  ...LIBRARY_COMMANDS,
  ...LOGIN_COMMANDS,
  ...SITES_COMMANDS,
  ...LOGOUT_COMMANDS,
  ...SESSION_COMMANDS,
]

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    text: { type: 'string' },
    details: {},
  },
  required: ['ok', 'summary'],
  additionalProperties: false,
}

function render(_args, value) {
  const lines = [String(value?.summary ?? '(没有输出)')]
  if (typeof value?.text === 'string' && value.text.length > 0) lines.push('', value.text)
  if (value?.details !== undefined && value.details !== null) {
    lines.push('', '```json', JSON.stringify(value.details, null, 2), '```')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 把 `render` 的结论包成工具返回值（成功与失败共用这一段，免得两处口径漂移）。 */
function toOutput(spec, value) {
  const view = spec.render(value)
  const bad = typeof spec.failWhen === 'function' ? spec.failWhen(value) === true : false
  const out = { ok: !bad, summary: view.summary }
  if (typeof view.text === 'string' && view.text.length > 0) out.text = view.text
  if (view.details !== undefined) out.details = view.details
  return out
}

/**
 * 「打开一个地址，并把后面那几件事一起做完」——**全插件只有这一份实现**（0.8.1）。
 *
 * 覆盖面与 `page_open` 逐字一致，顺序也不许变：
 *   命令入队（`runPageCommand`）→ 记一条历史 → 把三份数据推给客户端 → 会话快照恢复
 *   （`resumeSessionForVisit`：有快照先写回，仍停在登录页就走账号密码登录）。
 *
 * 为什么抽出来：抽屉里点站点行（`src/panel.js` 的 `openSite` 意图）与 `page_open` 是
 * **同一件事**。以前客户端自己 `createTab` 再发 `login` 意图，选账户 / 库数据是否已到
 * 全靠时机，于是出现"宿主那条路能用、抽屉点了却停在登录页"——两条路径不同源，
 * 修一条不会带动另一条。现在两边调的都是这个函数，差异只剩参数。
 *
 * @param {{ctx:object, hub:object, cmd?:string, args:object, waitMs?:number}} input
 * @returns {Promise<object>} 成功时是 `runPageCommand` 的结果 + `resume`；失败时原样返回
 *   `runPageCommand` 的结果（`failed:true` + 原文），**不在这里把失败改成别的东西**
 */
export async function openPageWithSession(input) {
  const ctx = input?.ctx
  const hub = input?.hub
  const cmd = String(input?.cmd ?? 'open')
  const waitMs = Number.isFinite(input?.waitMs) ? input.waitMs : 45_000
  // 0.15.4：**导航之前**先把这个站的 cookie 写回 cookie jar。顺序很关键：写回如果发生在页面
  // 加载完之后，服务器已经发了一颗新的 JSESSIONID，我们写回去的那颗随即被覆盖（真机实测过）。
  // 这一段自己吞异常、限时，绝不连累"打开页面"本身。
  const targetUrl = String(input?.args?.url ?? '')
  if (targetUrl) {
    try { await restoreCookiesBeforeNavigate({ url: targetUrl, logger: ctx?.logger }) } catch { /* 写不回也照样导航 */ }
  }
  const result = await runPageCommand(hub, cmd, input?.args ?? {}, waitMs)
  if (result.failed === true) return result

  // 打开成功就把这次访问记进账本（有界 500 条、同 URL 去重），再顺手把三份数据推给客户端。
  // 记账失败**不连累**页面本身：页面已经打开了，那是事实。
  const visited = String(result.value?.url ?? '')
  if (visited) {
    await rememberVisit(visited, String(result.value?.title ?? ''))
    await pushLibraryQuietly(ctx, hub)
  }

  // 0.8.0：落到**已知站点**上时，先试着用快照把会话接回来（有快照才动手），
  // 接不回来再由 `session-resume.js` 决定要不要补一次账号密码登录。
  // 这一段**绝不**连累"页面已经打开了"这个事实：出错只写进结论，不抛。
  let resume = null
  if (visited) {
    try {
      resume = await resumeSessionForVisit({ ctx, hub, url: visited })
    } catch (error) {
      resume = { attempted: true, summary: `会话恢复这一段出错（页面本身已经打开）：${error?.message ?? error}`, details: { error: String(error?.message ?? error) } }
    }
  }

  // 0.14.0：落地之后挂上「密码本」面板并（按站点档位）填好账号密码。
  // 触发点**只有**这一处 + 看门狗的 tick——页面语义全在 `src/autofill.js`，这里只调用。
  // 同样**绝不**连累"页面已经打开了"这个事实：出错只写进结论，不抛。
  let autofill = null
  if (visited) {
    try {
      autofill = await maybeAutofill({ ctx, hub, url: visited, via: 'open' })
    } catch (error) {
      autofill = { attempted: true, handled: false, reason: `自动填充这一段出错（页面本身已经打开）：${error?.message ?? error}` }
    }
  }
  // 0.15.0：导航完成之后把 cookie 仓库刷一次（**只调用，不改这一段已有的任何逻辑**）。
  // `exportAfterNavigation` 自己判断开关、自己吞掉异常、**不 await**：页面已经打开了，
  // 导出成不成都不该改变 `page_open` 的结论，也不该让打开页面慢一拍。
  // 为什么在导航后存一次：登录页 → 登录成功那一跳之后 cookie 才刚变成登录态，
  // 等到 60 秒那一拍才存，中间崩一次就等于白登了。
  exportAfterNavigation({ logger: ctx?.logger })
  return { ...result, resume, autofill }
}

/**
 * 把"页面打开之后发生的事"并进工具结论（`page_open` 用；两张形状各一套念法，但都在这里）。
 *
 * 会话快照与自动填充是两件独立的事，谁没插手（`attempted:false`）就不占版面。
 */
function withResume(out, resume, autofill) {
  const parts = []
  const lines = []
  if (typeof out.text === 'string' && out.text.length > 0) lines.push(out.text)
  if (resume?.attempted === true) {
    // 会话快照这一段是"页面打开"之外的事实，必须出现在结论里（否则恢复失败看起来像没这回事）
    parts.push(String(resume.summary ?? ''))
    lines.push(`会话快照：${String(resume.summary ?? '')}`)
    if (typeof resume.text === 'string' && resume.text.length > 0) {
      for (const line of resume.text.split('\n')) {
        if (line.trim()) lines.push(`· ${line}`)
      }
    }
  }
  const filled = autofillLine(autofill)
  if (filled) {
    parts.push(filled)
    lines.push(filled)
  }
  if (parts.length === 0) return out
  out.summary = [out.summary, ...parts].join('｜')
  out.text = lines.join('\n')
  out.details = jsonSafe({
    ...(out.details ?? {}),
    session: resume?.details ?? null,
    autofill: autofill === null || autofill === undefined ? null : {
      attempted: autofill.attempted === true,
      handled: autofill.handled === true,
      filled: autofill.filled === true,
      submitted: autofill.submitted === true,
      mode: autofill.mode ?? '',
      site: autofill.site ?? '',
      rows: Number(autofill.rows ?? 0),
      reason: String(autofill.reason ?? ''),
    },
  })
  return out
}

function makeTool(ctx, hub, spec, byCmd) {
  return {
    name: spec.tool,
    description: spec.description,
    parameters: spec.parameters,
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      const built = spec.build(args ?? {})
      if (built.error) return { ok: false, summary: built.error }

      // 纯宿主命令：不排队、不等客户端（浏览器没连上也能用）
      // 第三个参数是命令通道：`page_login` 要在宿主这边**编排**一串现成命令（open / type / click…）
      if (typeof spec.local === 'function') {
        const local = await spec.local(built.args, ctx, hub)
        if (local?.error) return { ok: false, summary: local.error }
        const out = toOutput(spec, local?.value ?? {})
        // 改了三份数据的命令（收藏增删）顺手推给客户端；推不动不影响本次结论（列表是界面的事）
        if (spec.pushLibrary === true) await pushLibraryQuietly(ctx, hub)
        return out
      }

      // 复合工具：按 action 从表里挑一条底层命令，超时与念法都跟着那条走
      let target = spec
      let cmd = spec.cmd
      let cmdArgs = built.args
      if (typeof spec.dispatch === 'function') {
        const picked = spec.dispatch(built.args)
        if (picked?.error) return { ok: false, summary: picked.error }
        target = byCmd.get(picked.cmd)
        if (target === undefined) return { ok: false, summary: `内部错误：命令表里没有 ${picked.cmd}` }
        cmd = picked.cmd
        cmdArgs = picked.args
      }

      const waitMs = Number.isFinite(target.waitMs) ? target.waitMs : DEFAULT_WAIT_MS

      // 0.8.1：打开 / 新开页走 `openPageWithSession`——抽屉里点站点行（`panel.js` 的 openSite 意图）
      // 调的是**同一个函数**，所以"打开 → 会话恢复 → 不成就自动登录"不会再分成两条不同源的路径。
      if (cmd === 'open' || cmd === 'tab_new') {
        const opened = await openPageWithSession({ ctx, hub, cmd, args: cmdArgs, waitMs })
        if (opened.failed === true) {
          const openedSnap = hub.snapshot()
          return {
            ok: false,
            summary: opened.summary,
            details: jsonSafe({
              command: opened.command,
              waitedMs: opened.waitedMs,
              client: openedSnap.client,
              queued: openedSnap.queued,
              heldPolls: openedSnap.heldPolls,
              history: openedSnap.history,
            }),
          }
        }
        return withResume(toOutput(target, opened.value), opened.resume, opened.autofill)
      }

      const result = await runPageCommand(hub, cmd, cmdArgs, waitMs)
      const snap = hub.snapshot()

      if (result.failed) {
        return {
          ok: false,
          summary: result.summary,
          details: jsonSafe({
            command: result.command,
            waitedMs: result.waitedMs,
            client: snap.client,
            queued: snap.queued,
            heldPolls: snap.heldPolls,
            // 客户端挂载时会先回一条 boot 报告：它出现在 history 里，就证明"客户端→宿主"这条回传通道通
            history: snap.history,
          }),
        }
      }

      return toOutput(target, result.value)
    },
  }
}

export function registerTools(ctx, { hub }) {
  // 命令名 → 表项：`page_tabs` 的 dispatch 靠它取超时与念法
  const byCmd = new Map()
  for (const spec of ALL_COMMANDS) {
    if (typeof spec.cmd === 'string' && spec.cmd) byCmd.set(spec.cmd, spec)
  }
  for (const spec of ALL_COMMANDS) {
    // `tool: null` 的是底层命令（由复合工具分发），不单独注册成工具
    if (typeof spec.tool !== 'string' || !spec.tool) continue
    ctx.tools.register(makeTool(ctx, hub, spec, byCmd))
  }
}
