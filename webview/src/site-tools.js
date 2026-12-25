/**
 * 站点段的两条工具（`page_site_edit` / `page_site_password`）：**纯宿主命令**（`local`），
 * 浏览器没连上也能用。
 *
 * 为什么单独一个文件：0.6.0 把站点逻辑写进 `sites-store.js` 之后，那个文件加上工具表
 * 会顶破单文件 600 行的硬上限（`README.md` 1.3 第 3 条）——拆出来的只是"念结果"这一段，
 * 数据与凭据的实现仍在 `sites-store.js`，这里不另存一份状态。
 */
import { jsonSafe } from './runner.js'
import {
  SITE_PASSWORD_SCOPE,
  readSitesStore,
  sitesEdit,
  sitesView,
  writeSitePassword,
} from './sites-store.js'
import { TOTP_SCOPE, clearSiteTotp, readSiteTotp, writeSiteTotp } from './totp.js'

// ---------------------------------------------------------------- 工具表
//
// 两条都是**纯宿主命令**（`local`）：直接改文件 / 凭据，浏览器没连上也能用。
// 放在本文件（`site-tools.js`）：`sites-store.js` 已贴着单文件 600 行的硬上限，再塞就顶破。

/** 站点列表的一行：序号 / 名字 / 地址 / 账号 / 密码状态 / 自动填充档位。 */
function siteLines(sites) {
  return sites.map(function (site) {
    const order = `${site.order + 1}.`.padEnd(4)
    const name = String(site.name ?? '').padEnd(10)
    const url = String(site.url || '(没配登录页)').padEnd(42)
    const user = site.username ? `账号 ${site.username}` : '账号未存'
    const password = site.passwordConfigured === true
      ? '有密码'
      : site.passwordUnavailable === true ? '凭据服务不可用' : '无密码'
    // 0.14.0：默认档（fill）不占版面，只有 off / submit 才印出来——列表要一眼看出"哪个站不一样"
    const mode = String(site.autofill ?? 'fill')
    const autofill = mode === 'fill' ? '' : `  自动填充=${mode}`
    const note = site.note ? `  ｜${site.note}` : ''
    return `${order}${name}${url}  ${user}  ${password}${autofill}${note}`
  })
}

export const SITES_COMMANDS = Object.freeze([
  {
    tool: 'page_site_edit',
    cmd: 'site_edit',
    waitMs: 10_000,
    description: '管理站点列表（`<DSH_HOME>/webview/library.json` 的 sites 段）：add 加一个（名字唯一，order 排到末尾）、'
      + 'remove 删一个（不存在就如实说"本来就没有"）、move 挪位置（toIndex 0 基，越界自动夹到合法范围，移动后重排所有 order）、'
      + 'autofill 改这个站的「密码本式自动填充」档位（mode：off 完全不碰 / fill 注入并填好但不提交（默认）/ submit 填完再点登录）、'
      + 'list 按 order 列成表。**纯宿主命令**：只改本插件自己的账本，不碰 webvault 的设置文件，浏览器没连上也能用。'
      + '第 1 位永远是内置固定站点 `deepseek`（`fixed:true`）：删不掉，也挪不走（move 会夹回第 0 位），'
      + '别的站点不许排到它前面。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'remove', 'move', 'list', 'autofill'], description: '要做什么' },
        name: { type: 'string', description: '站点名（add / remove / move / autofill 必填；比较时大小写不敏感）' },
        url: { type: 'string', description: 'add 时的登录页地址（例如 https://example.com）' },
        username: { type: 'string', description: 'add 时的账号名（不是秘密，明文存在 library.json）' },
        note: { type: 'string', description: 'add 时的备注（例如"内网，先连 VPN"）' },
        toIndex: { type: 'number', description: 'move 时的目标位置（0 基；越界夹到合法范围）' },
        mode: { type: 'string', enum: ['off', 'fill', 'submit'], description: 'autofill 时的档位（off / fill / submit）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    build(input) {
      const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : ''
      if (!['add', 'remove', 'move', 'list', 'autofill'].includes(action)) {
        return { error: `action 必须是 add / remove / move / list / autofill（拿到 ${JSON.stringify(input.action)}）。` }
      }
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (action !== 'list' && !name) return { error: `action=${action} 需要 name（站点名）。` }
      const toIndex = input.toIndex === undefined || input.toIndex === null ? undefined : Number(input.toIndex)
      if (action === 'move' && !Number.isFinite(toIndex)) {
        return { error: `action=move 需要整数 toIndex（拿到 ${JSON.stringify(input.toIndex)}）。` }
      }
      return {
        args: {
          action,
          name,
          url: typeof input.url === 'string' ? input.url : '',
          username: typeof input.username === 'string' ? input.username : '',
          note: typeof input.note === 'string' ? input.note : '',
          toIndex,
          mode: typeof input.mode === 'string' ? input.mode.trim().toLowerCase() : '',
        },
      }
    },
    async local(args, ctx) {
      // list 走视图（要问凭据服务"有没有密码"）；增删改走编辑（写盘后带新顺序回来）
      if (args.action === 'list') {
        const view = await sitesView(ctx)
        return {
          value: {
            ok: true,
            action: 'list',
            changed: false,
            sites: view.sites,
            sitesVersion: view.sitesVersion,
            file: view.file,
            reason: view.reason,
          },
        }
      }
      return { value: await sitesEdit(args.action, args) }
    },
    failWhen(value) {
      return value?.ok === false
    },
    /** 站点段变了：`tools.js` 在这个命令之后推一次 library 给客户端（推不动不影响结论）。 */
    pushLibrary: true,
    render(value) {
      const sites = Array.isArray(value?.sites) ? value.sites : []
      const reason = String(value?.reason ?? '')
      const version = Number(value?.sitesVersion ?? 0)
      if (value?.ok === false) return { summary: `没成功：${reason || '未知原因'}`, details: jsonSafe(value) }
      if (value?.action === 'list') {
        const head = `站点 ${sites.length} 个（sitesVersion ${version}）`
        return {
          summary: reason ? `${head}；注意：${reason}` : head,
          text: sites.length > 0 ? siteLines(sites) : '（空：用 page_site_edit {action:"add", name, url} 加一个）',
          details: jsonSafe({ action: 'list', sites, sitesVersion: version, file: value?.file ?? '', reason }),
        }
      }
      if (value?.action === 'add') {
        return {
          summary: `已加站点「${value?.name}」（现在 ${sites.length} 个，排在第 ${sites.findIndex((site) => site.name === value?.name) + 1} 位；sitesVersion ${version}）`,
          details: jsonSafe({ action: 'add', name: value?.name ?? '', sites, sitesVersion: version }),
        }
      }
      if (value?.action === 'remove') {
        return {
          summary: value?.removed === true
            ? `已删除「${value?.name}」（现在 ${sites.length} 个；sitesVersion ${version}）`
            : `本来就没有站点「${value?.name}」（现在 ${sites.length} 个；sitesVersion ${version}）`,
          details: jsonSafe({ action: 'remove', name: value?.name ?? '', removed: value?.removed === true, sites, sitesVersion: version }),
        }
      }
      if (value?.action === 'autofill') {
        // 0.14.0：档位改动的念法（三档各自意味着什么，直接写进结论，别让人去翻文档）
        const hint = value?.mode === 'off'
          ? '完全不碰这个站的登录页（不注入、不填充、也不自动登录）'
          : value?.mode === 'submit'
            ? '填好账号密码之后自动点登录'
            : '登录页出现后自动填好，但不点登录'
        return {
          summary: value?.changed === true
            ? `已把「${value?.name}」的自动填充改成 ${value?.mode}（${hint}）；sitesVersion ${version}`
            : `「${value?.name}」的自动填充本来就是 ${value?.mode}（${hint}），没动；sitesVersion ${version}`,
          details: jsonSafe({
            action: 'autofill',
            name: value?.name ?? '',
            mode: value?.mode ?? '',
            changed: value?.changed === true,
            sites,
            sitesVersion: version,
          }),
        }
      }
      const to = Number(value?.toIndex ?? 0)
      const from = Number(value?.fromIndex ?? 0)
      const clamped = value?.pinned === true
        ? '（内置站点固定第 1 位 / 别的站不许排到它前面，已夹回合法位置）'
        : (value?.clamped === true ? '（toIndex 越界，已夹到合法范围）' : '')
      return {
        summary: value?.changed === true
          ? `已把「${value?.name}」从第 ${from + 1} 位移到第 ${to + 1} 位${clamped}；sitesVersion ${version}`
          : `「${value?.name}」本来就在第 ${to + 1} 位，没动${clamped}`,
        details: jsonSafe({
          action: 'move',
          name: value?.name ?? '',
          fromIndex: from,
          toIndex: to,
          clamped: value?.clamped === true,
          pinned: value?.pinned === true,
          sites,
          sitesVersion: version,
        }),
      }
    },
  },
  {
    tool: 'page_site_password',
    cmd: 'site_password',
    waitMs: 10_000,
    description: '把某个站点的密码写进宿主凭据服务（键 `webview/<name>`）：**只进凭据服务，永不写进 library.json**；'
      + '返回值只报"已存 / 未存"，不回显密码。page_login 优先用这一条，读不到再回退 webvault 的 `webvault/<name>`。'
      + '站点必须先在 page_site_edit 里加过。**纯宿主命令**，浏览器没连上也能用。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '站点名（page_site_edit / page_sites 里有的那个）' },
        password: { type: 'string', description: '密码（只写进凭据服务，不落明文文件、不回显）' },
      },
      required: ['name', 'password'],
      additionalProperties: false,
    },
    build(input) {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!name) return { error: '缺少 name（站点名）。' }
      const password = typeof input.password === 'string' ? input.password : ''
      if (password.length === 0) return { error: '缺少 password（空密码不写）。' }
      return { args: { name, password } }
    },
    async local(args, ctx) {
      const written = await writeSitePassword(ctx, args.name, args.password)
      return { value: written }
    },
    failWhen(value) {
      return value?.ok === false
    },
    /** 密码状态变了（无密码 → 有密码），界面要跟着重画。 */
    pushLibrary: true,
    render(value) {
      if (value?.ok !== true) {
        return { summary: `密码没存上：${value?.reason || '未知原因'}`, details: jsonSafe({ name: value?.name ?? '', ok: false }) }
      }
      return {
        summary: `已把「${value?.name}」的密码存进凭据服务（键 ${value?.scope ?? SITE_PASSWORD_SCOPE}/<name>，只报"已存"，不回显内容）`,
        details: jsonSafe({
          name: value?.name ?? '',
          scope: value?.scope ?? '',
          configured: value?.configured === true,
          sitesVersion: value?.sitesVersion ?? 0,
        }),
      }
    },
  },
  {
    tool: 'page_site_totp',
    cmd: 'site_totp',
    waitMs: 10_000,
    description: '管理站点「身份验证器（TOTP / 二次验证 6 位码）」的密钥：set 存一次（secret 可以只写 base32，'
      + '也可以直接贴整条 `otpauth://totp/…?secret=…` 链接）、clear 删掉、list 看哪些站存了。'
      + `密钥**只进宿主凭据服务**（键 ${TOTP_SCOPE}/<site>），永不落明文文件、永不回显——返回值只有"已存 / 未存"与参数`
      + '（digits / period / algorithm）。存了之后 `page_login` 遇到二次验证页会**自己算码自己填**；'
      + '短信 / 邮箱验证码那种只能 page_show 人工填。**纯宿主命令**，浏览器没连上也能用。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'clear', 'list'], description: 'set 存 / clear 删 / list 查（默认 list）' },
        site: { type: 'string', description: '站点名（set / clear 必填；与 page_sites 里的一致）' },
        secret: { type: 'string', description: 'set 用：base32 密钥（A-Z 与 2-7）或整条 otpauth:// 链接' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    build(input) {
      const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : 'list'
      if (!['set', 'clear', 'list'].includes(action)) {
        return { error: `action 必须是 set / clear / list（拿到 ${JSON.stringify(input.action)}）。` }
      }
      const site = typeof input.site === 'string' ? input.site.trim() : ''
      if (action !== 'list' && !site) return { error: `action=${action} 需要 site（站点名）。` }
      const secret = typeof input.secret === 'string' ? input.secret.trim() : ''
      if (action === 'set' && !secret) return { error: 'action=set 需要 secret（base32 密钥或 otpauth:// 链接）。' }
      return { args: { action, site, secret } }
    },
    async local(args, ctx) {
      if (args.action === 'list') {
        const store = await readSitesStore()
        const rows = []
        for (const site of store.sites) {
          const record = await readSiteTotp(ctx, site.name)
          rows.push({ name: site.name, configured: record.configured === true, unavailable: record.unavailable === true, error: record.error })
        }
        return {
          value: {
            ok: true,
            action: 'list',
            scope: TOTP_SCOPE,
            sites: rows,
            configured: rows.filter(function (row) { return row.configured }).map(function (row) { return row.name }),
          },
        }
      }
      if (args.action === 'clear') {
        const cleared = await clearSiteTotp(ctx, args.site)
        return { value: { ...cleared, action: 'clear' } }
      }
      const written = await writeSiteTotp(ctx, args.site, args.secret)
      return { value: { ...written, action: 'set' } }
    },
    failWhen(value) {
      return value?.ok === false
    },
    render(value) {
      if (value?.ok === false) {
        return { summary: `没成功：${value?.reason || '未知原因'}`, details: jsonSafe({ action: value?.action ?? '', ok: false }) }
      }
      if (value?.action === 'list') {
        const rows = Array.isArray(value?.sites) ? value.sites : []
        const configured = Array.isArray(value?.configured) ? value.configured : []
        const lines = rows.map(function (row) {
          const state = row.configured ? '已存密钥' : (row.unavailable ? '凭据服务不可用' : '未存')
          return `${String(row.name).padEnd(12)}${state}${row.error ? `  ｜${row.error}` : ''}`
        })
        return {
          summary: `验证器密钥：${configured.length} / ${rows.length} 个站已存`,
          text: lines.length > 0 ? lines.join('\n') : '（站点列表是空的）',
          details: jsonSafe({ action: 'list', scope: value?.scope ?? TOTP_SCOPE, configured, sites: rows }),
        }
      }
      if (value?.action === 'clear') {
        return {
          summary: value?.removed === true
            ? `已删掉「${value?.name}」的验证器密钥`
            : `「${value?.name}」本来就没存验证器密钥`,
          details: jsonSafe({ action: 'clear', name: value?.name ?? '', removed: value?.removed === true }),
        }
      }
      return {
        summary: `已把「${value?.name}」的验证器密钥存进凭据服务（${value?.algorithm ?? 'SHA1'} / ${value?.digits ?? 6} 位 / ${value?.period ?? 30} 秒；`
          + '只报"已存"，不回显内容）——下次遇到二次验证页会自动算码填进去',
        details: jsonSafe({
          action: 'set',
          name: value?.name ?? '',
          scope: value?.scope ?? TOTP_SCOPE,
          configured: value?.configured === true,
          digits: value?.digits ?? 6,
          period: value?.period ?? 30,
          algorithm: value?.algorithm ?? 'SHA1',
          issuer: value?.issuer ?? '',
        }),
      }
    },
  },
])
