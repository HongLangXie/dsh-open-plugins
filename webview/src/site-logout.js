/**
 * 「解除登录」（`page_site_logout`，0.7.0）：删掉**本插件**给某个站存的密码（`webview/<name>`）。
 *
 * 为什么单独一个文件：`sites-store.js` 已经贴着单文件 600 行的硬上限（站点段 + 内置站点
 * 占了一大半），这里只放"删密码"这一件事——数据与凭据的读法仍在 `sites-store.js`，
 * 本文件不另存一份状态，也不碰 library.json 的站点形状。
 *
 * 四条硬约定：
 *   1. **只删本插件那一条**（`webview/<name>`）：`webvault/<name>` 是别人的账本，本插件不改它——
 *      发现密码其实只在那边时，**如实说明并让使用者用 webvault 的工具删**；
 *   2. **删完读回来验一次**：`cleared` 是"凭据服务里真的读不到了"，不是"我以为删了"；
 *   3. **cookie 说清楚**：网站自己的 cookie 由宿主（webview 会话）管理，本插件清不了，
 *      所以"解除登录"可能只是让下一次 `page_login` 重新填密码，网站内仍可能是登录态；
 *   4. 返回值里**没有密码本身**（这里也从没读过它），调用方无从回显。
 */
import { resolveDshHome } from './home.js'
import { jsonSafe } from './runner.js'
import {
  SITE_PASSWORD_FALLBACK_SCOPE,
  SITE_PASSWORD_SCOPE,
  bumpSitesVersion,
  readSiteForLogin,
  sitePasswordConfigured,
} from './sites-store.js'

/** cookie 那句提醒只说一份：工具结论与界面 notice 用的是同一句话，免得两种说法漂移。 */
export const LOGOUT_COOKIE_NOTE = '网站自身的 cookie 由宿主管理，本插件清不了：同一次运行内网站可能仍是登录态，重启 DSH 之后才会真正要求重新登录。'

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 解除登录的**唯一实现**（`page_site_logout` 工具与客户端右键菜单的 `siteLogout` 意图都调它）。
 *
 * 三种结局各自回一段能照着做的话，**绝不静默**：
 *   - 密码在本插件（`webview/<name>`）→ 删掉并读回来验；webvault 那边若还有一条，顺带说清；
 *   - 密码只在 webvault（`webvault/<name>`）→ **一个字节都不删**，告诉使用者去用 webvault 的工具；
 *   - 两条都没有 → 如实说"本来就没有"（不是错误）。
 *
 * @param {object} ctx 插件上下文（要凭据服务）
 * @param {string} name 站点名（必须已经在本插件的站点段里）
 * @param {string} [dshHome]
 * @returns {Promise<object>}
 */
export async function clearSitePassword(ctx, name, dshHome = resolveDshHome()) {
  const wanted = asText(name)
  if (!wanted) return { ok: false, reason: '缺少 name（站点名）。' }

  const found = await readSiteForLogin(wanted, dshHome)
  if (!found.site) return { ok: false, reason: found.reason }

  const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
  if (typeof credentials?.readRecord !== 'function') {
    return { ok: false, name: found.site.name, reason: '宿主没有 credentials 服务，本插件存的密码删不了（那边本来也读不到）。' }
  }

  // 先看清现在到底存在哪一条：只有 webvault 那条时**什么都不该删**（那是别人的账本）
  const before = await sitePasswordConfigured(ctx, found.site.name)
  if (before.error) {
    return { ok: false, name: found.site.name, reason: `凭据服务读取出错：${before.error}` }
  }
  if (before.scope === SITE_PASSWORD_FALLBACK_SCOPE) {
    return {
      ok: true,
      name: found.site.name,
      cleared: false,
      scope: SITE_PASSWORD_FALLBACK_SCOPE,
      passwordConfigured: true,
      fallbackRemains: true,
      sitesVersion: 0,
      cookieNote: LOGOUT_COOKIE_NOTE,
      reason: `「${found.site.name}」的密码不在本插件里，而是 webvault 的记录（${SITE_PASSWORD_FALLBACK_SCOPE}/<name>）：`
        + '本插件不改它，这里没有可清的东西——请用 webvault 的工具删（webvault_site_remove，或 webvault 设置页里清掉这个站）。',
    }
  }
  if (before.scope !== SITE_PASSWORD_SCOPE) {
    return {
      ok: true,
      name: found.site.name,
      cleared: false,
      scope: '',
      passwordConfigured: false,
      fallbackRemains: false,
      sitesVersion: 0,
      cookieNote: LOGOUT_COOKIE_NOTE,
      reason: `「${found.site.name}」本来就没有保存密码（${SITE_PASSWORD_SCOPE}/<name> 与 ${SITE_PASSWORD_FALLBACK_SCOPE}/<name> 都是空的）`,
    }
  }

  if (typeof credentials.deleteRecord !== 'function') {
    return { ok: false, name: found.site.name, reason: '宿主没有 credentials.deleteRecord（凭据服务不能删记录），本插件的密码删不掉。' }
  }
  try {
    await credentials.deleteRecord(`${SITE_PASSWORD_SCOPE}/${found.site.name}`)
  } catch (error) {
    return { ok: false, name: found.site.name, reason: `删凭据失败（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }

  // 读回来验一次：`cleared` 必须是"真的读不到了"，不是"调用没报错"
  const after = await sitePasswordConfigured(ctx, found.site.name)
  const cleared = after.scope !== SITE_PASSWORD_SCOPE
  const fallbackRemains = after.scope === SITE_PASSWORD_FALLBACK_SCOPE
  const bumped = await bumpSitesVersion(dshHome)
  return {
    ok: cleared,
    name: found.site.name,
    cleared,
    scope: SITE_PASSWORD_SCOPE,
    passwordConfigured: after.configured === true,
    fallbackRemains,
    sitesVersion: bumped.sitesVersion ?? 0,
    cookieNote: LOGOUT_COOKIE_NOTE,
    reason: cleared
      ? (fallbackRemains
        ? `本插件那条已经删了，但 ${SITE_PASSWORD_FALLBACK_SCOPE}/<name> 里还有一条 webvault 的记录（本插件不改它，要清请用 webvault 的工具）；下一次 page_login 仍会自动用它`
        : '')
      : '调用了删除，但读回来凭据服务里那条还在（可能没落盘，看宿主日志）',
  }
}

// ---------------------------------------------------------------- 工具表
//
// 与 `site-tools.js` 的两条同一个形状（tool / cmd / parameters / build / render），
// 由 `tools.js` 合并进总表。`page_site_logout` 是**纯宿主命令**（`local`）。

export const LOGOUT_COMMANDS = Object.freeze([
  {
    tool: 'page_site_logout',
    cmd: 'site_logout',
    waitMs: 10_000,
    description: '「解除登录」：删掉本插件给这个站存的密码（凭据服务 `webview/<name>`），只报删没删，**不回显密码**。'
      + '**网站自身的 cookie 由宿主管理，本插件清不了**：同一次运行内网站可能仍是登录态，重启 DSH 之后才会真正要求重新登录。'
      + `如果密码其实在 webvault 的 \`${SITE_PASSWORD_FALLBACK_SCOPE}/<name>\`（回退来源），本插件**不改它**，会明确让你用 webvault 的工具删。`
      + '站点必须先在 page_site_edit 里存在。**纯宿主命令**，浏览器没连上也能用。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '站点名（page_site_edit / page_sites 里有的那个；比较时大小写不敏感）' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    build(input) {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!name) return { error: '缺少 name（站点名）。' }
      return { args: { name } }
    },
    async local(args, ctx) {
      return { value: await clearSitePassword(ctx, args.name) }
    },
    failWhen(value) {
      return value?.ok === false
    },
    /** 密码状态变了（有密码 → 没密码），界面要跟着重画。 */
    pushLibrary: true,
    render(value) {
      const name = String(value?.name ?? '')
      const note = String(value?.cookieNote ?? LOGOUT_COOKIE_NOTE)
      if (value?.ok !== true) {
        return {
          summary: `解除登录没成功：${value?.reason || '未知原因'}`,
          details: jsonSafe({ name, ok: false, cookieNote: note }),
        }
      }
      if (value?.cleared === true) {
        return {
          summary: `已清除本机保存的密码（${SITE_PASSWORD_SCOPE}/${name}）；${note}`,
          details: jsonSafe({
            name,
            cleared: true,
            scope: value?.scope ?? '',
            passwordConfigured: value?.passwordConfigured === true,
            fallbackRemains: value?.fallbackRemains === true,
            sitesVersion: value?.sitesVersion ?? 0,
            cookieNote: note,
            reason: value?.reason ?? '',
          }),
        }
      }
      // 原因常常自带结尾的「。」，拼上 cookie 提醒前先削掉，免得出现「。；」
      const reason = String(value?.reason || `「${name}」没有可清的本机密码`).replace(/[。；;，,\s]+$/u, '')
      return {
        summary: `${reason}；${note}`,
        details: jsonSafe({
          name,
          cleared: false,
          scope: value?.scope ?? '',
          passwordConfigured: value?.passwordConfigured === true,
          fallbackRemains: value?.fallbackRemains === true,
          cookieNote: note,
          reason: value?.reason ?? '',
        }),
      }
    },
  },
])
