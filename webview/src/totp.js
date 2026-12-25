/**
 * 验证器（TOTP）码：**二次验证那一栏谁来填**。
 *
 * 为什么需要它：账号 + 密码登进去之后，GitHub / 部分 OA / 微软这类站会再要一个
 * "身份验证器里的 6 位数字"。没有这一步，前面填得再对也停在验证页——0.15.x 及以前
 * `loginFlow` 到这里只会报"还停在登录页"，等于**自动登录到此为止**。
 *
 * 本文件只做三件事，**不碰页面、不碰命令通道**（编排在 `login.js`）：
 *   1. 生成码：RFC 6238（HMAC-SHA1/256/512，6~8 位，30 秒一步）；
 *   2. 认 URL：`otpauth://totp/...?secret=...&digits=6&period=30&algorithm=SHA1`（人从别处
 *      抄过来时常常是整条 URL，允许直接贴）；
 *   3. 存密钥：与密码同一条路——宿主**凭据服务**（`webview-totp/<name>`），**永不落明文文件**，
 *      对外只报"已存 / 未存"，**绝不回显**。
 *
 * 三条硬约定：
 *   - 密钥只进凭据服务、只出现在"算码"那一步的局部变量里；任何返回值、日志、结论都不带它。
 *   - 算码是**纯函数**（`at` 可指定），所以能拿 RFC 的官方测试向量做回归（`test/totp.test.mjs`）。
 *   - 容错但不猜：认不出的密钥就明确报"这不是 base32"，不返回一个看起来像码的错误串。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

/** 验证器密钥的凭据 scope（密码是 `webview`，这里单独一条，互不覆盖）。 */
export const TOTP_SCOPE = 'webview-totp'

/** 默认参数（RFC 6238 最常见的一档：SHA1 / 6 位 / 30 秒）。 */
export const TOTP_DEFAULTS = Object.freeze({ digits: 6, period: 30, algorithm: 'SHA1' })

const ALGORITHMS = Object.freeze(['SHA1', 'SHA256', 'SHA512'])
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * base32 解码（RFC 4648，允许小写、空格、`-`、`=` 填充——人抄密钥时常带这些）。
 *
 * @param {string} input
 * @returns {Buffer} 解码后的字节；空串 → 空 Buffer
 * @throws {Error} 出现 base32 字母表以外的字符时说清是哪个字符
 */
export function base32Decode(input) {
  const cleaned = asText(input).toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '')
  if (cleaned.length === 0) return Buffer.alloc(0)
  let bits = 0
  let value = 0
  const out = []
  for (const ch of cleaned) {
    const at = BASE32_ALPHABET.indexOf(ch)
    if (at < 0) throw new Error(`密钥里有 base32 之外的字符「${ch}」（只允许 A-Z 与 2-7）`)
    value = (value << 5) | at
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** base32 编码（测试与"把密钥念给人看"用；插件自身不需要，但少一处手写更安全）。 */
export function base32Encode(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? [])
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return out
}

/** 把各种写法抹成"干净的 base32 密钥"。认不出来就返回空串（调用方据此报错，不猜）。 */
export function normalizeSecret(input) {
  const raw = asText(input)
  if (!raw) return ''
  // 允许直接贴 `otpauth://...` 整条 URL
  if (/^otpauth:\/\//i.test(raw)) {
    const parsed = parseOtpauthUri(raw)
    return parsed.secret
  }
  try {
    base32Decode(raw)
  } catch {
    return ''
  }
  return raw.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '')
}

/**
 * 解析 `otpauth://totp/发行方:账号?secret=...&issuer=...&digits=6&period=30&algorithm=SHA1`。
 * 不是这个形状（不是 URL / 没有 secret）时返回 `secret:''` 与一句原因。
 *
 * @param {string} uri
 * @returns {{secret:string, digits:number, period:number, algorithm:string, issuer:string, account:string, reason:string}}
 */
export function parseOtpauthUri(uri) {
  const fallback = { secret: '', digits: TOTP_DEFAULTS.digits, period: TOTP_DEFAULTS.period, algorithm: TOTP_DEFAULTS.algorithm, issuer: '', account: '', reason: '' }
  const text = asText(uri)
  if (!/^otpauth:\/\//i.test(text)) return { ...fallback, reason: '不是 otpauth:// 链接' }
  let parsed
  try {
    parsed = new URL(text)
  } catch (error) {
    return { ...fallback, reason: `链接解析失败：${error?.message ?? error}` }
  }
  const secret = normalizeSecret(parsed.searchParams.get('secret') ?? '')
  if (!secret) return { ...fallback, reason: '链接里没有可用的 secret' }
  const digits = Number(parsed.searchParams.get('digits'))
  const period = Number(parsed.searchParams.get('period'))
  const algorithm = asText(parsed.searchParams.get('algorithm')).toUpperCase()
  const label = decodeURIComponent((parsed.pathname || '').replace(/^\/+/, ''))
  const [labelIssuer, ...rest] = label.split(':')
  return {
    secret,
    digits: Number.isFinite(digits) && digits >= 6 && digits <= 8 ? Math.round(digits) : TOTP_DEFAULTS.digits,
    period: Number.isFinite(period) && period >= 5 && period <= 300 ? Math.round(period) : TOTP_DEFAULTS.period,
    algorithm: ALGORITHMS.includes(algorithm) ? algorithm : TOTP_DEFAULTS.algorithm,
    issuer: asText(parsed.searchParams.get('issuer')) || asText(labelIssuer),
    account: rest.length > 0 ? asText(rest.join(':')) : (asText(labelIssuer) ? asText(label) : ''),
    reason: '',
  }
}

/**
 * 算一个 HOTP（RFC 4226）：`HMAC(密钥, counter)` 动态截断取 `digits` 位。
 *
 * @param {string|Buffer} secret base32 密钥或原始字节
 * @param {number} counter 计数器（TOTP 里 = floor(时间 / 周期)）
 * @param {{digits?:number, algorithm?:string}} [options]
 * @returns {string} 定长数字串（前面补 0）
 */
export function hotp(secret, counter, options = {}) {
  const digits = Number.isFinite(Number(options.digits)) ? Math.round(Number(options.digits)) : TOTP_DEFAULTS.digits
  const algorithm = ALGORITHMS.includes(String(options.algorithm ?? '').toUpperCase())
    ? String(options.algorithm).toUpperCase()
    : TOTP_DEFAULTS.algorithm
  const key = Buffer.isBuffer(secret) ? secret : base32Decode(secret)
  if (key.length === 0) throw new Error('密钥是空的：算不出验证码')
  if (!Number.isFinite(Number(counter)) || Number(counter) < 0) throw new Error(`计数器不合法（拿到 ${JSON.stringify(options.at)}）`)
  const buffer = Buffer.alloc(8)
  buffer.writeUInt32BE(Math.floor(Number(counter) / 2 ** 32), 0)
  buffer.writeUInt32BE(Math.floor(Number(counter)) % 2 ** 32, 4)
  const digest = createHmac(algorithm.toLowerCase().replace('sha', 'sha'), key).update(buffer).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const code = ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff)
  return String(code % 10 ** digits).padStart(digits, '0')
}

/**
 * 算当前这一刻的 TOTP 码。
 *
 * @param {string|Buffer} secret base32 密钥
 * @param {{at?:number, digits?:number, period?:number, algorithm?:string}} [options]
 *   `at` 是毫秒时间戳（默认现在）；`period` 是秒。
 * @returns {string} 定长数字串
 */
export function totp(secret, options = {}) {
  const at = Number.isFinite(Number(options.at)) ? Number(options.at) : Date.now()
  const period = Number.isFinite(Number(options.period)) && Number(options.period) > 0
    ? Math.round(Number(options.period))
    : TOTP_DEFAULTS.period
  return hotp(secret, Math.floor(at / 1000 / period), {
    digits: options.digits,
    algorithm: options.algorithm,
  })
}

/**
 * 当前码 + 它还剩多少秒有效（填进去之前用来判断"要不要等下一格"）。
 *
 * @param {string|Buffer} secret
 * @param {{at?:number, digits?:number, period?:number, algorithm?:string}} [options]
 * @returns {{code:string, remainingMs:number, periodMs:number}}
 */
export function totpWithWindow(secret, options = {}) {
  const at = Number.isFinite(Number(options.at)) ? Number(options.at) : Date.now()
  const period = Number.isFinite(Number(options.period)) && Number(options.period) > 0
    ? Math.round(Number(options.period))
    : TOTP_DEFAULTS.period
  const periodMs = period * 1000
  const remainingMs = periodMs - (at % periodMs)
  return {
    code: totp(secret, { ...options, at, period }),
    remainingMs,
    periodMs,
  }
}

/**
 * 校验一个码对不对（**只给测试与排障用**：真正登录时是把码填进页面，不是在这里比对）。
 * 允许 ±1 个时间步（时钟漂移）。比较走 `timingSafeEqual`，不因长度不同抛错。
 *
 * @param {string} token 页面上那位数字
 * @param {string} secret base32 密钥
 * @param {{at?:number, digits?:number, period?:number, algorithm?:string, skew?:number}} [options]
 * @returns {boolean}
 */
export function verifyTotp(token, secret, options = {}) {
  const typed = String(token ?? '').replace(/\s+/g, '')
  if (!/^\d+$/.test(typed)) return false
  const at = Number.isFinite(Number(options.at)) ? Number(options.at) : Date.now()
  const period = Number.isFinite(Number(options.period)) && Number(options.period) > 0
    ? Math.round(Number(options.period))
    : TOTP_DEFAULTS.period
  const skew = Number.isFinite(Number(options.skew)) ? Math.abs(Math.round(Number(options.skew))) : 1
  const counter = Math.floor(at / 1000 / period)
  for (let delta = -skew; delta <= skew; delta++) {
    const code = hotp(secret, counter + delta, { digits: options.digits, algorithm: options.algorithm })
    const left = Buffer.from(code, 'utf8')
    const right = Buffer.from(typed.padStart(code.length, '0'), 'utf8')
    if (left.length === right.length && timingSafeEqual(left, right)) return true
  }
  return false
}

// ---------------------------------------------------------------- 凭据服务（密钥只在这里进进出出）

function credentialsOf(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
}

/**
 * 读这个站的验证器密钥（**只给算码用**，调用方不许把它写进结论 / 日志）。
 *
 * @param {object} ctx 插件上下文
 * @param {string} name 站点名
 * @returns {Promise<{secret:string, configured:boolean, unavailable:boolean, error:string}>}
 */
export async function readSiteTotp(ctx, name) {
  const site = asText(name)
  const credentials = credentialsOf(ctx)
  if (typeof credentials?.readRecord !== 'function') {
    return { secret: '', configured: false, unavailable: true, error: '' }
  }
  try {
    const record = await credentials.readRecord(`${TOTP_SCOPE}/${site}`)
    const secret = typeof record?.key === 'string' ? record.key : ''
    return { secret, configured: secret.length > 0, unavailable: false, error: '' }
  } catch (error) {
    return { secret: '', configured: false, unavailable: false, error: String(error?.message ?? error) }
  }
}

/**
 * 存验证器密钥（**只进凭据服务**）。写前先抹成干净 base32、写后读回来验一次。
 *
 * @param {object} ctx
 * @param {string} name 站点名
 * @param {string} input 密钥或 `otpauth://` 链接
 * @returns {Promise<{ok:boolean, name?:string, scope?:string, configured?:boolean, reason?:string}>}
 */
export async function writeSiteTotp(ctx, name, input) {
  const site = asText(name)
  if (!site) return { ok: false, reason: '缺少 name（站点名）' }
  const parsed = /^otpauth:\/\//i.test(asText(input)) ? parseOtpauthUri(input) : null
  const secret = parsed ? parsed.secret : normalizeSecret(input)
  if (!secret) {
    return {
      ok: false,
      reason: '这不是可用的验证器密钥：要 base32（A-Z 与 2-7，通常 16~32 位），或者整条 otpauth:// 链接',
    }
  }
  const credentials = credentialsOf(ctx)
  if (typeof credentials?.modifyRecord !== 'function') {
    return { ok: false, reason: '宿主没有 credentials.modifyRecord（凭据服务不可写），密钥存不进去' }
  }
  try {
    // 记录形状只能是 `{kind:'api-key', key}`（与密码同一条约定：多一个字段会让 .credentials.yaml 解析失败）
    await credentials.modifyRecord(`${TOTP_SCOPE}/${site}`, function () {
      return { kind: 'api-key', key: secret }
    })
  } catch (error) {
    return { ok: false, reason: `写凭据失败（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
  const verified = await readSiteTotp(ctx, site)
  return {
    ok: verified.configured === true,
    name: site,
    scope: TOTP_SCOPE,
    configured: verified.configured === true,
    // 顺手报一下参数（不是密钥本身）：人能从这几项看出"贴的是不是 totp 那条"
    digits: parsed?.digits ?? TOTP_DEFAULTS.digits,
    period: parsed?.period ?? TOTP_DEFAULTS.period,
    algorithm: parsed?.algorithm ?? TOTP_DEFAULTS.algorithm,
    issuer: parsed?.issuer ?? '',
    reason: verified.configured === true ? '' : '写进去了但读回来是空的：凭据服务可能没落盘（看宿主日志）',
  }
}

/** 删掉这个站的验证器密钥（解除登录 / 换手机时用）。**只报删没删，不回显**。 */
export async function clearSiteTotp(ctx, name) {
  const site = asText(name)
  if (!site) return { ok: false, reason: '缺少 name（站点名）' }
  const credentials = credentialsOf(ctx)
  if (typeof credentials?.deleteRecord !== 'function') {
    return { ok: false, reason: '宿主没有 credentials.deleteRecord（凭据服务不可删）' }
  }
  const before = await readSiteTotp(ctx, site)
  try {
    await credentials.deleteRecord(`${TOTP_SCOPE}/${site}`)
  } catch (error) {
    return { ok: false, reason: `删凭据失败（${error?.code ?? 'unknown'}）：${error?.message ?? error}` }
  }
  const after = await readSiteTotp(ctx, site)
  return {
    ok: after.configured !== true,
    name: site,
    removed: before.configured === true && after.configured !== true,
    configured: after.configured === true,
    reason: after.configured === true ? '删了但读回来还在（凭据服务可能没删掉）' : '',
  }
}
