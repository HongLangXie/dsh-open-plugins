/**
 * The four browser-session tools: two that only produce text, two that drive the
 * local browser-control bridge.
 *
 *   youdao_session_script - build a self-contained script (no network here)
 *   youdao_session_ready  - the tiny "is this tab logged in?" probe
 *   youdao_bridge_status  - is the bridge up, is the extension attached?
 *   youdao_bridge_run     - build the same script and run it through the bridge
 *
 * The split matters: if the extension is not installed, `session_script` still
 * works as the manual fallback (the model runs the text with `browser_evaluate`).
 * Neither session tool ever sees a cookie - the page's own `fetch` carries it.
 */
import { bridgeCommand, bridgeStatus, extensionOfflineMessage } from './bridge.js'
import { assertWriteAllowed, fail, textOf } from './runtime.js'
import {
  DEFAULT_SESSION_LIST_LIMIT, DEFAULT_SESSION_MAX_CHARS, MAX_SESSION_LIST_LIMIT,
  MAX_SESSION_MAX_CHARS, SESSION_ACTIONS, SESSION_PAGE_URL, buildReadyScript, buildSessionScript,
} from './session.js'
import { BRIDGE_MAX_TIMEOUT_MS, BRIDGE_DEFAULT_TIMEOUT_MS, clampBridgeTimeoutMs } from './settings.js'

/** These tools only write text, so they are instant. */
const SESSION_TOOL_TIMEOUT_MS = 5_000

/** Navigation gets its own short budget; `eval` gets whatever the caller asked. */
const NAV_TIMEOUT_MS = 30_000

/** The bridge's command cap plus both budgets, so the host never cuts us short. */
const BRIDGE_TOOL_TIMEOUT_MS = BRIDGE_MAX_TIMEOUT_MS + NAV_TIMEOUT_MS

const ACTION_PROPERTY = {
  type: 'string',
  enum: [...SESSION_ACTIONS],
  description: '要做什么：status（探活，回 rootId/loggedIn/cstkPresent）｜list（列目录）｜'
    + 'read（读正文）｜create（新建 Markdown）｜append_read（只读：拿 fileId/parentId/name/oldBody）｜'
    + 'append_write（用完整新正文整篇写回）',
}

/**
 * Action arguments, shared verbatim by both session tools so the two paths
 * cannot drift apart.
 */
const SESSION_ARG_PROPERTIES = {
  path: { type: 'string', description: '笔记/目录的完整路径，例如 "/工作" 或 "/工作/周报.md"（list/read/append_read 用）' },
  dirId: { type: 'string', description: '目录 id；给了它就不再按 path 解析（list 用）' },
  recursive: { type: 'boolean', description: '是否递归展开子目录（list 用，默认 false；有上限，扫不完会标 truncated）' },
  limit: { type: 'number', description: `最多返回多少条（list 用，默认 ${DEFAULT_SESSION_LIST_LIMIT}，上限 ${MAX_SESSION_LIST_LIMIT}）` },
  id: { type: 'string', description: '笔记 id（read / append_read 用；不给 path 时用它）' },
  maxChars: { type: 'number', description: `正文最多带回多少字符（read / append_read；默认 ${DEFAULT_SESSION_MAX_CHARS}，上限 ${MAX_SESSION_MAX_CHARS}）` },
  folder: { type: 'string', description: '放进哪个目录（create 用，默认 "/"）' },
  title: { type: 'string', description: '标题（create 必填；不含 / 或 \\，.md 后缀会自动补）' },
  content: { type: 'string', description: 'Markdown 正文（create 用）' },
  fileId: { type: 'string', description: '笔记 id（append_write 必填，从 append_read 拿）' },
  parentId: { type: 'string', description: '父目录 id（append_write 必填，从 append_read 拿）' },
  name: { type: 'string', description: '笔记名（append_write 必填，从 append_read 拿）' },
  body: { type: 'string', description: '完整新正文（append_write 必填；空正文等于清空整篇，会被拒绝）' },
}

const SESSION_OUTPUT_PROPERTIES = {
  action: { type: 'string' },
  url: { type: 'string' },
  script: { type: 'string' },
  expect: { type: 'string' },
  note: { type: 'string' },
}

/** Render one built script: instruction first, then the text to run verbatim. */
function renderBuilt(action, value) {
  return [{
    type: 'text',
    text: [
      `动作 ${value?.action ?? action}：在 ${value?.url ?? SESSION_PAGE_URL} 的标签页里运行下面这段脚本` +
        '（用 browser_evaluate，script 原样、不要改）。',
      `成功判据：${value?.expect ?? ''}`,
      `下一步：${value?.note ?? ''}`,
      '',
      '```js',
      value?.script ?? '',
      '```',
    ].join('\n'),
  }]
}

// --------------------------------------------------------------- script tools

export function registerSessionScript(ctx) {
  return ctx.tools.register({
    name: 'youdao_session_script',
    description: '浏览器会话模式：给一个动作，返回 { url, script, expect, note }。script 是可直接交给 '
      + 'browser_evaluate 的自包含异步脚本，在**用户已手动登录的 note.youdao.com 页面**里执行同源 fetch，'
      + 'cookie 由浏览器自动带——插件不接触、不存储、不回显任何 cookie。'
      + '本工具只生成文本、不发网络请求。动作：' + SESSION_ACTIONS.join(' / ') + '。',
    parameters: {
      type: 'object',
      properties: { action: ACTION_PROPERTY, ...SESSION_ARG_PROPERTIES },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: SESSION_OUTPUT_PROPERTIES }, render: (args, value) => renderBuilt(args?.action, value) },
    timeoutMs: SESSION_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        return buildSessionScript(args?.action, args ?? {})
      } catch (error) {
        throw fail(error, '生成会话脚本')
      }
    },
  })
}

export function registerSessionReady(ctx) {
  return ctx.tools.register({
    name: 'youdao_session_ready',
    description: '浏览器会话模式的第一步：返回一段很小的探测脚本（读 document.cookie 里有没有 YNOTE_CSTK '
      + '并调 getByPath /），用来判断"这个页面登录了没有"。不含任何秘密，只报 cstkPresent 布尔。'
      + '用 browser_evaluate 跑一次即可；本工具不发网络请求。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: SESSION_OUTPUT_PROPERTIES }, render: (args, value) => renderBuilt('ready', value) },
    timeoutMs: SESSION_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute() {
      return buildReadyScript()
    },
  })
}

// --------------------------------------------------------------- bridge tools

export function registerBridgeStatus(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_bridge_status',
    description: '查本机浏览器控制桥（默认 http://127.0.0.1:9777）通不通：返回 ok / reachable / port / '
      + 'extensionConnected / protocolCompatible / bridgeEnabled。桥没起来也如实返回（不抛错），'
      + '排障第一步看它。只读。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          reachable: { type: 'boolean' },
          port: { type: 'number' },
          listening: { type: 'boolean' },
          extensionConnected: { type: 'boolean' },
          protocolCompatible: { type: 'boolean' },
          bridgeDisabled: { type: 'boolean' },
          bridgeEnabled: { type: 'boolean' },
          error: { type: 'string' },
        },
      },
      render(args, value) {
        const head = value?.reachable
          ? `桥 ${value?.port}：${value?.ok ? '可用' : '起来了但自检没过'}`
          : `桥 ${value?.port}：连不上`
        const rows = [
          head,
          `扩展：${value?.extensionConnected ? '已连上' : '没连上'} ｜ 协议兼容：${value?.protocolCompatible ? '是' : '否/未知'}`,
          `插件里的开关 bridgeEnabled：${value?.bridgeEnabled === false ? '关' : '开'}`,
        ]
        if (value?.error) rows.push(`详情：${value.error}`)
        return [{ type: 'text', text: rows.join('\n') }]
      },
    },
    timeoutMs: SESSION_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute() {
      try {
        const settings = await rt.settings()
        const info = await bridgeStatus({
          port: settings.bridgePort,
          fetchImpl: rt.fetchImpl,
          timeoutMs: SESSION_TOOL_TIMEOUT_MS,
        })
        return { ...info, bridgeEnabled: settings.bridgeEnabled !== false }
      } catch (error) {
        throw fail(error, '查浏览器控制桥')
      }
    },
  })
}

/** Actions that change data on the server: same two gates as the cookie path. */
const WRITE_ACTIONS = new Set(['create', 'append_write'])

/** `eval` is a CDP-style program: wrap our function body into one expression. */
function bridgeExpression(script) {
  return `(async () => {\n${script}\n})()`
}

/** A bridge value must be a plain object, and must never be `undefined`. */
function bridgeValue(value) {
  if (value === undefined) {
    return { ok: false, error: '桥执行完了但没有返回 value（页面脚本没给出结果）', value: null }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  return { ok: false, error: '桥返回的 value 不是 JSON 对象', value: typeof value === 'object' ? null : value }
}

export function registerBridgeRun(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_bridge_run',
    description: '浏览器会话模式（自动执行）：用 youdao_session_script 同一个脚本生成器产出脚本，然后经本机'
      + '浏览器控制桥（默认 http://127.0.0.1:9777）在**已登录的 note.youdao.com 标签页**里执行同源 fetch，'
      + '直接返回脚本的 JSON 结果。插件不接触任何 cookie。'
      + '动作与 youdao_session_script 相同（另可用 ready 做登录探测）；除 status 外会先 nav 到 note.youdao.com。'
      + '注意：create / append_write 会真的改动线上笔记、没有撤销，而且与 cookie 模式走同一道门'
      + '（readOnly=false 且 confirm=true）；读动作不需要确认。',
    parameters: {
      type: 'object',
      properties: {
        action: ACTION_PROPERTY,
        ...SESSION_ARG_PROPERTIES,
        skipNav: { type: 'boolean', description: 'true 时跳过开头的 nav（假定当前标签页已经停在 note.youdao.com）' },
        timeoutMs: { type: 'number', description: `透传给桥的单条命令超时（毫秒），默认 ${BRIDGE_DEFAULT_TIMEOUT_MS}，上限 ${BRIDGE_MAX_TIMEOUT_MS}` },
        confirm: { type: 'boolean', description: 'create / append_write 必须为 true（与 cookie 模式同一道门；且 readOnly 要是 false）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      // The value is whatever the action's script returned, so the schema stays
      // open; every action does include `ok` and `error`.
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, error: { type: 'string' } },
      },
      render(args, value) {
        const action = textOf(args?.action) || '?'
        if (!value || value.ok === false) {
          return [{
            type: 'text',
            text: `动作 ${action} 没成功：${value?.error || '（没给原因）'}\n${JSON.stringify(value ?? null)}`,
          }]
        }
        return [{ type: 'text', text: `动作 ${action} 的结果：\n${JSON.stringify(value, null, 2)}` }]
      },
    },
    timeoutMs: BRIDGE_TOOL_TIMEOUT_MS,
    // A write action must not run twice in parallel by accident; reads may.
    isConcurrencySafe: (args) => args?.action !== 'create' && args?.action !== 'append_write',
    async execute(args) {
      try {
        const settings = await rt.settings()
        if (settings.bridgeEnabled === false) {
          throw new Error('youdao: 浏览器会话模式已关闭（bridgeEnabled=false）。要打开请用 youdao_configure 传 bridgeEnabled: true')
        }
        const action = textOf(args?.action).trim() || 'status'
        // Gate *before* building or sending anything: a refused write must not
        // even navigate the tab, let alone push (same rule as tools-notes.js).
        if (WRITE_ACTIONS.has(action)) {
          assertWriteAllowed(settings, args ?? {}, action === 'create' ? '新建笔记（浏览器会话模式）' : '追加内容（浏览器会话模式）')
        }
        const built = action === 'ready' ? buildReadyScript() : buildSessionScript(action, args ?? {})
        const fetchImpl = rt.fetchImpl
        const timeoutMs = clampBridgeTimeoutMs(args?.timeoutMs)

        // Ask first: sending `eval` to a dead extension only produces a worse error.
        const info = await bridgeStatus({ port: settings.bridgePort, fetchImpl, timeoutMs: SESSION_TOOL_TIMEOUT_MS })
        if (!info.reachable) {
          throw new Error(info.error || `youdao: 连不上浏览器控制桥（端口 ${settings.bridgePort}）`)
        }
        if (!info.extensionConnected) throw new Error(extensionOfflineMessage())

        if (action !== 'status' && args?.skipNav !== true) {
          await bridgeCommand({
            port: settings.bridgePort,
            token: settings.bridgeToken,
            command: 'nav',
            params: { url: SESSION_PAGE_URL },
            timeoutMs: Math.min(timeoutMs, NAV_TIMEOUT_MS),
            fetchImpl,
          })
        }
        const result = await bridgeCommand({
          port: settings.bridgePort,
          token: settings.bridgeToken,
          command: 'eval',
          params: { expression: bridgeExpression(built.script) },
          timeoutMs,
          fetchImpl,
        })
        return bridgeValue(result.value)
      } catch (error) {
        throw fail(error, '浏览器会话模式')
      }
    },
  })
}
