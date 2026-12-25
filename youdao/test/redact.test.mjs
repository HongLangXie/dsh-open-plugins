/**
 * Redaction: the invariant "no cookie value ever appears in a message".
 *
 * Every tool and the whole HTTP layer route their text through these helpers, so
 * pinning them down here is what makes that invariant hold everywhere else.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { redact, redactUrl, sensitiveTokens, truncate } from '../src/redact.js'
import { COOKIE_HEADER, CSTK, LOGIN, SESS } from './helpers.mjs'

test('脱敏：cookie 值、cstk 参数、整条 Cookie 头都变成 ****', () => {
  const text = `失败：Cookie: YNOTE_CSTK=${CSTK}; YNOTE_SESS=${SESS} ｜ url=https://note.youdao.com/yws?cstk=${CSTK}&x=1`
  const masked = redact(text, { secret: COOKIE_HEADER })
  assert.ok(!masked.includes(CSTK), 'cstk 的值不许出现')
  assert.ok(!masked.includes(SESS), '会话值不许出现')
  assert.ok(!masked.includes(LOGIN), '登录值不许出现')
  assert.match(masked, /\*\*\*\*/)
})

test('脱敏：中文提示不被误伤（不做过度打码）', () => {
  const text = 'youdao: 当前是只读模式（readOnly=true），拒绝新建笔记'
  assert.equal(redact(text), text)
})

test('sensitiveTokens：整串与每个长值都在，短值不进来', () => {
  const tokens = sensitiveTokens(`YNOTE_CSTK=${CSTK}; X=1`)
  assert.ok(tokens.includes(`YNOTE_CSTK=${CSTK}; X=1`))
  assert.ok(tokens.includes(CSTK))
  assert.ok(!tokens.includes('1'), '短值会把常用字打码，不能收')
})

test('redactUrl：userinfo 与 cstk 打码，路径保留（还能诊断）', () => {
  const url = 'https://user:pw@note.youdao.com/yws/api/personal/file?cstk=SECRETVALUE&method=getByPath'
  const masked = redactUrl(url, { secret: 'cstk=SECRETVALUE' })
  assert.ok(!masked.includes('SECRETVALUE'))
  assert.ok(!masked.includes('user:pw'))
  assert.match(masked, /\/yws\/api\/personal\/file/)
  assert.match(masked, /method=getByPath/)
})

test('脱敏：只吃值本身，不把后面的中文和括号一起吞掉（真机撞到过）', () => {
  const message = `youdao: 保存笔记被拒绝 [https://note.youdao.com/yws?method=push&cstk=${CSTK}]（原文已备份到 /tmp/x.md，可手工恢复）`
  const masked = redact(message, { secret: COOKIE_HEADER })
  assert.ok(!masked.includes(CSTK))
  assert.match(masked, /cstk=\*\*\*\*\]/)
  assert.match(masked, /原文已备份到 \/tmp\/x\.md，可手工恢复/, `实际：${masked}`)
})

test('truncate：截断带显式标记，不让人误以为是全文', () => {
  assert.equal(truncate('abcdef', 3), 'abc…(+3 字符已截断)')
  assert.equal(truncate('abc', 10), 'abc')
})
