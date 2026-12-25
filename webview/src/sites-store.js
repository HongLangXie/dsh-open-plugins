/**
 * 站点段（`<DSH_HOME>/webview/library.json` 的 `sites`）：**可人工增删、可拖动排序**。
 *
 * 0.5.x 及以前站点只有一处真相：webvault 的 `<DSH_HOME>/webvault/settings.json`，
 * 本插件**只读不写**（插件之间不许互相依赖）。使用者后来要求"站点能自己加、能删、能拖着排"，
 * 于是本插件在自己那份账本里多存一段 `sites`：`[{name,url,username,note,order}]`。
 *
 * 播种（只做一次）：文件里**还没有 `sites` 这个键**时，从 webvault 读一次抄过来（保留原
 * name / url / username），同时写 `sitesVersion = 1`；之后一律以本文件为准——**不再每次覆盖**，
 * 用户删掉的站不会自己回来。判据是"键在不在"而不是"数组空不空"：**用户把站删光是合法状态**，
 * 不能因此又播一次种。
 *
 * 密码：先看本插件自己的 `webview/<name>`（`page_site_password` 写的就是这条），读不到再回退
 * webvault 的 `webvault/<name>`（老地方，`login.js` 一直是这么读的）。两条都只进宿主凭据服务，
 * **永不写进 library.json**；对外只说"已存 / 未存"，不回显密码。
 *
 * `sitesVersion`：每次站点段改动（add / remove / move / 改密码）都自增一次，
 * 客户端据此判断"要不要重画抽屉"——没有版本号就只能靠猜。
 *
 * 与 `library.js` 共用同一个写队列（`store.js` 的 `serialized`）：站点与历史 / 收藏是同一份文件。
 */
import { resolveDshHome } from './home.js'
import { jsonSafe } from './runner.js'
import { readSites } from './sites.js'
import { libraryFile, readStore, serialized, writeStore } from './store.js'

/** 密码的主scope：本插件自己的记录（`page_site_password` 写这里）。 */
export const SITE_PASSWORD_SCOPE = 'webview'
/** 读密码的回退 scope：webvault 的老地方（0.5.x 唯一的来源）。 */
export const SITE_PASSWORD_FALLBACK_SCOPE = 'webvault'

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function asVersion(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0
}

/**
 * 站点级自动填充（0.14.0）：`off` 完全不碰 / `fill` 注入 + 填好不提交（默认）/ `submit` 填完再点登录。
 * 放站点记录里而不是全局设置：同一个使用者对不同站点的期待不同（内网 OA 愿意自动提交，银行只想"填好我自己点"）。
 */
export const AUTOFILL_MODES = Object.freeze(['off', 'fill', 'submit'])

/** 把 `autofill` 抹成三个合法值之一；不认识的一律回到默认 `fill`（读文件时不猜、也不报错）。 */
export function normalizeAutofillMode(value) {
  const mode = asText(value).toLowerCase()
  return AUTOFILL_MODES.includes(mode) ? mode : 'fill'
}

/**
 * 内置固定站点（0.7.0）：**永远在列表里、永远排第 0 位、不能删**。
 *
 * 为什么写死在代码里而不是只靠 library.json：使用者要的是"站点列表永远有一条 DeepSeek"，
 * 而"永远"这件事只能由**读的那一方**保证——文件被删、被手改、旧版本写回，都不能让它消失。
 * 所以 `normalizeSites` 每次读出来都先把它放回去；文件里那一条只是"播种过"的痕迹，
 * 内容一律以这里的常量为准（url / note 固定，`username` 恒为空串——它只是给界面一个固定入口，
 * 不是给"存密码登录"用的，所以 `page_login` 对它仍会如实说"没存账号"）。
 *
 * 名字是身份（与 remove / move 的判据同一口径，大小写不敏感）。
 */
export const BUILTIN_SITE = Object.freeze({
  name: 'deepseek',
  url: 'https://chat.deepseek.com/',
  username: '',
  note: '内置：DeepSeek 网页对话（固定，不可删）',
  fixed: true,
  order: 0,
  autofill: 'fill',
})

/** 内置站点的名字（所有按名字判"是不是内置"的入口共用这一个常量）。 */
export const BUILTIN_SITE_NAME = BUILTIN_SITE.name

/** 这个名字是不是内置那条（大小写不敏感，与站点里其它按名字比较的地方同口径）。 */
export function isBuiltinSite(name) {
  return asText(name).toLowerCase() === BUILTIN_SITE_NAME
}

/**
 * 名字留空时自动生成：`域名首段（账号）`，例如 `github（alice）`。
 *
 * 为什么按"域名 + 账号"而不是只按域名：**站点是账户级**——同一个 github.com 可以有多条
 * （工作号 / 个人号），只按域名会撞名、也看不出这条是谁。
 * url 解析不出来时返回空串，由调用方报"缺少站点名"。
 */
export function autoSiteName(url, username) {
  let host = ''
  try { host = new URL(asText(url)).hostname } catch { host = '' }
  if (!host) return ''
  const label = host.replace(/^www\./i, '').split('.')[0] || host
  const user = asText(username)
  return user ? `${label}（${user}）` : label
}

/**
 * 把文件里的 `sites` 抹成固定形状：**只认 name / url / username / note / autofill / order 六个字段**
 * （0.14.0 多一个 `autofill`，缺失 / 不认识的时候按 `fill` 兜底），
 * 没有 name 的记录直接丢（名字是身份：没有名字的站既不能登录也不能删）。
 *
 * 0.7.0 起多一层：**内置站点永远在第 0 位**——文件里那条（如果有）不参与排序，
 * 一律换成 `BUILTIN_SITE` 的常量值；其余站点按 order 排好之后从 1 开始编号。
 * 于是"内置那条在不在文件里"不影响列表，读出来一定在。
 *
 * `order` 缺失时按数组下标补（手改文件的场景），最后**统一重排成 0..n-1**：
 * 排序字段只用一份真相，不给人留下"order 有洞"的中间态。
 *
 * @param {unknown} raw
 * @returns {Array<{name:string,url:string,username:string,note:string,order:number,fixed:boolean}>}
 */
export function normalizeSites(raw) {
  const list = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const input = item && typeof item === 'object' ? item : {}
      const name = asText(input.name)
      if (!name) continue
      // 内置那条不跟着文件走（文件里可能被改过 / 被删过），下面统一放回去
      if (isBuiltinSite(name)) continue
      const order = Number(input.order)
      list.push({
        name,
        url: asText(input.url),
        username: asText(input.username),
        note: asText(input.note),
        // 0.14.0：站点级自动填充（`off` / `fill` / `submit`，默认 `fill`）
        autofill: normalizeAutofillMode(input.autofill),
        wanted: Number.isFinite(order) ? order : list.length,
      })
    }
  }
  // 稳定排序：order 相同的保持文件里的先后，反复读同一份文件顺序不变
  list.sort(function (left, right) { return left.wanted - right.wanted })
  const rest = list.map(function (item, index) {
    return {
      name: item.name, url: item.url, username: item.username, note: item.note,
      autofill: item.autofill, order: index + 1, fixed: false,
    }
  })
  // 内置站点钉在第 0 位：其余站点的 order 从 1 开始，永远排在它后面
  return [{
    name: BUILTIN_SITE.name, url: BUILTIN_SITE.url, username: BUILTIN_SITE.username,
    note: BUILTIN_SITE.note, autofill: BUILTIN_SITE.autofill, order: 0, fixed: true,
  }].concat(rest)
}

/**
 * 读站点段（**不排队**，调用方决定要不要进 `serialized`）。
 *
 * 还没播种时会顺手把 webvault 的站点抄进来并写盘（判据见文件头）。
 * 播种失败（磁盘写不进去）要如实说——但**不抛**：站点仍然按内存里那份返回，
 * 下次工具调用会再试一次。
 *
 * @param {string} [dshHome]
 * @returns {Promise<{sites:Array<object>, sitesVersion:number, file:string, reason:string, seeded:boolean, data:object}>}
 */
async function loadSites(dshHome = resolveDshHome()) {
  const store = await readStore(dshHome)
  const data = store.data
  let sites = normalizeSites(data.sites)
  let sitesVersion = asVersion(data.sitesVersion)
  let seeded = false
  let reason = store.reason

  if (!Array.isArray(data.sites)) {
    const webvault = await readSites(dshHome)
    sites = normalizeSites(webvault.sites.map(function (site) {
      return { name: site.name, url: site.url, username: site.username, note: site.notes }
    }))
    sitesVersion += 1
    seeded = true
    try {
      await writeStore(store.file, {
        sites,
        sitesVersion,
        history: data.history,
        favorites: data.favorites,
      })
    } catch (error) {
      // 播种没落盘：站点照常可用，但要说清"下次还会再播一次"
      reason = `播种写盘失败（${error?.code ?? 'unknown'}）：${error?.message ?? error}`
    }
  }
  return { sites, sitesVersion, file: store.file, reason, seeded, data }
}

/** 读站点段（进写队列：播种那一步是读改写，不能和别的写撞在一起）。 */
export async function readSitesStore(dshHome = resolveDshHome()) {
  return serialized(function () { return loadSites(dshHome) })
}

/**
 * 问宿主的 `credentials` 服务：这个站存过密码没有（**不读密码本身**）。
 *
 * 两条记录按优先级试：`webview/<name>`（本插件）→ `webvault/<name>`（老地方）。
 * 宿主没有凭据服务时 `unavailable: true`（不是错误，是"这台机器上问不了"）。
 *
 * @returns {Promise<{configured:boolean, unavailable:boolean, error:string, scope:string}>}
 */
export async function sitePasswordConfigured(ctx, name) {
  const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
  if (typeof credentials?.readRecord !== 'function') {
    return { configured: false, unavailable: true, error: '', scope: '' }
  }
  for (const scope of [SITE_PASSWORD_SCOPE, SITE_PASSWORD_FALLBACK_SCOPE]) {
    try {
      const record = await credentials.readRecord(`${scope}/${name}`)
      const key = typeof record?.key === 'string' ? record.key : ''
      if (key.length > 0) return { configured: true, unavailable: false, error: '', scope }
    } catch (error) {
      return { configured: false, unavailable: false, error: String(error?.message ?? error), scope }
    }
  }
  return { configured: false, unavailable: false, error: '', scope: '' }
}

/**
 * 读某个站的密码本身（登录用）：先 `webview/<name>`，读不到再 `webvault/<name>`。
 *
 * **只回"有没有"与密码**，读不到要说清是哪一种：没凭据服务 / 两条都没存 / 读的时候出错，
 * 三种排查方向完全不同。
 *
 * @returns {Promise<{password:string, configured:boolean, unavailable:boolean, error:string, scope:string}>}
 */
export async function readSiteSecret(ctx, name) {
  const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
  if (typeof credentials?.readRecord !== 'function') {
    return { password: '', configured: false, unavailable: true, error: '', scope: '' }
  }
  for (const scope of [SITE_PASSWORD_SCOPE, SITE_PASSWORD_FALLBACK_SCOPE]) {
    try {
      const record = await credentials.readRecord(`${scope}/${name}`)
      const password = typeof record?.key === 'string' ? record.key : ''
      if (password.length > 0) return { password, configured: true, unavailable: false, error: '', scope }
    } catch (error) {
      return { password: '', configured: false, unavailable: false, error: String(error?.message ?? error), scope }
    }
  }
  return { password: '', configured: false, unavailable: false, error: '', scope: '' }
}

/**
 * 站点段 + 每个站"有没有密码"（`page_sites` / `page_library` / 下发给客户端那份的共用视图）。
 *
 * @param {object} ctx 插件上下文（`ctx.get('credentials')` 是软依赖）
 * @param {string} [dshHome]
 */
export async function sitesView(ctx, dshHome = resolveDshHome()) {
  const state = await readSitesStore(dshHome)
  const sites = []
  for (const site of state.sites) {
    const record = await sitePasswordConfigured(ctx, site.name)
    sites.push({
      name: site.name,
      url: site.url,
      username: site.username,
      note: site.note,
      // 0.14.0：下发也带上自动填充档位（`page_site_edit {action:"autofill"}` 改的就是它）
      autofill: site.autofill,
      order: site.order,
      // 0.7.0：内置站点标记（客户端据此把「删除 / 拖动」置灰，右键菜单也据此决定能点什么）
      fixed: site.fixed === true,
      passwordConfigured: record.configured === true,
      passwordUnavailable: record.unavailable === true,
      passwordError: record.error,
      passwordScope: record.scope,
    })
  }
  const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
  return {
    sites,
    file: state.file,
    reason: state.reason,
    sitesVersion: state.sitesVersion,
    seeded: state.seeded === true,
    credentialsAvailable: typeof credentials?.readRecord === 'function',
  }
}

/**
 * 按名字找站点（登录用；大小写不敏感）。
 *
 * @param {string} name
 * @param {string} [dshHome]
 * @returns {Promise<{site:null|object, reason:string, file:string}>}
 */
export async function readSiteForLogin(name, dshHome = resolveDshHome()) {
  const state = await readSitesStore(dshHome)
  const wanted = asText(name).toLowerCase()
  const site = state.sites.find(function (item) { return item.name.toLowerCase() === wanted })
  if (site === undefined) {
    return {
      site: null,
      reason: `站点里没有「${name}」（page_site_edit {action:"add", name, url} 加一个；page_sites 看有哪些）`,
      file: state.file,
    }
  }
  return { site, reason: '', file: state.file }
}

/**
 * 把站点段写回文件并自增 `sitesVersion`（`data` 里其余段原样带着，绝不抹掉历史 / 收藏）。
 *
 * @param {{file:string, data:object, sitesVersion:number}} state `loadSites` 的返回
 * @param {Array<object>} next 新的站点数组（会重新编号 order）
 */
async function persistSites(state, next) {
  // **数组里的先后就是新的顺序**：先按位置重编号再交给 `normalizeSites`
  // （它按 `order` 稳定排序；直接用数组里那些过期的 order，刚挪过的位置会被排回去
  //  ——0.6.0 冒烟时真撞到：move 报了 toIndex 0，落盘却一动不动）
  const renumbered = next.map(function (site, index) {
    return {
      name: site.name,
      url: site.url,
      username: site.username,
      note: site.note,
      // 逐字带上：漏了这一行，一次 move 就会把这个站的 autofill 打回默认值
      autofill: site.autofill,
      order: index,
    }
  })
  const sites = normalizeSites(renumbered)
  const sitesVersion = state.sitesVersion + 1
  await writeStore(state.file, {
    sites,
    sitesVersion,
    history: state.data.history,
    favorites: state.data.favorites,
  })
  return { sites, sitesVersion, file: state.file }
}

/**
 * 站点段的增删排序。**整个「读 → 改 → 写」在同一个队列里**，并发调用不会互相覆盖。
 *
 * 语义（与工具描述逐字对应）：
 *   - `add`：name 唯一（**重名报错**，不静默改已存在的那个），order 追加到末尾；
 *   - `remove`：不存在时如实说"本来就没有"（`ok:true` + `removed:false`，不是错误）；
 *   - `move`：`toIndex` 0 基，**越界夹到合法范围**，移动后重排所有 order；
 *   - `list`：按 order 读出来（只读，不写盘、不动版本）；
 *   - `autofill`（0.14.0）：改站点级自动填充档位 `off` / `fill` / `submit`（`mode` 必填，
 *     不认识就**明确报错**，不静默落回默认值——那会让人以为改成了）。
 *
 * 0.7.0 起内置站点（`BUILTIN_SITE`）多两条硬规则，都**明确回话**、不静默：
 *   - `remove` 内置那条 → `ok:false` + 原因（它删不掉）；
 *   - `move` 内置那条 → 一律夹回第 0 位（`pinned:true`）；别的站也不许挪到第 0 位（同样夹到 1）。
 *
 * @param {'add'|'remove'|'move'|'list'|'autofill'} action
 * @param {{name?:string, url?:string, username?:string, note?:string, toIndex?:number, mode?:string}} input
 * @param {string} [dshHome]
 * @returns {Promise<object>}
 */
export async function sitesEdit(action, input, dshHome = resolveDshHome()) {
  const name = asText(input?.name)
  try {
    return await serialized(async function () {
      const state = await loadSites(dshHome)
      const sites = state.sites.slice()
      const indexOf = function (wanted) {
        return sites.findIndex(function (item) { return item.name.toLowerCase() === wanted.toLowerCase() })
      }

      if (action === 'list') {
        return {
          ok: true,
          action: 'list',
          changed: false,
          sites,
          sitesVersion: state.sitesVersion,
          file: state.file,
          reason: state.reason,
        }
      }

      if (action === 'add') {
        const url = asText(input?.url)
        if (!url) return { ok: false, action, reason: '给这个站点一个登录页地址（url，例如 https://example.com）。' }
        // 名字留空 → 自动生成「域名（账号）」：站点是"账户级"的，同 host 多条也能一眼分清是谁
        const addName = name || autoSiteName(url, input?.username)
        if (!addName) return { ok: false, action, reason: '缺少站点名：可以留空自动生成（域名（账号）），或直接写一个名字。' }
        // 内置那条已经在列表里（`normalizeSites` 每次都会放回去），所以走不到下面那个"重名"分支；
        // 但它的 url / note 是固定的，"先 remove 再 add"对它没有意义，这里单独把话说清
        if (isBuiltinSite(addName)) {
          return {
            ok: false,
            action,
            reason: `「${BUILTIN_SITE_NAME}」是内置固定站点（列表第 1 位，url 固定）：不用添加、也改不了。`,
            sites,
            sitesVersion: state.sitesVersion,
            file: state.file,
          }
        }
        if (indexOf(addName) >= 0) {
          return {
            ok: false,
            action,
            reason: `站点「${addName}」已经存在（名字是身份：重名会分不清登录页与密码）。`
              + '要改它请先 remove 再 add；要看全部用 action:"list"。',
            sites,
            sitesVersion: state.sitesVersion,
            file: state.file,
          }
        }
        sites.push({ name: addName, url, username: asText(input?.username), note: asText(input?.note), order: sites.length })
        const saved = await persistSites(state, sites)
        return { ok: true, action, changed: true, name: addName, added: true, ...saved }
      }

      if (action === 'autofill') {
        // 0.14.0：改站点级自动填充档位（`off` / `fill` / `submit`）
        if (!name) return { ok: false, action, reason: '缺少 name（要改哪个站）。' }
        const at = indexOf(name)
        if (at < 0) return { ok: false, action, reason: `站点里没有「${name}」（page_sites 看有哪些）。` }
        const typed = asText(input?.mode).toLowerCase()
        if (!AUTOFILL_MODES.includes(typed)) {
          return { ok: false, action, reason: `mode 只能是 off / fill / submit（拿到 ${JSON.stringify(input?.mode)}）。` }
        }
        const same = { ok: true, action, changed: false, name, mode: typed, sites, sitesVersion: state.sitesVersion, file: state.file }
        if (sites[at].autofill === typed) return { ...same, reason: '本来就是这一档，没动' }
        sites[at] = { ...sites[at], autofill: typed }
        return { ok: true, action, changed: true, name: sites[at].name, mode: typed, ...(await persistSites(state, sites)) }
      }

      if (action === 'remove') {
        if (!name) return { ok: false, action, reason: '缺少 name（要删哪个站）。' }
        // 内置站点**明确拒绝**（不是"本来就没有"）：说清它为什么删不掉，比悄悄删一个空壳诚实
        if (isBuiltinSite(name)) {
          return {
            ok: false,
            action,
            changed: false,
            removed: false,
            name: BUILTIN_SITE_NAME,
            fixed: true,
            sites,
            sitesVersion: state.sitesVersion,
            file: state.file,
            reason: `「${BUILTIN_SITE_NAME}」是内置固定站点，不能删除（它永远在列表第 1 位，删了下次读也会自己回来）。`
              + '要让它不出现在界面上，只能在客户端那边隐藏，账本里这一条由插件自己维护。',
          }
        }
        const at = indexOf(name)
        if (at < 0) {
          return {
            ok: true,
            action,
            changed: false,
            removed: false,
            name,
            sites,
            sitesVersion: state.sitesVersion,
            file: state.file,
            reason: `本来就没有站点「${name}」`,
          }
        }
        const gone = sites.splice(at, 1)[0]
        const saved = await persistSites(state, sites)
        return { ok: true, action, changed: true, removed: true, name: gone.name, removedSite: gone, ...saved }
      }

      if (action === 'move') {
        if (!name) return { ok: false, action, reason: '缺少 name（要挪哪个站）。' }
        const at = indexOf(name)
        if (at < 0) {
          return { ok: false, action, reason: `站点里没有「${name}」（page_sites 看有哪些）。`, sites, file: state.file }
        }
        const rawTo = input?.toIndex
        const wanted = Number(rawTo)
        if (!Number.isFinite(wanted)) {
          return { ok: false, action, reason: `toIndex 必须是整数（拿到 ${JSON.stringify(rawTo)}）。` }
        }
        const truncated = Math.trunc(wanted)
        // 越界夹到合法范围：客户端拖到最上面 / 最下面时给的位置常常是 -1 或 length
        let target = Math.max(0, Math.min(sites.length - 1, truncated))
        // 0.7.0：第 0 位属于内置站点。内置那条挪走就**夹回 0**；别的站也不许排到它前面
        // （两种都标 `pinned:true` 回来，客户端才知道"拖了但没动"是规则，不是拖坏了）
        let pinned = false
        if (isBuiltinSite(name)) {
          if (target !== 0) { target = 0; pinned = true }
        } else if (target === 0 && sites.length > 1) {
          target = 1
          pinned = true
        }
        const clamped = target !== truncated
        if (target === at) {
          return {
            ok: true,
            action,
            changed: false,
            name,
            fromIndex: at,
            toIndex: at,
            clamped,
            pinned,
            sites,
            sitesVersion: state.sitesVersion,
            file: state.file,
          }
        }
        const moving = sites.splice(at, 1)[0]
        sites.splice(target, 0, moving)
        const saved = await persistSites(state, sites)
        return {
          ok: true,
          action,
          changed: true,
          name: moving.name,
          fromIndex: at,
          toIndex: target,
          clamped,
          pinned,
          ...saved,
        }
      }

      return { ok: false, action, reason: `不认识的 action：${String(action)}（只有 add / remove / move / list / autofill）。` }
    })
  } catch (error) {
    return {
      ok: false,
      action,
      reason: `写不进 ${libraryFile(dshHome)}（${error?.code ?? 'unknown'}）：${error?.message ?? error}`,
    }
  }
}

/**
 * 改密码 / 解除登录之后把 `sitesVersion` 推一格（界面要知道"这个站现在（没）有密码了"）。
 * 失败不影响密码本身。
 */
export async function bumpSitesVersion(dshHome) {
  try {
    return await serialized(async function () {
      const state = await loadSites(dshHome)
      const sitesVersion = state.sitesVersion + 1
      await writeStore(state.file, {
        sites: state.sites,
        sitesVersion,
        history: state.data.history,
        favorites: state.data.favorites,
      })
      return { sitesVersion }
    })
  } catch (error) {
    return { sitesVersion: 0, error: `${error?.code ?? 'unknown'}：${error?.message ?? error}` }
  }
}

/**
 * 把密码写进**宿主凭据服务**的本插件记录 `webview/<name>`（只进凭据服务，不进 library.json）。
 *
 * 写完**读回来验一次**：`configured` 是"凭据服务里真的读得到"，不是"我以为写进去了"。
 * 返回值里**没有密码本身**，调用方也无从回显。
 *
 * @param {object} ctx 插件上下文（要凭据服务）
 * @param {string} name 站点名（必须已经在本插件的站点段里）
 * @param {string} password 密码
 * @param {string} [dshHome]
 * @returns {Promise<{ok:boolean, name?:string, scope?:string, configured?:boolean, sitesVersion?:number, reason?:string}>}
 */
export async function writeSitePassword(ctx, name, password, dshHome = resolveDshHome()) {
  const siteName = asText(name)
  const secret = typeof password === 'string' ? password : ''
  if (!siteName) return { ok: false, reason: '缺少 name（站点名）。' }
  if (secret.length === 0) return { ok: false, reason: '缺少 password（空密码不写：那会把已存的干净地擦掉也不是本意）。' }

  const found = await readSiteForLogin(siteName, dshHome)
  if (!found.site) return { ok: false, reason: found.reason }

  const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
  if (typeof credentials?.modifyRecord !== 'function') {
    return { ok: false, reason: '宿主没有 credentials.modifyRecord（凭据服务不可写），密码存不进去。' }
  }
  try {
    // 记录形状只能是 `{ kind:'api-key', key }`：多一个字段会让 .credentials.yaml 下次启动整份解析失败
    await credentials.modifyRecord(`${SITE_PASSWORD_SCOPE}/${found.site.name}`, function () {
      return { kind: 'api-key', key: secret }
    })
  } catch (error) {
    return { ok: false, reason: `写凭据失败（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }

  const verified = await readSiteSecret(ctx, found.site.name)
  const bumped = await bumpSitesVersion(dshHome)
  return {
    ok: verified.configured === true,
    name: found.site.name,
    scope: verified.scope || SITE_PASSWORD_SCOPE,
    configured: verified.configured === true,
    sitesVersion: bumped.sitesVersion ?? 0,
    reason: verified.configured === true ? '' : '写进去了但读回来是空的：凭据服务可能没落盘（看宿主日志）',
  }
}

