/**
 * Cookie input: what the user pastes, and what we make of it.
 *
 * The point of these tests is the boundary: a header string, a JSON object, a
 * JSON string and a `Cookie:`-prefixed paste all have to end up in the same
 * canonical form, and a paste without `YNOTE_CSTK` has to fail **without ever
 * echoing a secret** into the message.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CookieError, HOW_TO_GET_COOKIE, cstkOf, loginOf, parseCookieInput,
} from '../src/cookie.js'
import { CSTK, LOGIN, SESS } from './helpers.mjs'

test('解析 "k=v; k=v"：CSTK 排到最前，登录名百分号解码', () => {
  const parsed = parseCookieInput(`YNOTE_SESS=${SESS}; YNOTE_LOGIN=${LOGIN}; YNOTE_CSTK=${CSTK}`)
  assert.equal(parsed.cstk, CSTK)
  assert.equal(parsed.login, 'me@example.com')
  assert.equal(parsed.cookie, `YNOTE_CSTK=${CSTK}; YNOTE_LOGIN=${LOGIN}; YNOTE_SESS=${SESS}`)
  assert.deepEqual(parsed.names, ['YNOTE_CSTK', 'YNOTE_LOGIN', 'YNOTE_SESS'])
})

test('解析 JSON：对象与字符串都接受', () => {
  const fromObject = parseCookieInput({ YNOTE_CSTK: CSTK, YNOTE_SESS: SESS })
  assert.equal(fromObject.cstk, CSTK)
  const fromText = parseCookieInput(JSON.stringify({ YNOTE_CSTK: CSTK, YNOTE_LOGIN: LOGIN }))
  assert.equal(fromText.login, 'me@example.com')
  assert.equal(fromText.cookie, `YNOTE_CSTK=${CSTK}; YNOTE_LOGIN=${LOGIN}`)
})

test('容忍 "Cookie:" 前缀、换行分隔与引号包裹的值', () => {
  const parsed = parseCookieInput(`Cookie: YNOTE_CSTK="${CSTK}"\nYNOTE_SESS=${SESS}`)
  assert.equal(parsed.cstk, CSTK)
  assert.equal(parsed.cookies.YNOTE_SESS, SESS)
})

test('值里带 "=" 时只按第一个 "=" 切分', () => {
  const parsed = parseCookieInput('YNOTE_CSTK=ab=cd==')
  assert.equal(parsed.cstk, 'ab=cd==')
  assert.equal(parsed.cookie, 'YNOTE_CSTK=ab=cd==')
})

test('同名出现两次时保留最后一个值（与浏览器一致）', () => {
  const parsed = parseCookieInput(`YNOTE_CSTK=old-value-here; YNOTE_CSTK=${CSTK}`)
  assert.equal(parsed.cstk, CSTK)
})

test('缺 YNOTE_CSTK：报错说清去哪取，且报错里不出现任何 cookie 值', () => {
  const secretSess = 'SESS-super-secret-session-value'
  const secretLogin = 'me%40example.com'
  let caught
  try {
    parseCookieInput(`YNOTE_SESS=${secretSess}; YNOTE_LOGIN=${secretLogin}`)
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof CookieError, '应当是 CookieError')
  assert.match(caught.message, /YNOTE_CSTK/)
  assert.match(caught.message, /F12/)
  assert.ok(!caught.message.includes(secretSess), '错误信息里不许出现 cookie 值')
  assert.ok(!caught.message.includes(secretLogin), '错误信息里不许出现登录值')
  assert.ok(caught.message.includes(HOW_TO_GET_COOKIE.slice(0, 10)))
})

test('空输入走同一个错误，而不是 TypeError', () => {
  assert.throws(() => parseCookieInput(''), CookieError)
  assert.throws(() => parseCookieInput(null), CookieError)
  assert.throws(() => parseCookieInput({}), CookieError)
})

test('loginOf / cstkOf：坏串返回空字符串而不是抛错', () => {
  assert.equal(loginOf(''), '')
  assert.equal(loginOf('随便一串中文'), '')
  assert.equal(loginOf(`YNOTE_CSTK=${CSTK}; YNOTE_LOGIN=${LOGIN}`), 'me@example.com')
  assert.equal(cstkOf(`YNOTE_CSTK=${CSTK}`), CSTK)
  assert.equal(cstkOf('YNOTE_SESS=only-session'), '')
})

test('百分号序列坏掉时原样返回，不抛 URIError', () => {
  const parsed = parseCookieInput('YNOTE_CSTK=' + CSTK + '; YNOTE_LOGIN=%E4%B8')
  assert.equal(parsed.login, '%E4%B8')
})
