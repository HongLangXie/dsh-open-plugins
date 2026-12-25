/**
 * cookie 仓库「整罐」纯逻辑回归（0.16.1）。
 *
 * 对应 2026-12-23 真机事故的三条：
 *   1. 账本只有一个罐，写回按 cookie 自己的 domain 匹配（不再按"导出那一刻哪个标签页活着"分组挑）；
 *   2. 导出是增量合并：实时罐没有的域名（重启后还没访问的站）保留旧值；
 *   3. 登录页上的域名（实时值不可信）保留旧值；旧账本 targets[] 读时合并成一罐。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  cookieExpired,
  cookieKey,
  cookiesForHost,
  domainMatches,
  hostOfUrl,
  mergeExport,
  pickCookie,
  unifyVault,
} from '../src/cookie-vault-jar.js'

/** 造一条固定八字段的 cookie。 */
function cookie(patch = {}) {
  return {
    name: 'sid', value: 'v1', domain: 'github.com', path: '/',
    expires: -1, httpOnly: true, secure: true, sameSite: 'Lax', ...patch,
  }
}

test('domainMatches / hostOfUrl：点前缀覆盖子域、不覆盖同名后缀', () => {
  assert.equal(domainMatches('.example.com', 'example.com'), true)
  assert.equal(domainMatches('.example.com', 'a.example.com'), true)
  assert.equal(domainMatches('.example.com', 'notexample.com'), false)
  assert.equal(domainMatches('github.com', 'github.com'), true)
  assert.equal(domainMatches('', 'github.com'), false)
  assert.equal(hostOfUrl('http://hub.example.com:1021/wui/index.html'), 'hub.example.com')
  assert.equal(hostOfUrl('about:blank'), '')
  assert.equal(hostOfUrl('not a url'), '')
})

test('unifyVault：旧账本 targets[] 合并成一罐并按 名称+domain+path 去重', () => {
  const old = {
    targets: [
      { targetId: 'a', url: 'https://chat.deepseek.com/', cookies: [cookie({ name: 'ds', domain: 'chat.deepseek.com', path: '/' })] },
      { targetId: 'b', url: 'https://github.com/', cookies: [cookie({ name: 'user_session', value: 'x', domain: 'github.com' }), cookie({ name: 'ds', domain: 'chat.deepseek.com', path: '/' })] },
    ],
  }
  const jar = unifyVault(old)
  assert.equal(jar.length, 2)
  assert.deepEqual(jar.map((c) => c.name).sort(), ['ds', 'user_session'])
  // 新账本直接就是 cookies[]
  assert.equal(unifyVault({ cookies: [cookie()] }).length, 1)
  assert.equal(unifyVault(null).length, 0)
})

test('mergeExport：实时罐里没有的域名保留旧值（重启后还没访问的站不会丢）', () => {
  const previous = [
    cookie({ name: '_demo_session', value: 'login', domain: '.shop.example.com' }),
    cookie({ name: 'user_session', value: 'old', domain: 'github.com' }),
  ]
  const live = [cookie({ name: '_octo', value: 'fresh', domain: '.github.com', httpOnly: false })]
  const merged = mergeExport({ live, previous, now: 1_700_000_000_000 })
  const names = merged.map((c) => c.name).sort()
  assert.deepEqual(names, ['_demo_session', '_octo'])
  // github 的旧 user_session 被实时罐顶掉（实时罐里有 github 域名的 cookie = 这一站以实时为准）
  assert.equal(merged.some((c) => c.name === 'user_session'), false)
})

test('mergeExport：登录页上的域名保留旧值（不会被登录页那一套顶掉）', () => {
  const previous = [cookie({ name: 'JSESSIONID', value: 'good', domain: 'hub.example.com', httpOnly: true })]
  const live = [
    cookie({ name: 'JSESSIONID', value: 'login-page-guest', domain: 'hub.example.com', httpOnly: true }),
    cookie({ name: 'ds_session_id', value: 'keep', domain: 'chat.deepseek.com' }),
  ]
  const merged = mergeExport({ live, previous, skipHosts: ['hub.example.com'], now: 1_700_000_000_000 })
  const oa = merged.filter((c) => c.domain === 'hub.example.com')
  assert.equal(oa.length, 1)
  assert.equal(oa[0].value, 'good')
  assert.equal(merged.some((c) => c.name === 'ds_session_id'), true)
})

test('mergeExport：实时罐有新值时用新值替换旧值（同一 名称+domain+path）', () => {
  const previous = [cookie({ name: 'user_session', value: 'old', domain: 'github.com' })]
  const live = [cookie({ name: 'user_session', value: 'new', domain: 'github.com' })]
  const merged = mergeExport({ live, previous, now: 1_700_000_000_000 })
  assert.equal(merged.length, 1)
  assert.equal(merged[0].value, 'new')
})

test('mergeExport：过期的旧 cookie 不保留；会话 cookie 保留', () => {
  const now = 1_700_000_000_000
  const previous = [
    cookie({ name: 'expired', domain: '.shop.example.com', expires: now / 1000 - 1 }),
    cookie({ name: 'session', domain: '.shop.example.com', expires: -1 }),
  ]
  const merged = mergeExport({ live: [], previous, now })
  assert.deepEqual(merged.map((c) => c.name), ['session'])
})

test('cookiesForHost：按 cookie 自己的 domain 匹配、过滤过期；host 不看端口', () => {
  const now = 1_700_000_000_000
  const jar = [
    cookie({ name: 'oa', domain: 'hub.example.com' }),
    cookie({ name: 'gh', domain: '.github.com' }),
    cookie({ name: 'other', domain: 'github.com' }),
    cookie({ name: 'expired', domain: '.github.com', expires: now / 1000 - 1 }),
  ]
  assert.deepEqual(cookiesForHost(jar, 'hub.example.com', now).map((c) => c.name), ['oa'])
  assert.deepEqual(cookiesForHost(jar, 'github.com', now).map((c) => c.name).sort(), ['gh', 'other'])
  assert.deepEqual(cookiesForHost(jar, 'api.github.com', now).map((c) => c.name), ['gh'])
  assert.equal(cookiesForHost(jar, 'example.org', now).length, 0)
  assert.equal(cookieExpired(cookie({ expires: now / 1000 - 1 }), now), true)
  assert.equal(cookieExpired(cookie({ expires: -1 }), now), false)
})

test('cookieKey / pickCookie：只保留八字段，键不因字段顺序变化', () => {
  const picked = pickCookie({ name: 'a', value: 'b', domain: 'x.com', path: '/', expires: 1, httpOnly: true, secure: false, sameSite: 'Lax', partitionKey: { topLevelSite: 'https://x.com' }, size: 9 })
  assert.equal(Object.keys(picked).length, 8)
  assert.equal(picked.partitionKey, undefined)
  assert.equal(cookieKey(picked), cookieKey({ ...picked, size: 100 }))
})
