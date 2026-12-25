/**
 * Registration entry point plus the five account/maintenance tools:
 * auth_set / auth_status / auth_clear / configure / status.
 *
 * The other tools live in their own files and are registered from the same list
 * at the bottom, so one disposer still covers every tool:
 *
 *   - tools-notes.js  — cookie-mode list / read / create / append
 *   - tools-session.js — browser-session and bridge tools
 *   - local-tools.js  — five local read-only tools (`youdao_local_*`)
 *
 * The cookie never leaves this file as a value: `auth_set` reports which names
 * it stored (not their values), `auth_status` reports a boolean and the login
 * name, `status` reports a boolean, and every error passes through `fail()`.
 */
import { parseCookieInput } from './cookie.js'
import {
  CREDENTIAL_KEY, backupsDir, clearCookie, credentialsAvailable, pluginDir, redactedSettings,
  settingsFile, writeCookie, writeSettingsFile, clampBridgePort, clampMaxReadChars,
  clampRequestIntervalMs, clampTimeoutMs, normalizeBridgeToken, normalizeLocalDbRoot, readSettingsFile,
} from './settings.js'
import {
  DEFAULT_TOOL_TIMEOUT_MS, assertConfirmed, fail,
} from './runtime.js'
import { registerAppend, registerCreate, registerList, registerRead } from './tools-notes.js'
import {
  registerBridgeRun, registerBridgeStatus, registerSessionReady, registerSessionScript,
} from './tools-session.js'
import {
  registerLocalList, registerLocalNotebooks, registerLocalRead, registerLocalSearch, registerLocalStatus,
} from './local-tools.js'

/** Every tool this plugin registers, in registration order. */
export const TOOL_NAMES = Object.freeze([
  'youdao_auth_set',
  'youdao_auth_status',
  'youdao_auth_clear',
  'youdao_list',
  'youdao_read',
  'youdao_note_create',
  'youdao_note_append',
  'youdao_configure',
  'youdao_status',
  // Local read-only mode: the desktop client's own SQLite, no login, no cookie.
  'youdao_local_status',
  'youdao_local_notebooks',
  'youdao_local_list',
  'youdao_local_read',
  'youdao_local_search',
  // Browser-session mode: no cookie anywhere, the page's own fetch carries it.
  'youdao_session_script',
  'youdao_session_ready',
  'youdao_bridge_status',
  'youdao_bridge_run',
])

// ---------------------------------------------------------------- auth tools

function registerAuthSet(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_auth_set',
    description: '把有道云笔记的浏览器会话 cookie 存进凭据服务（键 youdao/cookie）。'
      + '接受整串 "k=v; k=v" 或 JSON，必须能解析出 YNOTE_CSTK（缺了就报错并说明去哪取）。'
      + '不进设置文件、不回显原文。**写凭据**：需要 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        cookie: {
          type: 'string',
          description: 'cookie 串或 JSON。取法：浏览器登录 note.youdao.com → F12 → Application → Cookies → note.youdao.com，'
            + '把 YNOTE_CSTK / YNOTE_LOGIN / YNOTE_SESS 拼成 "k=v; k=v"',
        },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝' },
      },
      required: ['cookie', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          configured: { type: 'boolean' },
          names: { type: 'array', items: { type: 'string' } },
          login: { type: 'string' },
          credentialKey: { type: 'string' },
        },
      },
      render(args, value) {
        const names = (value?.names ?? []).join(' / ')
        return [{
          type: 'text',
          text: `已保存 cookie（${names || '?'}）${value?.login ? `，登录名 ${value.login}` : ''}。`
            + '下一步用 youdao_auth_status 探活。',
        }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        assertConfirmed(args, '保存 cookie')
        const parsed = parseCookieInput(args?.cookie)
        await writeCookie(ctx, parsed.cookie)
        // Only the names travel back - the values are the account.
        return {
          ok: true,
          configured: true,
          names: parsed.names,
          login: parsed.login,
          credentialKey: CREDENTIAL_KEY,
        }
      } catch (error) {
        throw fail(error, '保存 cookie')
      }
    },
  })
}

function registerAuthStatus(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_auth_status',
    description: '检查 cookie 是否配好并探活（用 getByPath 读根目录）：返回 configured / ok / 根目录 id / '
      + 'cookie 里能看出的登录名 / 失败原因。绝不回 cookie 原文。',
    parameters: {
      type: 'object',
      properties: {
        timeoutMs: { type: 'number', description: `可选探活超时（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          configured: { type: 'boolean' },
          unavailable: { type: 'boolean' },
          ok: { type: 'boolean' },
          rootId: { type: 'string' },
          rootName: { type: 'string' },
          login: { type: 'string' },
          code: { type: 'string' },
          reason: { type: 'string' },
        },
      },
      render(args, value) {
        if (!value?.configured) return [{ type: 'text', text: `未配置：${value?.reason || '还没贴 cookie'}` }]
        if (!value?.ok) return [{ type: 'text', text: `探活失败：${value?.reason || '未知原因'}` }]
        return [{
          type: 'text',
          text: `探活成功：根目录 ${value?.rootName || '(无名)'}（id=${value?.rootId}）`
            + `${value?.login ? `，登录名 ${value.login}` : ''}`,
        }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      const info = await rt.cookie()
      const base = {
        configured: info.configured === true,
        unavailable: info.unavailable === true,
        ok: false,
        rootId: '',
        rootName: '',
        login: info.login ?? '',
        code: '',
        reason: '',
      }
      if (base.unavailable) {
        return { ...base, reason: '宿主的 credentials 服务不可用，cookie 无处存放' }
      }
      if (!base.configured) {
        return { ...base, reason: '还没贴 cookie（用 youdao_auth_set）' }
      }
      let secret = ''
      try {
        const conn = await rt.connect()
        secret = conn.secret
        const root = await conn.client.resolvePath('/', args?.timeoutMs)
        return { ...base, ok: true, rootId: root.id, rootName: root.name, login: conn.login || base.login }
      } catch (error) {
        const wrapped = fail(error, '探活', secret)
        return {
          ...base,
          code: typeof error?.code === 'string' ? error.code : 'error',
          reason: wrapped.message,
        }
      }
    },
  })
}

function registerAuthClear(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_auth_clear',
    description: '清除已保存的有道云 cookie（凭据服务里的 youdao/cookie）。**写凭据**：需要 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝' },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          configured: { type: 'boolean' },
          credentialKey: { type: 'string' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: value?.ok ? '已清除 cookie（下次用要先 youdao_auth_set）' : '未清除' }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        assertConfirmed(args, '清除 cookie')
        await clearCookie(ctx)
        return { ok: true, configured: false, credentialKey: CREDENTIAL_KEY }
      } catch (error) {
        throw fail(error, '清除 cookie')
      }
    },
  })
}

// ------------------------------------------------------------ configure/status

function registerConfigure(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_configure',
    description: '改非秘密设置：timeoutMs / requestIntervalMs（默认且最小 300ms）/ readOnly（**默认 true**，'
      + '写工具要它显式关掉）/ maxReadChars；浏览器会话模式的 bridgeEnabled / bridgePort / bridgeToken'
      + '（桥的令牌是插件自带的默认值，不是秘密）；本地只读模式的 localEnabled（默认 true）与 localDbRoot'
      + '（默认自动探测 %APPDATA%\\ynote-desktop，留空=自动）。返回当前设置（cookie 只报 configured 布尔）。'
      + '把 readOnly 关成 false 需要 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        timeoutMs: { type: 'number', description: '单次请求超时（毫秒），1000~120000' },
        requestIntervalMs: { type: 'number', description: '两次请求之间的最小间隔（毫秒），300~10000；小于 300 会被抬到 300' },
        readOnly: { type: 'boolean', description: '只读模式。默认 true；设为 false 才能用写工具（那一步要 confirm=true）' },
        maxReadChars: { type: 'number', description: '一次读取最多返回多少字符，1000~200000' },
        bridgeEnabled: { type: 'boolean', description: '浏览器会话模式总开关（默认 true）；关掉后 youdao_bridge_run 直接拒绝' },
        bridgePort: { type: 'number', description: '本机浏览器控制桥的端口，默认 9777（1~65535，越界回默认）' },
        bridgeToken: { type: 'string', description: '桥的令牌，默认 dsh-local（不是秘密，照常放设置文件）' },
        localEnabled: { type: 'boolean', description: '本地只读模式总开关（默认 true）：直接读本机有道云客户端的 SQLite，不登录、不碰 cookie' },
        localDbRoot: { type: 'string', description: '有道云本地数据目录；默认自动探测 %APPDATA%\\ynote-desktop，传空字符串=自动' },
        confirm: { type: 'boolean', description: '把 readOnly 改成 false 时必须为 true' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          readOnly: { type: 'boolean' },
          timeoutMs: { type: 'number' },
          requestIntervalMs: { type: 'number' },
          maxReadChars: { type: 'number' },
          bridgeEnabled: { type: 'boolean' },
          bridgePort: { type: 'number' },
          bridgeToken: { type: 'string' },
          localEnabled: { type: 'boolean' },
          localDbRoot: { type: 'string' },
          settingsFile: { type: 'string' },
          cookie: { type: 'object' },
        },
      },
      render(args, value) {
        return [{
          type: 'text',
          text: [
            `只读：${value?.readOnly === false ? '关（可写）' : '开（写工具会被拒）'}`,
            `请求间隔：${value?.requestIntervalMs}ms ｜ 超时：${value?.timeoutMs}ms ｜ 读取上限：${value?.maxReadChars} 字符`,
            `浏览器会话模式：${value?.bridgeEnabled === false ? '关' : '开'} ｜ 桥端口：${value?.bridgePort}`,
            `本地只读模式：${value?.localEnabled === false ? '关' : '开'} ｜ 数据目录：${value?.localDbRoot || '自动探测 %APPDATA%\\ynote-desktop'}`,
            `cookie：${value?.cookie?.configured ? '已配置' : '未配置'} ｜ 设置文件：${value?.settingsFile}`,
          ].join('\n'),
        }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const patch = {}
        if (args?.timeoutMs !== undefined) patch.timeoutMs = clampTimeoutMs(args.timeoutMs)
        if (args?.requestIntervalMs !== undefined) patch.requestIntervalMs = clampRequestIntervalMs(args.requestIntervalMs)
        if (args?.maxReadChars !== undefined) patch.maxReadChars = clampMaxReadChars(args.maxReadChars)
        if (args?.bridgeEnabled !== undefined) patch.bridgeEnabled = args.bridgeEnabled === true
        if (args?.bridgePort !== undefined) patch.bridgePort = clampBridgePort(args.bridgePort)
        if (args?.bridgeToken !== undefined) patch.bridgeToken = normalizeBridgeToken(args.bridgeToken)
        if (args?.localEnabled !== undefined) patch.localEnabled = args.localEnabled === true
        if (args?.localDbRoot !== undefined) patch.localDbRoot = normalizeLocalDbRoot(args.localDbRoot)
        if (args?.readOnly !== undefined) {
          const next = args.readOnly === true
          // Turning the safety switch *off* is itself a risky write: same gate.
          if (!next) assertConfirmed(args, '关掉只读模式')
          patch.readOnly = next
        }
        const settings = Object.keys(patch).length
          ? await writeSettingsFile(rt.dshHome, patch)
          : await readSettingsFile(rt.dshHome)
        const info = await rt.cookie()
        return {
          ok: true,
          ...redactedSettings(settings, info),
          settingsFile: settingsFile(rt.dshHome),
        }
      } catch (error) {
        throw fail(error, '改设置')
      }
    },
  })
}

function registerStatus(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_status',
    description: '排障信息：DSH_HOME、设置文件路径、凭据服务是否可用、cookie 是否已配（只报布尔）、'
      + '当前设置、以及最近一次请求的错误（已脱敏）。只读、不发网络请求。',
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
          dshHome: { type: 'string' },
          settingsFile: { type: 'string' },
          pluginDir: { type: 'string' },
          backupsDir: { type: 'string' },
          credentialsAvailable: { type: 'boolean' },
          cookieConfigured: { type: 'boolean' },
          login: { type: 'string' },
          readOnly: { type: 'boolean' },
          timeoutMs: { type: 'number' },
          requestIntervalMs: { type: 'number' },
          maxReadChars: { type: 'number' },
          bridgeEnabled: { type: 'boolean' },
          bridgePort: { type: 'number' },
          localEnabled: { type: 'boolean' },
          localDbRoot: { type: 'string' },
          hasError: { type: 'boolean' },
          lastError: { type: 'object' },
          lastOkAt: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [
          `DSH_HOME：${value?.dshHome}`,
          `设置文件：${value?.settingsFile}`,
          `备份目录：${value?.backupsDir}`,
          `凭据服务：${value?.credentialsAvailable ? '可用' : '不可用'} ｜ cookie：${value?.cookieConfigured ? '已配置' : '未配置'}`,
          `只读：${value?.readOnly === false ? '关（可写）' : '开'} ｜ 间隔：${value?.requestIntervalMs}ms ｜ 超时：${value?.timeoutMs}ms ｜ 读取上限：${value?.maxReadChars}`,
          `浏览器会话模式：${value?.bridgeEnabled === false ? '关' : '开'} ｜ 桥端口：${value?.bridgePort}`,
          `本地只读模式：${value?.localEnabled === false ? '关' : '开'} ｜ 数据目录：${value?.localDbRoot || '自动探测'}`,
          value?.hasError
            ? `最近错误：[${value.lastError.at}] ${value.lastError.what} (${value.lastError.code}) ${value.lastError.message}`
            : '最近错误：无',
          `最近成功：${value?.lastOkAt || '（本次运行还没成功过）'}`,
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute() {
      try {
        const settings = await rt.settings()
        const info = await rt.cookie()
        const last = rt.state.lastError
        return {
          dshHome: rt.dshHome,
          settingsFile: settingsFile(rt.dshHome),
          pluginDir: pluginDir(rt.dshHome),
          backupsDir: backupsDir(rt.dshHome),
          credentialsAvailable: credentialsAvailable(ctx),
          cookieConfigured: info.configured === true,
          login: info.login ?? '',
          readOnly: settings.readOnly !== false,
          timeoutMs: settings.timeoutMs,
          requestIntervalMs: settings.requestIntervalMs,
          maxReadChars: settings.maxReadChars,
          bridgeEnabled: settings.bridgeEnabled !== false,
          bridgePort: settings.bridgePort,
          localEnabled: settings.localEnabled !== false,
          localDbRoot: settings.localDbRoot,
          hasError: Boolean(last),
          // Always an object: a `null` here would make the schema and the value
          // disagree, and `undefined` would fail the host's lossless JSON check.
          lastError: last
            ? { at: last.at ?? '', what: last.what ?? '', code: last.code ?? '', message: last.message ?? '' }
            : { at: '', what: '', code: '', message: '' },
          lastOkAt: rt.state.lastOkAt ?? '',
        }
      } catch (error) {
        throw fail(error, '读取状态')
      }
    },
  })
}

// ------------------------------------------------------------------ register

/**
 * Register every tool. The returned disposer unregisters them, so
 * disable/enable behaves exactly like a host restart (plugin spec 5).
 * @param {object} ctx cordis host context
 * @param {object} rt runtime built by `createRuntime()`
 */
export function registerTools(ctx, rt) {
  const disposers = []
  for (const register of [
    registerAuthSet, registerAuthStatus, registerAuthClear,
    registerList, registerRead, registerCreate, registerAppend,
    registerConfigure, registerStatus,
    registerLocalStatus, registerLocalNotebooks, registerLocalList, registerLocalRead, registerLocalSearch,
    registerSessionScript, registerSessionReady, registerBridgeStatus, registerBridgeRun,
  ]) {
    const dispose = register(ctx, rt)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Unregistering must not throw during unload; the host is going away.
      }
    }
  }
}
