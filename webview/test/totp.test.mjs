/**
 * 验证器（TOTP）的**纯逻辑**回归：拿 RFC 6238 的官方测试向量对答案，不联网、不碰凭据服务。
 *
 * 为什么值得单独测：这段代码错了的表现是"码填进去登录失败"——看起来像密码错了 / 网站有问题，
 * 而实际上只是我们把 RFC 实现错了。有了官方向量，这类错在 `pnpm run test` 里就会当场暴露。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  base32Decode,
  base32Encode,
  hotp,
  normalizeSecret,
  parseOtpauthUri,
  totp,
  totpWithWindow,
  verifyTotp,
} from '../src/totp.js'

/** RFC 6238 的 SHA1 种子：ASCII "12345678901234567890"。 */
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'

test('base32：官方种子的编解码是自洽的', () => {
  const raw = base32Decode(RFC_SECRET)
  assert.equal(raw.toString('utf8'), '12345678901234567890')
  assert.equal(base32Encode(raw), RFC_SECRET)
})

test('totp：RFC 6238 的 6 个时间点（SHA1 / 8 位）逐个对答案', () => {
  const vectors = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ]
  for (const [seconds, expected] of vectors) {
    assert.equal(totp(RFC_SECRET, { at: seconds * 1000, digits: 8 }), expected, `T=${seconds}`)
  }
})

test('totp：默认 6 位对得上官方那一条（T=59 → 287082）', () => {
  assert.equal(totp(RFC_SECRET, { at: 59_000 }), '287082')
})

test('totp：同一格内码不变、跨格就换', () => {
  const at = 1_700_000_000_000
  const period = 30_000
  const code = totp(RFC_SECRET, { at })
  assert.equal(totp(RFC_SECRET, { at: at + 1 }), code)
  assert.equal(totp(RFC_SECRET, { at: at - (at % period) }), code)
})

test('totpWithWindow：剩余有效期与周期一致', () => {
  const at = 1_700_000_000_000
  const window = totpWithWindow(RFC_SECRET, { at })
  assert.equal(window.periodMs, 30_000)
  assert.ok(window.remainingMs > 0 && window.remainingMs <= 30_000)
  assert.match(window.code, /^\d{6}$/)
})

test('hotp：计数 0 的标准答案（RFC 4226 附录 D，6 位）', () => {
  // RFC 4226 的种子同样是 "12345678901234567890"：counter 0 → 755224
  assert.equal(hotp(RFC_SECRET, 0), '755224')
})

test('verifyTotp：当前码通过、错的码不通过、±1 格也认', () => {
  const at = 1_700_000_000_000
  const code = totp(RFC_SECRET, { at })
  assert.equal(verifyTotp(code, RFC_SECRET, { at }), true)
  assert.equal(verifyTotp('000000', RFC_SECRET, { at }), false)
  assert.equal(verifyTotp('不是数字', RFC_SECRET, { at }), false)
  const previous = totp(RFC_SECRET, { at: at - 30_000 })
  assert.equal(verifyTotp(previous, RFC_SECRET, { at }), true)
  assert.equal(verifyTotp(previous, RFC_SECRET, { at, skew: 0 }), false)
})

test('parseOtpauthUri：整条 otpauth 链接能拆出密钥与参数', () => {
  const parsed = parseOtpauthUri('otpauth://totp/GitHub:me%40example.com?secret=' + RFC_SECRET + '&issuer=GitHub&digits=6&period=30&algorithm=SHA1')
  assert.equal(parsed.secret, RFC_SECRET)
  assert.equal(parsed.digits, 6)
  assert.equal(parsed.period, 30)
  assert.equal(parsed.algorithm, 'SHA1')
  assert.equal(parsed.issuer, 'GitHub')
  assert.equal(parsed.account, 'me@example.com')
  assert.equal(parsed.reason, '')
})

test('parseOtpauthUri：不是链接 / 没 secret 时如实说原因，不猜', () => {
  assert.match(parseOtpauthUri('随便一段文字').reason, /otpauth/)
  assert.match(parseOtpauthUri('otpauth://totp/x?issuer=a').reason, /secret/)
})

test('normalizeSecret：容忍小写 / 空格 / 连字符 / 填充，认不出来就回空串', () => {
  assert.equal(normalizeSecret('gezd gnbv-gy3t qojq'), 'GEZDGNBVGY3TQOJQ')
  assert.equal(normalizeSecret(RFC_SECRET + '===='), RFC_SECRET)
  assert.equal(normalizeSecret('otpauth://totp/x?secret=' + RFC_SECRET), RFC_SECRET)
  assert.equal(normalizeSecret('这不是 base32'), '')
  assert.equal(normalizeSecret(''), '')
})

test('base32Decode：非字母表字符要说清是哪个字符', () => {
  assert.throws(() => base32Decode('ABC1'), /base32/)
})
