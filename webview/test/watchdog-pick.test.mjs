/**
 * 看门狗"当前这一页用哪个站点登录"的纯逻辑回归（0.16.0 从 `login-watchdog.js` 拆到 `watchdog-pick.js`）。
 *
 * 核心纪律：**同 host 多条、又分不清最近用的是哪个 → 不猜**（接错账户比"这次没自动登录"危险）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { parseUrl, pickSite } from '../src/watchdog-pick.js'

const A = { name: 'gh-work', url: 'https://github.com/login' }
const B = { name: 'gh-personal', url: 'https://github.com/login' }
const OA = { name: 'oa', url: 'http://oa.example.com:1021' }

test('parseUrl：只认 http/https', () => {
  assert.deepEqual(parseUrl('about:blank'), null)
  assert.deepEqual(parseUrl('not a url'), null)
  assert.equal(parseUrl('https://github.com/login').host, 'github.com')
})

test('pickSite：同 host 只有一条 → 直接用', () => {
  const got = pickSite([OA, A], [], 'https://github.com/sessions/two-factor')
  assert.equal(got.site.name, 'gh-work')
})

test('pickSite：host 不在站点段 → 没有候选，不打搅', () => {
  const got = pickSite([OA], [], 'https://example.org/')
  assert.equal(got.site, null)
  assert.equal(got.candidates, 0)
})

test('pickSite：同 host 多条且没有历史 → 不猜', () => {
  const got = pickSite([A, B], [], 'https://github.com/login')
  assert.equal(got.site, null)
  assert.match(got.reason, /不猜/)
})

test('pickSite：同 host 多条时按最近访问历史选', () => {
  const history = [
    { url: 'https://github.com/login' },
    { url: 'https://github.com/login' },
  ]
  // 历史里两条 url 完全相同、没有可区分信息 → 仍然不猜
  const tie = pickSite([A, B], history, 'https://github.com/login')
  assert.equal(tie.site, null)
})
