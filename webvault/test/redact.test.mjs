/**
 * Redaction: the one thing standing between a password and a session log.
 *
 * Two levels are pinned here because they fail differently: `redact()` is the
 * pattern pass (works on text we did not build), `redactWith()` is the value pass
 * (works on text we did build, around a password we happen to hold).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MASK, redact, redactWith, truncate } from '../src/redact.js'

test('redact: "password=xxx" 与 "密码：xxx" 都只剩掩码，键名保留', () => {
  assert.equal(redact('password=hunter2'), `password=${MASK}`)
  assert.equal(redact('账号 alice，密码：hunter2，请重试'), `账号 alice，密码：${MASK}，请重试`)
  assert.ok(!redact('password=hunter2').includes('hunter2'))
  assert.ok(!redact('密码：hunter2').includes('hunter2'))
})

test('redact: JSON 形态的 password/token 被整段替换，不留半截值', () => {
  assert.equal(redact('{"password":"hunter2"}'), `{"password":"${MASK}"}`)
  assert.equal(redact('{"token": "abc.def"}'), `{"token": "${MASK}"}`)
  assert.ok(!redact('{"user":"alice","password":"hunter2"}').includes('hunter2'))
})

test('redact: 普通中文/占位符/选择器一个字都不改（掩码不能变成噪音）', () => {
  const text = '填 e1={{username}} 后点 文本=登录，读取 表格#list（步骤 3/5）'
  assert.equal(redact(text), text)
  assert.equal(redact('站点 oa 的连接正常'), '站点 oa 的连接正常')
  assert.equal(redact(''), '')
  assert.equal(redact(undefined), '')
  assert.equal(redact(null), '')
})

test('redactWith: 不像密码的密码也能按值掩掉（"1234" 这类靠模式抓不住）', () => {
  assert.equal(redactWith('登录失败：yq-2024 被拒绝', 'yq-2024'), `登录失败：${MASK} 被拒绝`)
  assert.equal(redactWith('两处 p@ss 与 p@ssword', ['p@ss', 'p@ssword']), `两处 ${MASK} 与 ${MASK}`)
  // 短于 3 个字符的值不按值替换：那会把普通文本打碎。所以错误信息必须根本不带密码。
  assert.equal(redactWith('ab 被拒绝', 'ab'), 'ab 被拒绝')
})

test('truncate: 截断必须留标记，不能被当成完整内容', () => {
  const cut = truncate('x'.repeat(30), 10)
  assert.ok(cut.startsWith('x'.repeat(10)))
  assert.ok(cut.includes('字符已截断'))
  assert.equal(truncate('short', 10), 'short')
})
