/**
 * `page_*` 工具的**命令表**：每个命令只在这里声明一次。
 *
 * 一张表回答四个问题，改命令只改这一处：
 *   1. 工具叫什么、给模型怎么描述（`tool` / `description`）；
 *   2. 参数长什么样、**入队之前**怎么校验（`parameters` / `build`）；
 *   3. 客户端回来的 `value` 怎么念成人话（`render`）；
 *   4. 等多久（`waitMs`：`page_open` 要等整页加载，给 45 秒；其余 30 秒）。
 *
 * `cmd` 与 `args` 必须与 `client.js` 的 `PAGE` / `runCommand` **逐字一致**；
 * 这里不做任何别名——两侧对不上的表现是"命令被领走了但没有值"。
 */
import { cookieVaultStatus } from './cookie-vault.js'
import { credentialPromptStatus } from './credential-prompt.js'
import { jsonSafe } from './runner.js'
import { sitesView } from './sites-store.js'

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 读一个可选的整型参数：缺省给 fallback，越界/非整数返回 { error }。 */
function integer(input, name, fallback, min, max) {
  const raw = input[name]
  if (raw === undefined || raw === null) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value)) return { error: `${name} 必须是整数（拿到 ${JSON.stringify(raw)}）。` }
  if (value < min || value > max) return { error: `${name} 必须在 ${min}..${max} 之间（拿到 ${value}）。` }
  return value
}

/**
 * `ref` 与 `selector` **二选一**：都给或都不给都要当场说清楚，不许静默挑一个。
 * （静默挑一个是最坏的：模型以为点了 A，实际点了 B。）
 */
function target(input) {
  const ref = text(input.ref)
  const selector = text(input.selector)
  if (ref && selector) return { error: 'ref 与 selector 只能给一个（两个都给了，不知道该操作哪个元素）。' }
  if (!ref && !selector) return { error: '必须给 ref（来自 page_snapshot）或 selector（CSS 选择器）之一。' }
  if (!ref) return { args: { selector } }
  if (!/^e\d+$/.test(ref)) return { error: `ref 形如 e1 / e12（拿到 ${ref}）；请先用 page_snapshot 取 ref。` }
  return { args: { ref } }
}

function clip(value, max = 60) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
}

/**
 * 地址规范化：没写协议按 https:// 补全，只接受 http/https。`page_open` 与 `page_show` 共用一份
 * （两处各写一遍，迟早出现"一个接受 ftp、另一个不接受"这种事）。
 */
function address(raw) {
  const typed = text(raw)
  if (!typed) return { error: '缺少 url 参数。' }
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return { error: `url 不是合法地址：${typed}` }
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { error: `只接受 http/https 地址（拿到的是 ${parsed.protocol}）。` }
  }
  return { url: parsed.href }
}

/** 快照念成人能扫的表：ref / 标签 / 名字 / 链接，禁用单独标出来。 */
function snapshotText(items) {
  return items.map(function (item) {
    const head = String(item.ref ?? '').padEnd(4) + String(item.tag ?? '').padEnd(9)
    const role = item.role ? `[role=${item.role}] ` : ''
    const href = item.href ? '  ' + clip(item.href, 80) : ''
    return head + role + clip(item.name, 60) + (item.disabled ? '  [禁用]' : '') + href
  }).join('\n')
}

/**
 * 页 id：客户端给什么就原样传什么（字符串或数字都收），只挡"空"。
 * 不在这里转成字符串——客户端可能用 `===` 比 id，类型被换掉就永远匹配不上。
 */
function tabId(input) {
  const raw = input.id
  if (raw === undefined || raw === null) return { error: '缺少 id 参数（页的 id，用 page_tabs {action:"list"} 看）。' }
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  const typed = text(raw)
  if (!typed) return { error: 'id 不能是空串（页的 id，用 page_tabs {action:"list"} 看）。' }
  return typed
}

/** 页列表念成人能扫的表：当前页用 ▶ 标出来，id / 标题 / 地址各一列。 */
function renderTabs(value) {
  const tabs = Array.isArray(value?.tabs) ? value.tabs : []
  const activeId = value?.activeId ?? value?.active ?? null
  if (tabs.length === 0) {
    return {
      summary: '当前没有打开的页（用 page_tabs {action:"new"} 新建一页，或 page_open 打开一个地址）',
      details: jsonSafe({ tabs: [], activeId }),
    }
  }
  const lines = tabs.map(function (tab, index) {
    const id = String(tab?.id ?? index + 1)
    const active = tab?.active === true || (activeId !== null && String(activeId) === id)
    const title = clip(tab?.title, 50) || '(无标题)'
    const url = clip(tab?.url, 80)
    return `${active ? '▶' : ' '} ${id.padEnd(6)} ${title}${url ? '  ' + url : ''}`
  })
  return {
    summary: `共 ${tabs.length} 页${activeId === null ? '' : `，当前是 ${activeId}`}`,
    text: lines.join('\n'),
    details: jsonSafe({ tabs, activeId }),
  }
}

/** 新建 / 关闭 / 切换页的结论：客户端说失败就照原文说，不粉饰。 */
function renderTabAction(value) {
  if (value?.ok === false) {
    return { summary: `没成功：${value?.reason ?? '客户端没给原因'}`, details: jsonSafe(value) }
  }
  // 客户端三种回话的字段不一样：new 带 id，close 带 count，switch 只带 activeId。
  // 按"能确定的那一个"说，别把 activeId 当成被关掉的那一页。
  const id = value?.id ?? ''
  const activeId = value?.activeId ?? ''
  const count = Number.isFinite(value?.count) ? value.count : null
  const title = String(value?.title ?? '')
  const url = String(value?.url ?? '')
  let head
  if (id !== '') head = `已处理页 ${id}`
  else if (count !== null) head = `已关闭（剩 ${count} 页${activeId === '' ? '' : `，当前 ${activeId}`}）`
  else if (activeId !== '') head = `已切换到页 ${activeId}`
  else head = '已处理'
  return {
    summary: `${head}${title ? `｜${title}` : ''}${url ? `｜${url}` : ''}`,
    details: jsonSafe(value),
  }
}

export const COMMANDS = Object.freeze([
  {
    tool: 'page_open',
    cmd: 'open',
    waitMs: 45_000,
    description: '在桌面端内嵌浏览器里打开一个网页（http/https），等页面加载完成后返回最终 URL 与标题。'
      + '这是所有 page_* 工具的入口：打开之后用 page_text / page_snapshot 看页面，用 page_click / page_type / page_press 操作它。'
      + '页面显示在**对话上方的「网站」页签**里（不占界面、不盖浮层）。'
      + '内嵌浏览器是**真的浏览器**（同一个租约 webview），页面里的人机验证、扫码登录也能由使用者直接接手。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要打开的地址；没写协议时按 https:// 补全' },
        newTab: { type: 'boolean', description: '是否新开一页（默认 false：在当前页打开，会替换当前页的内容）' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    build(input) {
      const hit = address(input.url)
      if (hit.error) return hit
      return { args: { url: hit.url, newTab: input.newTab === true } }
    },
    failWhen(value) {
      return value?.ok === false
    },
    render(value) {
      if (value?.ok === false) {
        return { summary: `打开失败：${value?.reason ?? '客户端没给原因'}`, details: jsonSafe(value) }
      }
      const url = String(value?.url ?? '')
      const title = String(value?.title ?? '')
      return {
        summary: `已打开 ${url}`,
        text: title ? `标题：${title}` : '（页面没有标题）',
        details: jsonSafe({ url, title, ok: true }),
      }
    },
  },
  {
    tool: 'page_text',
    cmd: 'text',
    waitMs: 30_000,
    description: '读当前页面正文（document.body.innerText）。默认从 offset=0 读 20000 字符；'
      + '返回里带 total 与 truncated，长页面按 offset 往后翻。'
      + '要看"有哪些可以点的东西"请改用 page_snapshot。',
    parameters: {
      type: 'object',
      properties: {
        offset: { type: 'number', description: '从第几个字符开始（默认 0）' },
        limit: { type: 'number', description: '最多读多少字符（默认 20000，上限 200000）' },
      },
      additionalProperties: false,
    },
    build(input) {
      const offset = integer(input, 'offset', 0, 0, 10_000_000)
      if (typeof offset !== 'number') return offset
      const limit = integer(input, 'limit', 20_000, 1, 200_000)
      if (typeof limit !== 'number') return limit
      return { args: { offset, limit } }
    },
    render(value) {
      const total = Number(value?.total ?? 0)
      const offset = Number(value?.offset ?? 0)
      const body = String(value?.text ?? '')
      const truncated = value?.truncated === true
      const tail = truncated
        ? `；后面还有，继续读用 offset=${offset + body.length}`
        : '；已到末尾'
      // 空正文不是错误：如实说"等过多久仍是空"（页面脚本等过渲染，别假装有内容，也别报成失败）
      const waitedMs = Number(value?.waitedMs ?? 0)
      const waited = total === 0
        ? `（等了 ${waitedMs} 毫秒仍是空：页面可能还没渲染出内容，稍后可以再读一次）`
        : (waitedMs > 0 ? `（等渲染 ${waitedMs} 毫秒后才读到）` : '')
      return {
        summary: `正文共 ${total} 字符；本次返回 offset=${offset} 起的 ${body.length} 字符${tail}${waited}`,
        text: body,
        details: jsonSafe({ offset, total, truncated, waitedMs }),
      }
    },
  },
  {
    tool: 'page_snapshot',
    cmd: 'snapshot',
    waitMs: 30_000,
    description: '扫描页面上的可交互元素（a / button / input / textarea / select / [role=button] / [onclick]），'
      + '给每个元素写上 data-dsh-ref="e1"… 并编号，返回 ref / 标签 / 名字 / 链接 / 是否禁用。'
      + '拿到的 ref 可以直接给 page_click / page_type。**每次 snapshot 都会重新编号**，旧 ref 就失效了。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    build() {
      return { args: {} }
    },
    render(value) {
      const items = Array.isArray(value?.items) ? value.items : []
      if (items.length === 0) {
        const waitedMs = Number(value?.waitedMs ?? 0)
        return { summary: `页面上没有扫描到可交互元素（等了 ${waitedMs} 毫秒仍是空：可能是空白页、纯图片页，或者还没渲染完）。`, details: jsonSafe({ count: 0, items: [], waitedMs }) }
      }
      return {
        summary: `扫描到 ${items.length} 个可交互元素（ref 已写入页面，下一次 snapshot 会重排）`,
        text: snapshotText(items),
        details: jsonSafe({ count: Number(value?.count ?? items.length), items: items.slice(0, 120) }),
      }
    },
  },
  {
    tool: 'page_click',
    cmd: 'click',
    waitMs: 30_000,
    description: '点击页面上的一个元素：优先用 page_snapshot 给的 ref，也可以用 CSS selector。'
      + 'ref 与 selector **二选一**。元素会先滚进视野再 click()，触发的是真实的 click 事件。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'page_snapshot 返回的 ref，例如 e3' },
        selector: { type: 'string', description: 'CSS 选择器（与 ref 二选一）' },
      },
      additionalProperties: false,
    },
    build: target,
    failWhen(value) {
      return value?.ok !== true
    },
    render(value) {
      if (value?.ok !== true) {
        return { summary: `没点到：${value?.reason ?? '客户端没给原因'}`, details: jsonSafe(value) }
      }
      return {
        summary: `已点击 ${value?.ref || value?.matched || '(元素)'}`,
        details: jsonSafe({ ok: true, ref: value?.ref ?? '', matched: value?.matched ?? '' }),
      }
    },
  },
  {
    tool: 'page_type',
    cmd: 'type',
    waitMs: 30_000,
    description: '往输入框里填内容：先聚焦，再写 value，并派发 input / change 事件（React 页面才认）。'
      + 'ref 与 selector 二选一。submit=true 时填完按回车（并尝试提交所在表单）。'
      + 'text 给空串表示清空。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'page_snapshot 返回的 ref，例如 e5' },
        selector: { type: 'string', description: 'CSS 选择器（与 ref 二选一）' },
        text: { type: 'string', description: '要填的内容；空串表示清空' },
        submit: { type: 'boolean', description: '填完是否回车提交（默认 false）' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    build(input) {
      const hit = target(input)
      if (hit.error) return hit
      if (typeof input.text !== 'string') return { error: 'text 必须是字符串（要填的内容；清空就给空串）。' }
      return { args: { ...hit.args, text: input.text, submit: input.submit === true } }
    },
    failWhen(value) {
      return value?.ok !== true
    },
    render(value) {
      if (value?.ok !== true) {
        return { summary: `没填进去：${value?.reason ?? '客户端没给原因'}`, details: jsonSafe(value) }
      }
      return {
        summary: `已填写 ${value?.ref || value?.matched || '(元素)'}`,
        details: jsonSafe({ ok: true, ref: value?.ref ?? '', matched: value?.matched ?? '' }),
      }
    },
  },
  {
    tool: 'page_press',
    cmd: 'press',
    waitMs: 30_000,
    description: '在页面当前焦点元素上按一个键：派发 keydown / keypress / keyup。'
      + '支持 Enter、Tab、Escape、ArrowUp/Down/Left/Right、Backspace、Delete、Space，以及单字符键。',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string', description: '键名，例如 Enter / Tab / Escape / ArrowDown' } },
      required: ['key'],
      additionalProperties: false,
    },
    build(input) {
      const key = text(input.key)
      if (!key) return { error: '缺少 key 参数（例如 Enter）。' }
      return { args: { key } }
    },
    failWhen(value) {
      return value?.ok !== true
    },
    render(value) {
      if (value?.ok !== true) return { summary: `按键没生效：${value?.reason ?? '客户端没给原因'}`, details: jsonSafe(value) }
      return { summary: `已按下 ${value?.key ?? '(未知键)'}`, details: jsonSafe({ ok: true, key: value?.key ?? '' }) }
    },
  },
  {
    tool: 'page_eval',
    cmd: 'eval',
    waitMs: 30_000,
    description: '在页面里执行一段 JavaScript（executeJavaScript），返回可 JSON 化的结果。'
      + '适合 page_text / page_snapshot 表达不了的读取（例如 document.querySelectorAll 计数）。'
      + '表达式要自带 return 值；写语句请用 IIFE：(function(){ ... return 1 })()。',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string', description: '要在页面里执行的代码' } },
      required: ['code'],
      additionalProperties: false,
    },
    build(input) {
      const code = typeof input.code === 'string' ? input.code : ''
      if (!code.trim()) return { error: '缺少 code 参数。' }
      return { args: { code } }
    },
    render(value) {
      const result = value?.value
      const shown = typeof result === 'string' ? result : JSON.stringify(result, null, 2)
      return {
        summary: `页面里执行完了（返回值 ${result === null || result === undefined ? '为空' : typeof result}）`,
        text: shown === undefined ? '' : String(shown).slice(0, 4000),
        details: jsonSafe({ value: result }),
      }
    },
  },
  {
    tool: 'page_state',
    cmd: 'state',
    waitMs: 30_000,
    description: '读内嵌浏览器当前状态：url / title / loading，以及在「网站」页签里占的位置（tabActive / visible）。'
      + '点了链接、提交了表单之后想确认"到底跳到哪了"，先看它——比 page_text 便宜得多。',
    parameters: {
      type: 'object',
      properties: { debug: { type: 'boolean', description: '顺带返回几何事实（外层容器与 webview 的内联尺寸、页面视口），默认 false' } },
      additionalProperties: false,
    },
    build(input) {
      return { args: { debug: input.debug === true } }
    },
    render(value) {
      const url = String(value?.url ?? '')
      const title = String(value?.title ?? '')
      const loading = value?.loading === true
      const panel = value?.panel ?? null
      const size = panel && Number.isFinite(panel.width)
        ? `${panel.visible ? '已显示' : '未显示'} ${panel.width}×${panel.height}（left=${panel.left} top=${panel.top}；页签${panel.tabActive ? '已激活' : '未激活'}）`
          + (panel.webview ? `；webview ${panel.webview.width}×${panel.webview.height}` : '')
        : '未挂载'
      return {
        summary: `当前 ${url || '(空白页)'}｜${loading ? '加载中' : '已就绪'}${title ? `｜标题「${title}」` : ''}`,
        text: `外壳：${size}`,
        // 排障：0.14.1「登录后询问保存账号密码」与 0.15.0「cookie 仓库」现在是什么状态
        // （**只有条数 / 域名数量 / 时间 / 原因，绝无 cookie 值**）
        details: jsonSafe({ url, title, loading, panel, partition: value?.partition ?? '', drawer: value?.drawer ?? null, drawerView: value?.drawerView ?? null, note: value?.note ?? null, debug: value?.debug ?? null, credential: credentialPromptStatus(), cookieVault: cookieVaultStatus() }),
      }
    },
  },
  {
    tool: 'page_drawer', cmd: 'drawer', waitMs: 15_000,
    description: '展开/收起「网站」页签左侧抽屉（站点 / 收藏夹 / 历史记录）。open=true 展开、false 收起。',
    parameters: { type: 'object', properties: { open: { type: 'boolean', description: 'true 展开，false 收起' } }, required: ['open'], additionalProperties: false },
    build(input) { return { args: { open: input.open === true } } },
    failWhen(value) { return typeof value?.open !== 'boolean' },
    render(value) {
      if (typeof value?.open !== 'boolean') return { summary: `抽屉状态没拿到：${value?.reason ?? '客户端没给原因'}`, details: jsonSafe(value) }
      return { summary: value.open ? '抽屉已展开（站点 / 收藏夹 / 历史记录）' : '抽屉已收起', details: jsonSafe(value) }
    },
  },
  {
    tool: 'page_show',
    cmd: 'show',
    waitMs: 45_000,
    description: '把网页摆到人眼前：切到对话上方的「网站」页签（切不到就如实说未激活）并显示网页，'
      + '用于要人接手验证码 / 扫码这类事。可选 url：给了就先导航再显示。'
      + '页签里就是网页本身 + 一条极简工具条（地址框 / 刷新 / ✕），不盖遮罩；人在里面点完，模型继续用 '
      + 'page_text / page_click 操作同一个页面。收回用 page_hide。',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: '可选：显示前先打开这个地址（没写协议时按 https:// 补全）' } },
      additionalProperties: false,
    },
    build(input) {
      if (input.url === undefined || input.url === null || String(input.url).trim() === '') return { args: {} }
      const hit = address(input.url)
      if (hit.error) return hit
      return { args: { url: hit.url } }
    },
    failWhen(value) {
      return value?.ok !== true
    },
    render(value) {
      if (value?.ok !== true) {
        return { summary: `没显示出来：${value?.reason ?? '客户端没给原因'}`, details: jsonSafe(value) }
      }
      const url = String(value?.url ?? '')
      const tabActive = value?.tabActive === true
      const tabs = Array.isArray(value?.tabs) ? value.tabs : []
      return {
        summary: tabActive
          ? `已显示在「网站」页签里${url ? `；当前 ${url}` : ''}`
          : `网页还在，但「网站」页签没被激活：请在对话上方点一下「网站」（${url || '还没打开页面'}）`,
        text: (value?.title ? `标题：${value.title}` : '（还没打开页面，可用 page_open 打开）') + (tabs.length ? `\n页签：${tabs.join(' / ')}` : ''),
        details: jsonSafe({ ok: true, visible: value?.visible === true, tabActive, tabs, url, title: String(value?.title ?? '') }),
      }
    },
  },
  {
    tool: 'page_hide',
    cmd: 'hide',
    waitMs: 30_000,
    description: '把网页从「网站」页签里收起（页签内容区不再压着网页，露出"点这里显示"）。'
      + '隐藏只是看不见：页面还在、租约还在，page_text / page_click 等工具照常工作，下次 page_show 直接显示。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    build() {
      return { args: {} }
    },
    failWhen(value) {
      return value?.ok !== true
    },
    render(value) {
      if (value?.ok !== true) {
        return { summary: `没收回：${value?.reason ?? '客户端没给原因'}`, details: jsonSafe(value) }
      }
      return { summary: '已收起（页面仍在，只是不压着页签）', details: jsonSafe({ ok: true, visible: false, tabActive: value?.tabActive === true }) }
    },
  },

  // ---- 多页：四条底层命令（`tool: null` = 不单独注册工具，由 page_tabs 按 action 分发）----
  // 放在表里而不是散在 tools.js：命令名 / 超时 / 参数校验仍然只有这一处。
  {
    tool: null,
    cmd: 'tabs',
    waitMs: 20_000,
    build() {
      return { args: {} }
    },
    render: renderTabs,
  },
  {
    tool: null,
    cmd: 'tab_new',
    waitMs: 45_000,
    build(input) {
      // url 可选：不给就是"开一个空白页"
      if (input.url === undefined || input.url === null || String(input.url).trim() === '') return { args: {} }
      const hit = address(input.url)
      if (hit.error) return hit
      return { args: { url: hit.url } }
    },
    render: renderTabAction,
  },
  {
    tool: null,
    cmd: 'tab_close',
    waitMs: 20_000,
    build(input) {
      const id = tabId(input)
      if (typeof id === 'object') return id
      return { args: { id } }
    },
    render: renderTabAction,
  },
  {
    tool: null,
    cmd: 'tab_switch',
    waitMs: 20_000,
    build(input) {
      const id = tabId(input)
      if (typeof id === 'object') return id
      return { args: { id } }
    },
    render: renderTabAction,
  },
  {
    tool: 'page_tabs',
    // 复合工具：自己不带 cmd，`dispatch` 按 action 从上面四条里挑一条（命令名与超时都取自那条）
    cmd: null,
    waitMs: 20_000,
    description: '管理内嵌浏览器的多个页：action=list 列出所有页（id / 标题 / 是否当前），'
      + 'new 新建一页（可选 url），close 关掉一页（要 id），switch 切到某一页（要 id）。'
      + 'id 用 list 拿。**页是同一个租约 webview 里的多个标签**：切页不丢页面，'
      + 'page_text / page_click 等工具作用在**当前页**上。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'close', 'switch'], description: '要做什么' },
        id: { type: ['string', 'number'], description: '页的 id（close / switch 必填，用 action:"list" 拿）' },
        url: { type: 'string', description: 'new 时可选：新页要打开的地址（没写协议时按 https:// 补全）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    build(input) {
      const action = text(input.action).toLowerCase()
      if (!['list', 'new', 'close', 'switch'].includes(action)) {
        return { error: `action 必须是 list / new / close / switch（拿到 ${JSON.stringify(input.action)}）。` }
      }
      if (action === 'list') return { args: { action } }
      if (action === 'new') {
        if (input.url === undefined || input.url === null || String(input.url).trim() === '') return { args: { action } }
        const hit = address(input.url)
        if (hit.error) return hit
        return { args: { action, url: hit.url } }
      }
      const id = tabId(input)
      if (typeof id === 'object') return { error: `action=${action} 需要 id：${id.error}` }
      return { args: { action, id } }
    },
    dispatch(args) {
      if (args.action === 'list') return { cmd: 'tabs', args: {} }
      if (args.action === 'new') return { cmd: 'tab_new', args: args.url ? { url: args.url } : {} }
      if (args.action === 'close') return { cmd: 'tab_close', args: { id: args.id } }
      return { cmd: 'tab_switch', args: { id: args.id } }
    },
    // 念法跟着分发到的那条命令走（list 是表格，其余是"已处理页 N"），所以这里不写 render。
  },

  // ---- 站点列表：**纯宿主命令**，不经过客户端（浏览器没连上也能用）----
  {
    tool: 'page_sites',
    cmd: 'sites',
    waitMs: 10_000,
    description: '列出站点（`<DSH_HOME>/webview/library.json` 的 sites 段）：名字 / 登录页 / 账号 / 有没有存密码，按 order 排。'
      + '**纯宿主命令**：直接读本插件账本（首次会从 webvault 播种一次），不经过客户端，浏览器没连上也能用。'
      + '加 / 删 / 排序用 page_site_edit；拿到登录页之后用 page_open 打开它；要人接手验证码 / 扫码时用 page_show。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    build() {
      return { args: {} }
    },
    /** 不走 `runPageCommand`：宿主自己读文件，`ctx` 用来问凭据服务"有没有密码"。 */
    async local(_args, ctx) {
      return { value: await sitesView(ctx) }
    },
    render(value) {
      const sites = Array.isArray(value?.sites) ? value.sites : []
      const reason = String(value?.reason ?? '')
      if (sites.length === 0) {
        return {
          summary: reason ? `没有站点：${reason}` : '站点还是空的（page_site_edit {action:"add", name, url} 加一个）。',
          details: jsonSafe({ sites: [], file: value?.file ?? '', reason }),
        }
      }
      const lines = sites.map(function (site) {
        const name = String(site?.name ?? '').padEnd(10)
        const url = clip(site?.url, 60) || '(没配登录页)'
        const user = site?.username ? `账号 ${site.username}` : '账号未存'
        const password = site?.passwordConfigured === true
          ? '有密码'
          : site?.passwordUnavailable === true ? '凭据服务不可用' : '无密码'
        return `${name} ${url}  ${user}  ${password}`
      })
      return {
        summary: `站点 ${sites.length} 个（${sites.map((site) => site?.name ?? '').join(' / ')}）；用 page_open 打开某个站的登录页`,
        text: lines.join('\n'),
        details: jsonSafe({ sites, file: value?.file ?? '', reason }),
      }
    },
  },
])
