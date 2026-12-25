/**
 * 历史与收藏（`page_history` / `page_favorite` / `library`）：宿主自己落一份
 * `<DSH_HOME>/webview/library.json`，两个数组：`history` 与 `favorites`。
 *
 * 为什么不复用客户端那份「最近打开」（`client.js` 的 localStorage）：那一份是**界面状态**
 * （最多 20 条、跟着这个窗口走）；这里要的是**可搜索、跨会话、模型也能读**的账本，
 * 同一个地址去重之后还要能数访问次数。两份各管一段，谁也不复制谁。
 *
 * 三条硬约定（与 `sites.js` 同一套口径）：
 *   1. 文件不存在 → 空库；**坏 JSON / 结构不对 → 先备份成 `library.json.bak` 再当空库**，
 *      绝不抛错，也绝不把原文件的第一现场弄丢；
 *   2. 写盘一律**原子**（同目录临时文件 + rename）：半截文件会让下一次启动直接进"坏 JSON"分支；
 *   3. 两个数组都有**上限**（历史 500 / 收藏 200），超了裁最旧的——没有上限的文件迟早变成垃圾场。
 *
 * 还有一条**下发给客户端**的路（`pushLibrary`）：客户端渲染站点 / 收藏 / 历史三份列表，
 * 它自己读不到文件，所以由宿主把数据塞进一条 `{cmd:'library', args:{sites,favorites,history,sitesVersion}}`
 * 命令里（与已有的 `sites` 命令同一个模式）。推失败**不影响**工具返回——列表是界面的事，
 * 不能因为界面没连上就把工具判失败。
 *
 * 0.6.0：文件里多了 `sites` 段（站点可人工增删 / 拖动排序，见 `sites-store.js`）。
 * 文件 IO 也因此搬到 `store.js`——站点段与这里的历史 / 收藏改的是**同一份文件**，
 * 各自持一份"读 → 改 → 写"必然互相抹掉；本文件写盘时会把 `sites` / `sitesVersion` 原样带上。
 */
import { resolveDshHome } from './home.js'
import { CLIENT_CSS } from './client-styles.js'
import { jsonSafe } from './runner.js'
import { sitesView } from './sites-store.js'
import { LIBRARY_DIR, libraryFile, readStore, serialized, writeStore } from './store.js'

// 文件路径与"原子写 / 串行化"都搬到 `store.js`（0.6.0：站点段要共用同一个写队列）。
// 这里原样转出去，调用方不用跟着改 import。
export { LIBRARY_DIR, libraryFile }

/** 历史条数上限：超过就裁最旧的。 */
export const HISTORY_MAX = 500
/** 收藏条数上限。 */
export const FAVORITES_MAX = 200
/** `library` 工具一次给模型看多少条历史（文件里可以有 500 条，工具结果不能一次刷 500 行）。 */
export const HISTORY_VIEW_MAX = 40

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** ISO 时间戳只留到分钟：账本要的是"哪天几点"，不是毫秒。 */
function stamp(value) {
  const text = asText(value)
  return text.length >= 16 ? `${text.slice(0, 10)} ${text.slice(11, 16)}` : text
}

/**
 * 一条历史记录抹成固定形状：`{url,title,at,visits}`。
 * 缺 `url` 的记录没有身份，直接丢掉（其余缺字段补空串，不算坏库）。
 */
function toHistoryItem(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const url = asText(input.url)
  if (!url) return null
  const visits = Number(input.visits)
  return {
    url,
    title: asText(input.title),
    at: asText(input.at),
    visits: Number.isFinite(visits) && visits > 0 ? Math.round(visits) : 1,
  }
}

/** 一条收藏：`{url,title,at,note}`；`note` 可以没有。 */
function toFavoriteItem(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const url = asText(input.url)
  if (!url) return null
  return {
    url,
    title: asText(input.title),
    at: asText(input.at),
    note: asText(input.note),
  }
}

function toList(raw, mapper, max) {
  if (!Array.isArray(raw)) return []
  const items = []
  for (const item of raw) {
    const mapped = mapper(item)
    if (mapped !== null) items.push(mapped)
    if (items.length >= max) break
  }
  return items
}

/**
 * 读账本。**永远不抛**：读不出来给空数组 + 一句原因。
 *
 * 原始文件与"坏 JSON 先备份成 `.bak`"那一段在 `store.js`（`readStore`）；
 * 这里只把 history / favorites 两段抹成固定形状，`sites` 段**原样带着**——
 * 它的规范形状归 `sites-store.js` 管，本文件不解释，也绝不改写。
 *
 * @param {string} [dshHome]
 * @returns {Promise<{history: Array<object>, favorites: Array<object>, sites: unknown, sitesVersion: number, file: string, reason: string}>}
 */
export async function readLibrary(dshHome = resolveDshHome()) {
  const store = await readStore(dshHome)
  return {
    history: toList(store.data.history, toHistoryItem, HISTORY_MAX),
    favorites: toList(store.data.favorites, toFavoriteItem, FAVORITES_MAX),
    // 站点段原样带走、写盘时原样还回去：记一次历史不该顺手把站点抹掉
    sites: store.data.sites,
    sitesVersion: Number.isFinite(Number(store.data.sitesVersion)) ? Number(store.data.sitesVersion) : 0,
    file: store.file,
    reason: store.reason,
  }
}

/**
 * 写回历史 / 收藏（`sites` / `sitesVersion` 从读到的账本原样带上）。
 *
 * 为什么不是"只写这一段"：整份文件只有一份真相，写盘就是**整份覆盖**——
 * 少带一段就等于删掉那一段（0.6.0 之前没有 sites 段，所以只写两个数组没事）。
 *
 * @param {object} library `readLibrary` 的返回
 * @param {{history:Array<object>, favorites:Array<object>}} patch 要换掉的两段
 */
async function writeLibrary(library, patch) {
  const version = Number(library?.sitesVersion)
  await writeStore(library.file, {
    sites: library?.sites,
    sitesVersion: Number.isFinite(version) && version > 0 ? version : undefined,
    history: patch.history,
    favorites: patch.favorites,
  })
}

/**
 * 记一次访问（成功 `open` / `tab_new` 之后由 `tools.js` 调）。
 *
 * 同 URL 去重：保留最新那条（开头），`visits + 1`；超过 `HISTORY_MAX` 裁最旧。
 * **任何异常都变成 `{recorded:false, error}`**：记账失败不能连累页面本身。
 *
 * @param {string} url
 * @param {string} [title]
 * @param {string} [dshHome]
 * @returns {Promise<{recorded:boolean, visits?:number, error?:string}>}
 */
export async function rememberVisit(url, title, dshHome = resolveDshHome()) {
  const target = asText(url)
  if (!target) return { recorded: false, error: '没有 url' }
  // 空白页（`about:blank#租约`）不算一次访问：那个地址是外壳自己造的
  if (target.startsWith('about:')) return { recorded: false, error: 'about: 空白页不算访问' }
  try {
    return await serialized(async function () {
      const library = await readLibrary(dshHome)
      const previous = library.history.find(function (item) { return item.url === target })
      const rest = library.history.filter(function (item) { return item.url !== target })
      const entry = {
        url: target,
        // 新标题为空时保留上一次的：很多页面加载完才给标题，别把好标题抹成空串
        title: asText(title) || (previous ? previous.title : ''),
        at: new Date().toISOString(),
        visits: (previous ? previous.visits : 0) + 1,
      }
      rest.unshift(entry)
      if (rest.length > HISTORY_MAX) rest.length = HISTORY_MAX
      await writeLibrary(library, { history: rest, favorites: library.favorites })
      return { recorded: true, visits: entry.visits }
    })
  } catch (error) {
    return { recorded: false, error: `${error?.code ?? 'unknown'}：${error?.message ?? error}` }
  }
}

/**
 * 收藏增删。同 URL 去重：`add` 重复调只更新标题 / 备注，不新增第二条。
 *
 * @param {'add'|'remove'} action
 * @param {{url:string, title?:string, note?:string}} input
 * @param {string} [dshHome]
 * @returns {Promise<{ok:boolean, reason?:string, added?:boolean, replaced?:boolean, removed?:boolean, entry?:object, total?:number}>}
 */
export async function favoritesWrite(action, input, dshHome = resolveDshHome()) {
  const target = asText(input?.url)
  if (!target) return { ok: false, reason: '缺少 url（收藏 / 取消收藏都要以地址为身份）。' }
  try {
    return await serialized(async function () {
      const library = await readLibrary(dshHome)
      const previous = library.favorites.find(function (item) { return item.url === target })
      const rest = library.favorites.filter(function (item) { return item.url !== target })

      if (action === 'remove') {
        if (previous === undefined) {
          return { ok: true, removed: false, reason: `收藏里没有这个地址：${target}`, total: rest.length }
        }
        await writeLibrary(library, { history: library.history, favorites: rest })
        return { ok: true, removed: true, entry: previous, total: rest.length }
      }

      const entry = {
        url: target,
        title: asText(input?.title) || (previous ? previous.title : ''),
        // 第一次收藏的时间是这条记录的身份之一，再改备注不重置它
        at: previous ? previous.at : new Date().toISOString(),
        note: input?.note === undefined || input?.note === null ? (previous ? previous.note : '') : asText(input?.note),
      }
      rest.unshift(entry)
      if (rest.length > FAVORITES_MAX) rest.length = FAVORITES_MAX
      await writeLibrary(library, { history: library.history, favorites: rest })
      return { ok: true, added: true, replaced: previous !== undefined, entry, total: rest.length }
    })
  } catch (error) {
    return { ok: false, reason: `写不进 ${libraryFile(dshHome)}（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
}

/**
 * 三份数据（客户端那条 `library` 命令的载荷，也是 `page_library` 工具的内容）。
 *
 * `sites` 按本插件账本里的 `sites` 段输出（含 `order` 与 `passwordConfigured`，
 * 见 `sites-store.js`；还没播种时它会从 webvault 抄一次）；
 * `history` 按时间倒序（文件里本来就是按下标最新在前）。
 */
export async function libraryData(ctx, dshHome = resolveDshHome()) {
  const [library, sites] = await Promise.all([readLibrary(dshHome), sitesView(ctx, dshHome)])
  return {
    sites: sites.sites.map(function (site) {
      return {
        name: site.name,
        url: site.url,
        username: site.username,
        note: site.note,
        order: site.order,
        // 0.7.0：右键菜单要的三样——是不是内置（不可删）、有没有密码、密码存在哪一条
        fixed: site.fixed === true,
        passwordConfigured: site.passwordConfigured === true,
        passwordScope: site.passwordScope ?? '',
        // 0.14.0：密码本式自动填充的站点档位（`off` / `fill` / `submit`，默认 `fill`）
        autofill: site.autofill ?? 'fill',
      }
    }),
    // 每次站点段改动自增的版本号：客户端靠它判断"要不要重画抽屉"
    sitesVersion: sites.sitesVersion,
    favorites: library.favorites,
    history: library.history,
    file: library.file,
    reason: library.reason || sites.reason,
    sitesFile: sites.file,
    credentialsAvailable: sites.credentialsAvailable,
  }
}

/**
 * 把三份数据**下发**给客户端（`{cmd:'library', args:{...}}`），客户端自己渲染列表。
 *
 * 只入队、不等回话：列表是界面的事，工具不该为它多等一秒；客户端没连上时这条命令
 * 就静静躺在队列里，等它下一次 poll 来领（与 `sites` 同一个模式）。
 * **永不抛**——推不动就是推不动，调用方的工具返回不受影响。
 *
 * @returns {Promise<{pushed:boolean, commandId?:string, counts?:object, error?:string}>}
 */
export async function pushLibrary(ctx, hub) {
  if (!hub || typeof hub.enqueue !== 'function') return { pushed: false, error: '没有命令通道' }
  try {
    const data = await libraryData(ctx)
    const args = {
      sites: data.sites,
      favorites: data.favorites,
      history: data.history,
      sitesVersion: data.sitesVersion,
      // 0.7.1：外壳样式也搭这条命令下发（`src/client-styles.js`，内容是从 `client.js` 原样搬过去的）。
      // 客户端收到后写进 `#dsh-webview-style` 的 textContent——每次都给，客户端每次都重写（热重载后旧样式表会被顶掉）。
      css: CLIENT_CSS,
    }
    const command = hub.enqueue('library', args)
    return {
      pushed: true,
      commandId: command.id,
      counts: {
        sites: args.sites.length,
        favorites: args.favorites.length,
        history: args.history.length,
        sitesVersion: args.sitesVersion,
      },
    }
  } catch (error) {
    return { pushed: false, error: `${error?.code ?? 'unknown'}：${error?.message ?? error}` }
  }
}

/** 工具里用的"推一下，失败就算"：结论里带一句真相，不吞掉。 */
export async function pushLibraryQuietly(ctx, hub) {
  return pushLibrary(ctx, hub)
}

// ---------------------------------------------------------------- 工具表
//
// 三条都是**纯宿主命令**（`local`）：直接读文件，浏览器没连上也能用。
// 放在本文件而不是 `commands.js`：那张表已经 580 多行，再塞就顶破单文件 600 行的硬上限。

/** 历史的一行：时间 / 标题 / 地址 / 访问次数。 */
function historyLines(items) {
  return items.map(function (item) {
    const when = stamp(item.at).padEnd(16)
    const title = (item.title || '(无标题)').slice(0, 46).padEnd(46)
    const visits = item.visits > 1 ? `×${item.visits}` : ''
    return `${when}${title}${item.url}${visits ? `  ${visits}` : ''}`
  }).join('\n')
}

export const LIBRARY_COMMANDS = Object.freeze([
  {
    tool: 'page_history',
    cmd: 'history',
    waitMs: 10_000,
    description: '看宿主记下来的访问历史（每次成功 page_open / page_tabs new 都会记一条，同地址去重并累计 visits）。'
      + '**纯宿主命令**：读 `<DSH_HOME>/webview/library.json`，不经过客户端。'
      + '可按关键词 q 过滤（地址或标题包含，不区分大小写），最多看 500 条里的前 N 条（默认 20）。',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '可选：按地址或标题过滤（子串，不区分大小写）' },
        limit: { type: 'number', description: '最多显示几条（默认 20，上限 100）' },
      },
      additionalProperties: false,
    },
    build(input) {
      const q = typeof input.q === 'string' ? input.q.trim() : ''
      const rawLimit = input.limit === undefined || input.limit === null ? 20 : Number(input.limit)
      if (!Number.isInteger(rawLimit)) return { error: `limit 必须是整数（拿到 ${JSON.stringify(input.limit)}）。` }
      const limit = Math.max(1, Math.min(100, rawLimit))
      return { args: { q: q.toLowerCase(), limit } }
    },
    async local(args) {
      const library = await readLibrary()
      const keyword = args.q
      const hits = keyword
        ? library.history.filter(function (item) {
          return item.url.toLowerCase().includes(keyword) || item.title.toLowerCase().includes(keyword)
        })
        : library.history
      const shown = hits.slice(0, args.limit)
      return {
        value: {
          ok: true,
          q: keyword,
          total: hits.length,
          stored: library.history.length,
          limit: args.limit,
          items: shown,
          file: library.file,
          reason: library.reason,
        },
      }
    },
    render(value) {
      const items = Array.isArray(value?.items) ? value.items : []
      const reason = String(value?.reason ?? '')
      if (items.length === 0) {
        return {
          summary: reason
            ? `历史读不出来：${reason}`
            : (value?.q ? `历史里没有匹配「${value.q}」的地址（共 ${value?.stored ?? 0} 条）` : '历史还是空的（用 page_open 打开一个网页就会记一条）'),
          details: jsonSafe({ total: value?.total ?? 0, stored: value?.stored ?? 0, file: value?.file ?? '', reason }),
        }
      }
      const total = Number(value?.total ?? items.length)
      const stored = Number(value?.stored ?? total)
      return {
        summary: `历史命中 ${total} 条（账本里共 ${stored} 条），显示前 ${items.length} 条`
          + `${value?.q ? `；关键词「${value.q}」` : ''}${reason ? `；注意：${reason}` : ''}`,
        text: historyLines(items),
        details: jsonSafe({ total, stored, limit: value?.limit ?? items.length, items, file: value?.file ?? '', reason }),
      }
    },
  },
  {
    tool: 'page_favorite',
    cmd: 'favorite',
    waitMs: 10_000,
    description: '收藏有价值的网页：action=add 记一条（同 url 去重，可带 note），remove 删一条，list 列出来。'
      + 'add / remove 必须给 url。**纯宿主命令**：写 `<DSH_HOME>/webview/library.json` 的 favorites（最多 200 条），不经过客户端。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'remove', 'list'], description: '要做什么' },
        url: { type: 'string', description: '地址（add / remove 必填）' },
        title: { type: 'string', description: 'add 时可选的标题' },
        note: { type: 'string', description: 'add 时可选的备注（例如"这页有报价单"）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    build(input) {
      const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : ''
      if (!['add', 'remove', 'list'].includes(action)) {
        return { error: `action 必须是 add / remove / list（拿到 ${JSON.stringify(input.action)}）。` }
      }
      const url = typeof input.url === 'string' ? input.url.trim() : ''
      if (action !== 'list' && !url) return { error: `action=${action} 需要 url。` }
      return {
        args: {
          action,
          url,
          title: typeof input.title === 'string' ? input.title : '',
          note: typeof input.note === 'string' ? input.note : '',
        },
      }
    },
    async local(args) {
      if (args.action === 'list') {
        const library = await readLibrary()
        return {
          value: {
            ok: true,
            action: 'list',
            total: library.favorites.length,
            items: library.favorites,
            file: library.file,
            reason: library.reason,
          },
        }
      }
      const written = await favoritesWrite(args.action, args)
      const library = await readLibrary()
      return {
        value: {
          ok: written.ok === true,
          action: args.action,
          url: args.url,
          replaced: written.replaced === true,
          removed: written.removed === true,
          reason: written.reason ?? '',
          total: library.favorites.length,
          items: library.favorites,
          file: library.file,
        },
      }
    },
    failWhen(value) {
      return value?.ok === false
    },
    /** 收藏增删改了账本：`tools.js` 在这个命令之后推一次三份数据给客户端（推不动不影响结论）。 */
    pushLibrary: true,
    render(value) {
      const items = Array.isArray(value?.items) ? value.items : []
      const total = Number(value?.total ?? items.length)
      if (value?.ok === false) {
        return { summary: `没成功：${value?.reason ?? '未知原因'}`, details: jsonSafe(value) }
      }
      if (value?.action === 'remove') {
        return {
          summary: value?.removed === true
            ? `已取消收藏 ${value?.url}（还剩 ${total} 条）`
            : `本来就没有收藏 ${value?.url}（现在 ${total} 条）`,
          details: jsonSafe({ action: 'remove', url: value?.url ?? '', total }),
        }
      }
      if (value?.action === 'add') {
        return {
          summary: `已收藏 ${value?.url}${value?.replaced ? '（原来就有，标题 / 备注已更新）' : ''}；共 ${total} 条`,
          details: jsonSafe({ action: 'add', url: value?.url ?? '', total, replaced: value?.replaced === true }),
        }
      }
      if (items.length === 0) {
        return {
          summary: value?.reason ? `收藏读不出来：${value.reason}` : '收藏还是空的（page_favorite {action:"add", url} 记一条）。',
          details: jsonSafe({ total: 0, items: [], file: value?.file ?? '', reason: value?.reason ?? '' }),
        }
      }
      const lines = items.map(function (item, index) {
        const when = stamp(item.at)
        const note = item.note ? `  ｜${item.note}` : ''
        return `${String(index + 1).padStart(2)}. ${(item.title || '(无标题)').slice(0, 40)}  ${item.url}${when ? `  ${when}` : ''}${note}`
      })
      return {
        summary: `收藏 ${total} 条`,
        text: lines.join('\n'),
        details: jsonSafe({ total, items, file: value?.file ?? '' }),
      }
    },
  },
  {
    tool: 'page_library',
    cmd: 'library',
    waitMs: 10_000,
    description: '一次取齐三份本地数据：`{sites, favorites, history}`。'
      + 'sites 按本插件账本的 sites 段输出（含 order 与 passwordConfigured），favorites / history 来自同一份 `<DSH_HOME>/webview/library.json`。'
      + '**纯宿主命令**（不下发客户端执行）；只看历史用 page_history，只看收藏用 page_favorite。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    build() {
      return { args: {} }
    },
    async local(_args, ctx) {
      const data = await libraryData(ctx)
      return {
        value: {
          sites: data.sites,
          sitesVersion: data.sitesVersion,
          favorites: data.favorites,
          history: data.history.slice(0, HISTORY_VIEW_MAX),
          historyTotal: data.history.length,
          favoritesTotal: data.favorites.length,
          sitesTotal: data.sites.length,
          file: data.file,
          sitesFile: data.sitesFile,
          reason: data.reason,
          credentialsAvailable: data.credentialsAvailable,
        },
      }
    },
    render(value) {
      const sites = Array.isArray(value?.sites) ? value.sites : []
      const favorites = Array.isArray(value?.favorites) ? value.favorites : []
      const history = Array.isArray(value?.history) ? value.history : []
      const reason = String(value?.reason ?? '')
      const lines = []
      if (sites.length > 0) {
        lines.push('站点（library.json 的 sites 段）：')
        for (const site of sites) {
          lines.push(`  ${String(site.name ?? '').padEnd(10)} ${site.url || '(没配登录页)'}  账号 ${site.username || '未存'}  ${site.passwordConfigured === true ? '有密码' : '无密码'}`)
        }
      } else {
        lines.push('站点（library.json 的 sites 段）：还没有（用 page_site_edit {action:"add", name, url} 加一个）')
      }
      lines.push('', `收藏 ${Number(value?.favoritesTotal ?? favorites.length)} 条：`)
      if (favorites.length === 0) lines.push('  （空）')
      for (const item of favorites) lines.push(`  ${(item.title || '(无标题)').slice(0, 40)}  ${item.url}${item.note ? `  ｜${item.note}` : ''}`)
      lines.push('', `历史 ${Number(value?.historyTotal ?? history.length)} 条（这里显示前 ${history.length} 条）：`)
      if (history.length === 0) lines.push('  （空）')
      for (const item of history) lines.push(`  ${stamp(item.at)}  ${(item.title || '(无标题)').slice(0, 34)}  ${item.url}${item.visits > 1 ? `  ×${item.visits}` : ''}`)
      return {
        summary: `站点 ${sites.length} 个 / 收藏 ${Number(value?.favoritesTotal ?? favorites.length)} 条 / 历史 ${Number(value?.historyTotal ?? history.length)} 条`
          + `${reason ? `；注意：${reason}` : ''}`,
        text: lines.join('\n'),
        details: jsonSafe({
          sites,
          favorites,
          history: history.slice(0, 20),
          historyTotal: value?.historyTotal ?? history.length,
          favoritesTotal: value?.favoritesTotal ?? favorites.length,
          file: value?.file ?? '',
          sitesVersion: value?.sitesVersion ?? 0,
          reason,
        }),
      }
    },
  },
])
