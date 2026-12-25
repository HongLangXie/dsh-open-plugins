/**
 * Client for the local browser-control bridge (`http://127.0.0.1:9777`).
 *
 * The bridge is the reason a user no longer has to hand a script to the model:
 * the plugin can run `eval` in the already logged-in `note.youdao.com` tab by
 * itself, over loopback HTTP. Two endpoints are used:
 *
 *   GET  /api/status   - no auth; is the bridge up, is the extension connected?
 *   POST /api/command  - bearer token; `{ command, params, timeoutMs }`
 *
 * Deliberate properties:
 *   - `status` **never throws**: "the bridge is not running" is a normal answer
 *     to "is it running?" and the tool reports it as data;
 *   - `command` throws one readable `BridgeError` per failure class (bridge
 *     unreachable / token wrong / extension offline / timeout), because a tool
 *     call that silently did nothing is the worst outcome;
 *   - no cookie is ever read here. The page's own `fetch` carries the session.
 */
import { BRIDGE_DEFAULT_TOKEN, clampBridgePort, clampBridgeTimeoutMs } from './settings.js'

/** Base URL of the bridge on this machine. */
export function bridgeBaseUrl(port) {
  return `http://127.0.0.1:${clampBridgePort(port)}`
}

/** One failure class with a stable `code`, so tools and tests can match it. */
export class BridgeError extends Error {
  /**
   * @param {string} message already actionable Chinese text
   * @param {{ code?: string, status?: number|null }} [details]
   */
  constructor(message, details = {}) {
    super(message)
    this.name = 'BridgeError'
    this.code = details.code ?? 'bridge-error'
    this.status = details.status ?? null
  }
}

/** The one text used everywhere the extension is not attached. */
export function extensionOfflineMessage() {
  return 'youdao: 浏览器扩展没连上——先在装了 DSH Browser Control 扩展的浏览器里打开 '
    + 'https://note.youdao.com 并登录，再试一次'
}

function shortError(error) {
  const text = String(error?.message ?? error ?? '')
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/** A deadline signal that never fails on hosts without `AbortSignal.timeout`. */
function deadline(ms) {
  try {
    return AbortSignal.timeout(Math.max(1000, Number(ms) || 0))
  } catch {
    return undefined
  }
}

async function textOfResponse(response) {
  try {
    return String(await response.text())
  } catch {
    return ''
  }
}

function parseJson(text) {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * Ask the bridge what state it is in.
 *
 * @param {{ port?: number, timeoutMs?: number, fetchImpl?: typeof fetch }} [options]
 * @returns {Promise<{ ok: boolean, reachable: boolean, port: number, listening: boolean,
 *   extensionConnected: boolean, protocolCompatible: boolean, bridgeDisabled: boolean, error: string }>}
 */
export async function bridgeStatus(options = {}) {
  const port = clampBridgePort(options.port)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const base = {
    ok: false,
    reachable: false,
    port,
    listening: false,
    extensionConnected: false,
    protocolCompatible: false,
    bridgeDisabled: false,
    error: '',
  }
  if (typeof fetchImpl !== 'function') {
    return { ...base, error: 'youdao: 当前运行时没有 fetch，读不了浏览器控制桥' }
  }
  const url = `${bridgeBaseUrl(port)}/api/status`
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: deadline(options.timeoutMs ?? 5000),
    })
  } catch (error) {
    return {
      ...base,
      error: `youdao: 连不上浏览器控制桥（${url}）——浏览器控制插件可能没启用，或换过端口（youdao_configure 的 bridgePort）。${shortError(error)}`,
    }
  }
  const text = await textOfResponse(response)
  const status = Number(response?.status ?? 0)
  if (!(status >= 200 && status < 300)) {
    return { ...base, error: `youdao: 桥 /api/status 返回 HTTP ${status}：${text.slice(0, 200) || '无内容'}` }
  }
  const json = parseJson(text)
  if (!json || typeof json !== 'object') {
    return { ...base, reachable: true, error: 'youdao: 桥 /api/status 返回的不是 JSON（版本不匹配？）' }
  }
  return {
    ok: json.ok === true,
    reachable: true,
    port: Number.isFinite(Number(json.port)) ? Number(json.port) : port,
    listening: json.listening === true,
    extensionConnected: json.extensionConnected === true,
    protocolCompatible: json.protocolCompatible === true,
    bridgeDisabled: json.disabled === true,
    error: json.ok === true ? '' : String(json.error || '桥自检没通过'),
  }
}

/**
 * Send one command and return its `result` object.
 *
 * @param {{ port?: number, token?: string, command: string, params?: object,
 *   timeoutMs?: number, fetchImpl?: typeof fetch }} options
 * @returns {Promise<{ tabId?: number|null, value?: unknown }>}
 */
export async function bridgeCommand(options = {}) {
  const port = clampBridgePort(options.port)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const url = `${bridgeBaseUrl(port)}/api/command`
  if (typeof fetchImpl !== 'function') {
    throw new BridgeError('youdao: 当前运行时没有 fetch，发不了桥命令', { code: 'no-fetch' })
  }
  const timeoutMs = clampBridgeTimeoutMs(options.timeoutMs)
  const token = String(options.token ?? '').trim() || BRIDGE_DEFAULT_TOKEN
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        command: String(options.command ?? ''),
        params: options.params && typeof options.params === 'object' ? options.params : {},
        timeoutMs,
      }),
      signal: deadline(timeoutMs + 5000),
    })
  } catch (error) {
    throw new BridgeError(
      `youdao: 连不上浏览器控制桥（${url}）——浏览器控制插件可能没启用，或换过端口`
      + `（youdao_configure 的 bridgePort）。${shortError(error)}`,
      { code: 'bridge-unreachable' },
    )
  }
  const text = await textOfResponse(response)
  const status = Number(response?.status ?? 0)
  const json = parseJson(text)
  const code = typeof json?.code === 'string' ? json.code : ''
  if (code === 'extension_offline') throw new BridgeError(extensionOfflineMessage(), { code, status })
  if (status === 401) {
    throw new BridgeError(
      'youdao: 桥拒绝了这次请求：令牌不对（youdao_configure 的 bridgeToken，默认 dsh-local）',
      { code: 'unauthorized', status },
    )
  }
  if (status === 504) {
    throw new BridgeError(
      'youdao: 桥等页面超时了（浏览器没在时限内回话）。可以调大 timeoutMs，'
      + '或先确认 note.youdao.com 那个标签页还在',
      { code: 'timeout', status },
    )
  }
  if (status === 502 || status === 503) throw new BridgeError(extensionOfflineMessage(), { code: 'extension_offline', status })
  if (status === 0 || !(status >= 200 && status < 300)) {
    throw new BridgeError(
      `youdao: 桥返回 HTTP ${status}：${String(json?.error || text.slice(0, 200) || '无内容')}`,
      { code: code || 'http-error', status },
    )
  }
  if (!json || typeof json !== 'object') {
    throw new BridgeError('youdao: 桥返回的不是 JSON（版本不匹配？）', { code: 'invalid-json', status })
  }
  if (json.ok !== true) {
    if (code === 'bridge_disabled') {
      throw new BridgeError('youdao: 浏览器控制桥已被关闭（插件里关掉了），打开后再试', { code, status })
    }
    throw new BridgeError(`youdao: 桥执行失败：${String(json.error || '未知原因')}`, { code: code || 'bridge-error', status })
  }
  const result = json.result && typeof json.result === 'object' ? json.result : {}
  return result
}
