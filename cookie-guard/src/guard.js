/**
 * cookie-guard 的纯逻辑：认出一条请求里哪些 `dsh-auth-*` 是废数据，并把它们置为过期。
 *
 * ## 为什么需要清理（2026-11-06 与 2026-11-16 两次同一根因的崩溃）
 *
 * 官方（`@deepseek-ai/dsh-client-connection`）把本地鉴权 Cookie 命名成
 * `dsh-auth-<base64url(sha256(authority))>`，authority 是 `host:port`，Max-Age 30 天。
 * 桌面宿主每次启动都用 `--port 0`（随机端口），端口变了名字就变了，
 * 于是**每启动一次就多一条永不重用、也不会自己消失的 Cookie**；
 * 而浏览器匹配 Cookie **不看端口**，它们全都会进同一个 `Cookie` 请求头。
 * 攒到约 71 条（≈16.2KB）就超过 Node 默认的 `maxHeaderSize`（16384），
 * 宿主在 **C++ HTTP 解析层** 直接回 `431 Request Header Fields Too Large` ——
 * 那是在 JS 处理器之前，任何 request 钩子都跑不到。
 * 桌面壳拿到非 2xx，就在 `connectDesktopWelcome` 抛
 * `Error: desktop welcome: Web authentication failed` 并退出。
 *
 * ## 为什么旧实现（只在「本次签发了新 Cookie」时清扫）兜不住
 *
 * Electron 主进程的启动顺序是（`dsh-desktop-host` + `lib/main.js`）：
 *
 * | 步骤 | 谁在请求 | 带 Cookie？ | 钩子能跑到？ |
 * | :--- | :--- | :--- | :--- |
 * | 宿主签发新 Cookie 并 303 | Node `fetch`（`authenticateWebHost`） | 否 | 能跑，但请求里没 Cookie → 无事可做 |
 * | `connectDesktopWelcome` | Electron `net.fetch` + 完整 Cookie 罐 | 是（70+ 条） | **跑不到**：431 在 C++ 解析层就返回了 |
 *
 * 所以「签发时清扫」这个时机结构上就覆盖不到启动首请求。
 * 真正能清理的时机是**渲染进程后续的普通请求**——它们同样带着那一堆旧 Cookie，
 * 而那时 `req.headers.host` 就给出了**当前 authority**，可以直接算出当保留的那一条名字。
 *
 * ## 现在的判据（两条，取并集）
 *
 * 1. **签发时清扫**（保留旧行为）：响应里带了新的 `dsh-auth-*`，就作废请求里其它 `dsh-auth-*`。
 * 2. **按 authority 清扫**（新增）：从 `Host` 头算出当前这一条的名字；
 *    只有当这条**确实出现在请求的 Cookie 头里**时，才作废其余全部。
 *    算不出名字、或当前这条不在请求里 → **一条都不动**（宁可不清，也不误伤有效会话）。
 */

import { createHash } from 'node:crypto'

/** 官方前缀（常量来自 dsh-client-connection）。 */
export const AUTH_PREFIX = 'dsh-auth-'

/** RFC 6265 里表示"立刻删掉"的固定时间。 */
const EXPIRED_AT = 'Thu, 01 Jan 1970 00:00:00 GMT'

/** 从 `name=value`（或 `name=value; Path=/…`）里取名字。 */
export function cookieNameOf(raw) {
  const first = String(raw ?? '').split(';', 1)[0] ?? ''
  const at = first.indexOf('=')
  return (at === -1 ? first : first.slice(0, at)).trim()
}

/**
 * 官方给某个 authority（`host:port`）用的 Cookie 名。
 * 与 `dsh-client-connection` 的 `cookieName()` 逐字符一致：
 * `dsh-auth-` + base64url(sha256(authority))，去掉 `=` 填充、`+`→`-`、`/`→`_`。
 * @param {string} authority 例如 `127.0.0.1:57271`
 * @returns {string} 空串表示算不出来
 */
export function authCookieNameFor(authority) {
  const text = String(authority ?? '').trim().toLowerCase()
  if (!text) return ''
  if (!/^[a-z0-9.\-_[\]:]+$/u.test(text)) return ''
  const digest = createHash('sha256').update(text).digest('base64')
  return AUTH_PREFIX + digest.replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

/** 请求 Cookie 头里出现的全部 `dsh-auth-*` 名字（去重，保序）。 */
export function incomingAuthNames(incomingHeader) {
  const names = new Set()
  for (const raw of String(incomingHeader ?? '').split(';')) {
    const name = cookieNameOf(raw)
    if (name.startsWith(AUTH_PREFIX)) names.add(name)
  }
  return [...names]
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asText(value) {
  return Array.isArray(value) ? value.map(String) : [String(value)]
}

/**
 * 读某个响应头字段的全部值。两种形状都认：
 * 普通对象（`writeHead(status, headers)`）与 [[name, value], …] 数组。
 */
export function headerValues(headers, key) {
  const wanted = key.toLowerCase()
  const out = []
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (!Array.isArray(pair) || String(pair[0]).toLowerCase() !== wanted) continue
      if (pair[1] !== undefined && pair[1] !== null) out.push(...asText(pair[1]))
    }
    return out
  }
  if (!isRecord(headers)) return out
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== wanted) continue
    if (value !== undefined && value !== null) out.push(...asText(value))
  }
  return out
}

/**
 * 本次响应要作废哪些旧名字（判据 1：签发时清扫）。
 * @param {string} incomingHeader - 请求里的 Cookie 头原文
 * @param {string[]} setCookies - 本次响应的全部 Set-Cookie 原文
 * @returns {string[]} 要作废的 dsh-auth-* 名字（不含本次签发的）
 */
export function staleAuthCookies(incomingHeader, setCookies) {
  const fresh = new Set()
  for (const value of setCookies ?? []) {
    const name = cookieNameOf(value)
    if (name.startsWith(AUTH_PREFIX)) fresh.add(name)
  }
  // 没有签发新的鉴权 Cookie 就不动手：此时无法保证"作废"不会误伤当前那条有效的。
  if (fresh.size === 0) return []

  const stale = []
  for (const name of incomingAuthNames(incomingHeader)) {
    if (!fresh.has(name)) stale.push(name)
  }
  return stale
}

/**
 * 本次响应要作废哪些旧名字（判据 2：按 authority 清扫）。
 *
 * 只在「请求里确实带着当前 authority 那一条」时才动手：
 * 那证明这次请求是被当前会话认过的，其余同前缀名字一定属于历史上别的端口。
 * 算不出名字、或当前这条不在请求里（可能还没拿到 Cookie，也可能是别的 authority）→ 返回空。
 *
 * @param {string} incomingHeader - 请求里的 Cookie 头原文
 * @param {string} authority - 请求的 Host 头（`host:port`）
 * @returns {string[]} 要作废的 dsh-auth-* 名字
 */
export function staleAuthCookiesForAuthority(incomingHeader, authority) {
  const current = authCookieNameFor(authority)
  if (!current) return []
  const names = incomingAuthNames(incomingHeader)
  if (!names.includes(current)) return []
  return names.filter((name) => name !== current)
}

/** 一条"立刻过期"的 Set-Cookie。 */
export function expireValue(name) {
  return `${name}=; Max-Age=0; Path=/; Expires=${EXPIRED_AT}`
}

/** 把过期头并进响应头，返回新的头对象（不改调用方的对象）。 */
export function withSetCookies(headers, values) {
  if (values.length === 0) return headers
  if (Array.isArray(headers)) {
    return [...headers, ...values.map((value) => ['set-cookie', value])]
  }
  if (!isRecord(headers)) return headers
  const next = { ...headers }
  const key = Object.keys(next).find((name) => name.toLowerCase() === 'set-cookie') ?? 'set-cookie'
  const existing = next[key] === undefined ? [] : asText(next[key])
  next[key] = [...existing, ...values]
  return next
}

/**
 * 一次响应的完整判定：返回（可能换过对象的）响应头，以及作废了哪些名字。
 *
 * 两条判据取并集，但有一条硬约束：**不能作废本次响应正在签发的那条**——
 * 否则刚签发的会话会被自己删掉。
 *
 * 任何输入都不抛异常 —— 钩子挂在每个响应上，不能因为它把页面搞坏。
 *
 * @param {object|Array} headers - 本次响应头
 * @param {string} incomingHeader - 请求的 Cookie 头
 * @param {{ authority?: string }} [context] - 请求的 Host 头（缺省则不按 authority 清扫）
 */
export function sweepHeaders(headers, incomingHeader, context = {}) {
  try {
    const setCookies = headerValues(headers, 'set-cookie')
    const issued = new Set(
      setCookies.map(cookieNameOf).filter((name) => name.startsWith(AUTH_PREFIX)),
    )

    const stale = new Set(staleAuthCookies(incomingHeader, setCookies))
    if (context && context.authority) {
      for (const name of staleAuthCookiesForAuthority(incomingHeader, context.authority)) {
        stale.add(name)
      }
    }
    for (const name of issued) stale.delete(name)

    if (stale.size === 0) return { headers, expired: [] }
    return { headers: withSetCookies(headers, [...stale].map(expireValue)), expired: [...stale] }
  } catch {
    return { headers, expired: [] }
  }
}

function headersIndexOf(rest) {
  if (rest.length >= 2 && rest[1] !== null && typeof rest[1] === 'object') return 1
  if (rest.length >= 1 && rest[0] !== null && typeof rest[0] === 'object') return 0
  return -1
}

/**
 * 把钩子挂到宿主 HTTP 服务的 request 事件最前面，包住每个响应对象的 writeHead。
 *
 * ## 为什么必须兼容「不带头对象」的 writeHead（2026-11-24 真机定位）
 *
 * 旧实现只处理 `writeHead(status, headersObject)` 这一种形状，`headersIndexOf()` 拿不到
 * 头对象就**直接跳过清扫**。而宿主（以及绝大多数 Node 应用）走的是
 * `res.setHeader(...)` + `writeHead(status)` 或隐式头（`res.end()` 内部调
 * `_implicitHeader()` → `writeHead(statusCode)`）——那两处 `rest` 是空的，
 * `index === -1`，于是**每个响应都空转**：插件报告"已挂上"，工具也显示正常，
 * 但一条旧 Cookie 都没作废过（11-16 清过一次、到 11-24 又攒回 71 条，就是这个）。
 *
 * 现在的做法：拿不到头对象时改用 `res.getHeaders()`（此时 `setHeader` 设的值都在里面），
 * 清扫结果用 `setHeader('set-cookie', …)` 写回；拿得到就走原来的替换路径。
 *
 * @returns {() => void} 卸载函数
 */
export function attachGuard(server, onSweep, onIncoming) {
  const listener = (req, res) => {
    try {
      // 早预警：请求头里到底带了几条 dsh-auth-*。超限（约 71 条）时钩子已经跑不到，
      // 所以这个数字是"离崩溃还有多远"的唯一可见信号（0.2.1 补）。
      if (typeof onIncoming === 'function') {
        try {
          onIncoming(incomingAuthNames(req?.headers?.cookie).length)
        } catch {
          // 计数失败不影响钩子。
        }
      }
      const original = res?.writeHead
      if (typeof original !== 'function') return
      res.writeHead = function guardedWriteHead(statusCode, ...rest) {
        try {
          const index = headersIndexOf(rest)
          // 没有头对象时用已经 setHeader 过的那些头（隐式头最终也走 writeHead）。
          const source = index !== -1 ? rest[index] : (typeof res.getHeaders === 'function' ? res.getHeaders() : undefined)
          if (source !== undefined) {
            const plan = sweepHeaders(source, req?.headers?.cookie, {
              authority: req?.headers?.host,
            })
            if (plan.expired.length > 0) {
              if (index !== -1) {
                rest[index] = plan.headers
              } else {
                res.setHeader('set-cookie', plan.headers['set-cookie'] ?? plan.headers['Set-Cookie'])
              }
              onSweep?.(plan.expired, req)
            }
          }
        } catch {
          // 只清理，不参与响应：任何意外都放行。
        }
        return original.call(this, statusCode, ...rest)
      }
    } catch {
      // 单个响应挂不上不影响别的请求。
    }
  }
  server.prependListener('request', listener)
  return () => server.removeListener('request', listener)
}
