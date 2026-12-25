/**
 * 会话快照的三条工具（0.8.0）：`page_session_save` / `page_session_forget` / `page_session_list`。
 *
 * 为什么单独一个文件：`session-snapshot.js` 放页面脚本、`session-store.js` 放落盘，
 * 这里只做"校验参数 → 抓 / 改 / 读 → 念成人话"。混在一起会顶破单文件 600 行的硬上限。
 *
 * 三条口径（与站点那套一致，别各写一套）：
 *   - **save 是唯一会碰页面的那条**：所以它先确认"当前页 host = 该站 url 的 host"，
 *     不一致就**拒绝**并说清（存错站的会话等于把 A 的凭据写到 B 名下）；
 *   - **forget / list 是纯宿主命令**：只读 / 只改 `<DSH_HOME>/webview/sessions.json`，
 *     浏览器没连上也能用；
 *   - **绝不回显值**：cookie 与 localStorage 都是登录凭据，结论里只报条数与时间。
 */
import { jsonSafe, runPageCommand } from './runner.js'
import { readSiteForLogin } from './sites-store.js'
import { captureSession } from './session-snapshot.js'
import { forgetSession, listSessions, saveSession } from './session-store.js'

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** URL → host（不是 http/https 或解析不出来就返回空串）。 */
function hostOf(value) {
  try {
    const parsed = new URL(String(value ?? ''))
    if (!['http:', 'https:'].includes(parsed.protocol)) return ''
    return parsed.host.toLowerCase()
  } catch {
    return ''
  }
}

/** 时间戳念短一点：账本要的是"哪天几点"，不是毫秒。 */
function stamp(value) {
  const text = asText(value)
  return text.length >= 16 ? `${text.slice(0, 10)} ${text.slice(11, 16)}` : (text || '(未知时间)')
}

export const SESSION_COMMANDS = Object.freeze([
  {
    tool: 'page_session_save',
    cmd: 'session_save',
    waitMs: 45_000,
    description: '把**当前页**的会话存到某个站点名下（`<DSH_HOME>/webview/sessions.json`）：'
      + '读 `document.cookie` 与 `localStorage`，cookie ≤ 200 条 / storage ≤ 300 项 / 单项 ≤ 8 KB，超出的丢弃并计数。'
      + '**先确认当前页 host 与该站 url 的 host 一致**，不一致就拒绝（存错站的凭据比没存更糟）。'
      + 'httpOnly 的 cookie 页面读不到，存不进去——这是浏览器规则，不是工具缺陷。'
      + '结论只报条数与时间，**不回显任何 cookie / storage 值**。',
    parameters: {
      type: 'object',
      properties: {
        site: { type: 'string', description: '站点名（page_site_edit / page_sites 里已有的那个）' },
      },
      required: ['site'],
      additionalProperties: false,
    },
    build(input) {
      const site = asText(input.site)
      if (!site) return { error: '缺少 site 参数（站点名，例如 oa；page_sites 可以看有哪些）。' }
      return { args: { site } }
    },
    async local(args, ctx, hub) {
      void ctx
      if (!hub || typeof hub.enqueue !== 'function') {
        return { value: { ok: false, site: args.site, reason: '没有命令通道（hub）：这一侧读不到页面，浏览器没连上' } }
      }
      const found = await readSiteForLogin(args.site)
      if (!found.site) return { value: { ok: false, site: args.site, reason: found.reason } }
      const site = found.site
      const siteHost = hostOf(site.url)
      if (!siteHost) {
        return { value: { ok: false, site: site.name, reason: `站点「${site.name}」的地址不是可用的 http/https：${JSON.stringify(site.url ?? '')}（先用 page_site_edit 改一个）` } }
      }

      const state = await runPageCommand(hub, 'state', {}, 10_000)
      if (state.failed === true) return { value: { ok: false, site: site.name, reason: `读不到当前页：${state.summary}` } }
      const pageUrl = asText(state.value?.url)
      const pageHost = hostOf(pageUrl)
      if (!pageHost) {
        return { value: { ok: false, site: site.name, reason: `当前页不是 http/https 地址（${pageUrl || '空白页'}）：先 page_open 打开这个站再存` } }
      }
      if (pageHost !== siteHost) {
        return {
          value: {
            ok: false,
            site: site.name,
            host: pageHost,
            expectedHost: siteHost,
            reason: `当前页是 ${pageHost}，站点「${site.name}」的登录页是 ${siteHost}：host 不一致，没存`
              + `（先 page_open ${site.url} 打开这个站，再存会话）`,
          },
        }
      }

      const captured = await captureSession({ hub })
      if (captured.ok !== true) return { value: { ok: false, site: site.name, reason: captured.reason || '抓取失败' } }
      if (captured.cookieCount === 0 && captured.storageCount === 0) {
        return {
          value: {
            ok: false,
            site: site.name,
            host: pageHost,
            reason: '页面上没有可读的 cookie 与 localStorage（登录凭据可能全在 httpOnly cookie 里，JS 读不到）：没存',
          },
        }
      }

      const saved = await saveSession(site.name, captured)
      return {
        value: {
          ...saved,
          host: captured.host || pageHost,
          pageUrl,
          dropped: captured.dropped ?? saved.dropped,
        },
      }
    },
    failWhen(value) {
      return value?.ok !== true
    },
    render(value) {
      if (value?.ok !== true) {
        return {
          summary: `会话没存上：${value?.reason || '未知原因'}`,
          details: jsonSafe({ ok: false, site: value?.site ?? '', host: value?.host ?? '', expectedHost: value?.expectedHost ?? '' }),
        }
      }
      const dropped = value?.dropped ?? {}
      const lost = Number(dropped.cookie ?? 0) + Number(dropped.storage ?? 0)
      const droppedText = lost > 0
        ? `（超上限丢弃 cookie ${Number(dropped.cookie ?? 0)} 条 / storage ${Number(dropped.storage ?? 0)} 项）`
        : ''
      return {
        summary: `已保存「${value?.site}」的会话：cookie ${Number(value?.cookieCount ?? 0)} 条、storage ${Number(value?.storageCount ?? 0)} 项${droppedText}`,
        text: `host：${value?.host || '(未知)'}\n保存时间：${stamp(value?.savedAt)}\n文件：${value?.file ?? ''}`,
        details: jsonSafe({
          ok: true,
          site: value?.site ?? '',
          host: value?.host ?? '',
          savedAt: value?.savedAt ?? '',
          cookieCount: Number(value?.cookieCount ?? 0),
          storageCount: Number(value?.storageCount ?? 0),
          dropped: value?.dropped ?? {},
          file: value?.file ?? '',
        }),
      }
    },
  },
  {
    tool: 'page_session_forget',
    cmd: 'session_forget',
    waitMs: 10_000,
    description: '删掉某个站点的会话快照（`<DSH_HOME>/webview/sessions.json` 里那一条）。'
      + '**纯宿主命令**：只改本插件自己的账本，不碰网站本身（cookie 仍由宿主管理），浏览器没连上也能用。'
      + '本来就没有快照时如实说"本来就没有"，不当错误。',
    parameters: {
      type: 'object',
      properties: {
        site: { type: 'string', description: '站点名（与 page_sites 里的名字一致）' },
      },
      required: ['site'],
      additionalProperties: false,
    },
    build(input) {
      const site = asText(input.site)
      if (!site) return { error: '缺少 site 参数（站点名，例如 oa）。' }
      return { args: { site } }
    },
    async local(args) {
      return { value: await forgetSession(args.site) }
    },
    failWhen(value) {
      return value?.ok !== true
    },
    render(value) {
      if (value?.ok !== true) {
        return { summary: `没删掉：${value?.reason || '未知原因'}`, details: jsonSafe({ ok: false, site: value?.site ?? '' }) }
      }
      return {
        summary: value?.removed === true
          ? `已删除「${value?.site}」的会话快照（网站自身的 cookie 仍由宿主管理，插件清不了）`
          : `本来就没有「${value?.site}」的会话快照`,
        details: jsonSafe({ ok: true, site: value?.site ?? '', removed: value?.removed === true, file: value?.file ?? '' }),
      }
    },
  },
  {
    tool: 'page_session_list',
    cmd: 'session_list',
    waitMs: 10_000,
    description: '列出已存的会话快照：站点 / host / 保存时间 / cookie 与 storage 条数（**不显示任何值**）。'
      + '**纯宿主命令**：直接读 `<DSH_HOME>/webview/sessions.json`，浏览器没连上也能用。'
      + '要存 / 删用 page_session_save / page_session_forget。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    build() {
      return { args: {} }
    },
    async local() {
      return { value: await listSessions() }
    },
    failWhen(value) {
      return value?.ok !== true
    },
    render(value) {
      const sessions = Array.isArray(value?.sessions) ? value.sessions : []
      const reason = String(value?.reason ?? '')
      if (sessions.length === 0) {
        return {
          summary: reason ? `没有会话快照：${reason}` : '还没有会话快照（先登录一次，再 page_session_save {site}）',
          details: jsonSafe({ sessions: [], file: value?.file ?? '', reason }),
        }
      }
      const lines = sessions.map(function (item) {
        const site = String(item?.site ?? '').padEnd(12)
        const host = String(item?.host || '(未知 host)').padEnd(26)
        const when = stamp(item?.savedAt).padEnd(17)
        const cookie = String(Number(item?.cookieCount ?? 0)).padStart(3)
        const storage = String(Number(item?.storageCount ?? 0)).padStart(3)
        return `${site}${host}${when}cookie ${cookie} 条 / storage ${storage} 项`
      })
      return {
        summary: `共 ${sessions.length} 个站点存了会话快照（${sessions.map(function (item) { return item?.site ?? '' }).join(' / ')}）；值不显示`,
        text: lines.join('\n'),
        details: jsonSafe({ sessions, file: value?.file ?? '', reason }),
      }
    },
  },
])
