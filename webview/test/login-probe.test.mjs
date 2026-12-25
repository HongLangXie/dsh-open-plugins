/**
 * 登录页**分类**的纯逻辑回归：给 `classifyLoginState` 喂各种扫描结果，看它归成哪一类。
 *
 * 为什么这么测：这段分类决定"下一步做什么"（填密码 / 只填账号等人 / 自己算验证码 / 提示扫码）。
 * 归错的表现是"明明要验证码，它却一路点登录最后报失败"，人看不出原因。喂固定输入最省事也最准。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { buildLoginStateCode, classifyLoginState, detectLoginError } from '../src/login-probe.js'
import { buildPageScript } from '../src/page-scripts.js'

/** 造一份最小的扫描结果（只写关心的字段）。 */
function state(patch = {}) {
  return {
    url: 'https://example.com/login',
    title: '登录',
    docs: 1,
    password: { visible: 0, all: 0, selectors: [] },
    username: { visible: 0, selectors: [] },
    captcha: { found: false, signals: [], inputFilled: false, selector: '' },
    otp: { found: false, signals: [], selector: '' },
    qr: { found: false, signals: [] },
    remember: [],
    next: { found: false, selector: '', text: '' },
    submit: { found: false, selector: '', text: '' },
    text: '',
    ...patch,
  }
}

test('classify：标准表单', () => {
  const got = classifyLoginState(state({ password: { visible: 1, all: 1, selectors: ['#pwd'] }, username: { visible: 1, selectors: ['#user'] } }))
  assert.equal(got.kind, 'form')
  assert.equal(got.needsHuman, '')
  assert.match(got.why, /密码框/)
})

test('classify：有密码框 + 验证码 → captcha（要人过验证码，不许自己提交）', () => {
  const got = classifyLoginState(state({
    password: { visible: 1, all: 1, selectors: ['#pwd'] },
    captcha: { found: true, signals: ['输入框 [name="captcha"]'], inputFilled: false, selector: '[name="captcha"]' },
  }))
  assert.equal(got.kind, 'captcha')
  assert.equal(got.needsHuman, 'captcha')
  assert.match(got.why, /验证码/)
})

test('classify：没有密码框但页面在要二次验证码 → otp', () => {
  const got = classifyLoginState(state({ otp: { found: true, signals: ['输入框 #otp'], selector: '#otp' } }))
  assert.equal(got.kind, 'otp')
  assert.equal(got.needsHuman, 'otp')
})

test('classify：只有账号框 → username-only（两步登录第一步）', () => {
  const got = classifyLoginState(state({ username: { visible: 1, selectors: ['#loginid'] } }))
  assert.equal(got.kind, 'username-only')
  assert.equal(got.needsHuman, 'two-step')
})

test('classify：页面上什么都没有 → none（已登录 / 不需要登录）', () => {
  assert.equal(classifyLoginState(state()).kind, 'none')
  assert.equal(classifyLoginState(null).kind, 'unknown')
})

test('classify：扫码页优先于账号框（有些扫码页也放了个搜索框）', () => {
  const got = classifyLoginState(state({
    qr: { found: true, signals: ['元素 img.qrcode'] },
    username: { visible: 1, selectors: ['input[type="text"]'] },
  }))
  assert.equal(got.kind, 'qr')
  assert.equal(got.needsHuman, 'qr')
})

test('detectLoginError：认得出常见的失败措辞，认不出就回空串', () => {
  assert.match(detectLoginError('密码错误，请重试'), /密码不对/)
  assert.match(detectLoginError('账号或密码不正确'), /账号或密码/)
  assert.match(detectLoginError('验证码已过期'), /验证码/)
  assert.match(detectLoginError('Incorrect username or password.'), /账号或密码/)
  assert.match(detectLoginError('尝试次数过多，请稍后再试'), /次数过多/)
  assert.equal(detectLoginError('欢迎回来，请在这里登录'), '')
  assert.equal(detectLoginError(''), '')
})

test('页面脚本：拼出来的代码是合法 JS（能被 new Function 编译）', () => {
  const codes = [
    buildLoginStateCode({}),
    buildPageScript('snapshot', {}),
    buildPageScript('click', { selector: '#submit' }),
    buildPageScript('type', { selector: '#user', text: 'abc' }),
    buildPageScript('text', { offset: 0, limit: 100 }),
    buildPageScript('press', { key: 'Enter' }),
  ]
  for (const code of codes) {
    assert.equal(typeof code, 'string')
    assert.ok(code.length > 20)
    assert.doesNotThrow(() => new Function(code), `编译失败：${code.slice(0, 80)}`)
  }
  assert.equal(buildPageScript('open', {}), null)
})

test('页面脚本：click / type 带上了跨 iframe 的 docs() 与 find()', () => {
  const click = buildPageScript('click', { selector: '#submit' })
  assert.match(click, /function docs\(\)/)
  assert.match(click, /function find\(sel,ref\)/)
  assert.match(click, /contentDocument/)
})
