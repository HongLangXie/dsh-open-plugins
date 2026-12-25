/**
 * `page_login` 的工具表项：只做参数校验与"念结果"，流程本体在 `login.js` 的 `loginFlow`。
 *
 * 为什么单独一个文件：0.6.0 给 `login.js` 补上"站点按本插件账本的 sites 段找"之后，
 * 那个文件加上工具表会顶破单文件 600 行的硬上限（`README.md` 1.3 第 3 条）。
 */
import { beginLogin, endLogin } from './login-gate.js'
import { loginFlow } from './login.js'
import { jsonSafe } from './runner.js'
import { captureAfterLogin } from './session-resume.js'

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** `page_login` 工具的命令表项（放在本文件：`login.js` 已经贴着单文件 600 行的上限）。 */
export const LOGIN_COMMANDS = Object.freeze([
  {
    tool: 'page_login',
    cmd: 'login',
    waitMs: 85_000,
    description: '一键登录：站点以本插件账本的 sites 段为准（url / username；page_site_edit 管理），'
      + 'loginHints 仍从 webvault 拿（拿不到就按内置选择器猜），密码按 `webview/<site>` → `webvault/<site>` 的优先级从宿主凭据服务取'
      + '（取不到会明确说"密码未存"）。**按页面形态自动走多步**：标准表单 / 两步登录（先账号点"下一步"再密码）/ '
      + '图形验证码（账号密码先填好、**不提交**，留给人过验证码）/ 二次验证（存过 page_site_totp 的会自动算 6 位码并提交）/ 扫码（不代扫，提示 page_show）。'
      + 'submit:false 只填不点（默认 true 提交）。整条链 75 秒上限，每步失败立刻停并给出卡在哪一步的原文原因；'
      + '成功判据是**页面上没有登录框了**（不是"按钮点到了就算成功"，也不靠地址变化——泛微 OA 的登录页自己就在改地址）。'
      + '返回里的 needsHuman 会说明是不是"要人接手"（captcha / qr / otp / two-step）。',
    parameters: {
      type: 'object',
      properties: {
        site: { type: 'string', description: 'webvault 里的站点名（page_sites 或 page_library 可以看有哪些）' },
        submit: { type: 'boolean', description: '是否点登录（默认 true）；false = 只填账号密码不提交' },
      },
      required: ['site'],
      additionalProperties: false,
    },
    build(input) {
      const site = asText(input.site)
      if (!site) return { error: '缺少 site 参数（站点名，例如 oa；page_sites 可以看有哪些）。' }
      return { args: { site, submit: input.submit !== false } }
    },
    /** 走宿主自己编排（要 hub 才有命令通道），所以是 `local` + 第三个参数。 */
    async local(args, ctx, hub) {
      // 0.8.0：登录全仓库只有一把闸（客户端意图 / 这个工具 / 会话恢复都会调 `loginFlow`）
      const taken = beginLogin(args.site, 'tool')
      if (taken.ok !== true) {
        return {
          value: {
            ok: false,
            site: args.site,
            reason: `已经在登录「${taken.holder.site || args.site}」（来源 ${taken.holder.source}）：这次不重复提交，等那一段跑完再用 page_state 看结果`,
          },
        }
      }
      let value
      try {
        value = await loginFlow(args, ctx, hub)
      } finally {
        endLogin(taken.ticket)
      }
      // 0.8.0：登录成功**自动**存一份会话快照（失败不影响登录结论——登录是事实，快照只是锦上添花）
      if (value?.ok === true && args.submit !== false) {
        value = { ...value, session: await captureAfterLogin(hub, value.site || args.site) }
      }
      return { value }
    },
    failWhen(value) {
      return value?.ok !== true
    },
    render(value) {
      const steps = Array.isArray(value?.steps) ? value.steps : []
      const lines = steps.map(function (step) { return `· ${step}` })
      const session = value?.session
      if (session) {
        lines.push(session.ok === true
          ? `· 会话快照：已存（cookie ${Number(session.cookieCount ?? 0)} 条 / storage ${Number(session.storageCount ?? 0)} 项；下次打开这个站会自动写回）`
          : `· 会话快照：没存成（${session.reason ?? '未知原因'}）——不影响这次登录结果`)
      }
      return {
        summary: String(value?.summary ?? (value?.ok === true ? '登录流程走完了' : '登录没走完')),
        text: lines.join('\n'),
        details: jsonSafe({
          ok: value?.ok === true,
          step: value?.step ?? '',
          reason: value?.reason ?? '',
          needsHuman: value?.needsHuman ?? '',
          site: value?.site ?? '',
          url: value?.url ?? '',
          title: value?.title ?? '',
          submitted: value?.submitted === true,
          waitedMs: value?.waitedMs ?? 0,
          session: session ?? null,
        }),
      }
    },
  },
])
