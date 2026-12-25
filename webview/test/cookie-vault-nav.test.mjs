/**
 * 导航前写回的回归（0.16.1）：账本是一罐、按 cookie 自己的 domain 匹配。
 *
 * 旧版按"账本分组 url 的 host"挑整组：组 url 是 chat.deepseek.com 时，打开 github.com 一条 cookie
 * 都不会写（真机：重启后 GitHub / 某站点掉登录）。这里用假 deps 走 `restoreCookiesBeforeNavigate`，
 * 断言 github 的 cookie 被写、其它域的不写，且 origin 保留端口。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { domainMatches, hostOfUrl } from '../src/cookie-vault-jar.js'
import { installNavHooks, restoreCookiesBeforeNavigate } from '../src/cookie-vault-nav.js'

function installWith(vault, liveTargets, sent) {
  installNavHooks({
    enabled: () => true,
    findPort: async () => ({ port: 1, source: 'test' }),
    listTargets: async () => liveTargets,
    forEachTarget: async ({ targets, run }) => {
      const cdp = {
        async send(method, params) {
          if (method === 'Network.setCookie') { sent.push(params); return { success: true } }
          return {}
        },
      }
      for (const target of targets) await run({ targetId: target.id || 't', sessionId: 's', cdp, url: target.url })
      return []
    },
    readVault: async () => ({ cookies: vault, targets: [] }),
    hostOf: hostOfUrl,
    domainMatches,
    sendTimeoutMs: 1000,
    exportTimeoutMs: 10000,
    markRestored: () => {},
    setReason: () => {},
  })
}

const jar = [
  { name: 'user_session', value: 'v', domain: 'github.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
  { name: 'logged_in', value: 'yes', domain: '.github.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
  { name: 'JSESSIONID', value: 'a', domain: 'hub.example.com', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
  { name: 'expired', value: 'x', domain: '.github.com', path: '/', expires: 1, httpOnly: true, secure: true, sameSite: 'Lax' },
]

test('导航前写回：不管账本分组 url 是谁，github.com 的 cookie 都会写给 github 页', async () => {
  const sent = []
  installWith(jar, [{ id: 'a', url: 'https://chat.deepseek.com/' }, { id: 'b', url: 'https://github.com/login' }], sent)
  const out = await restoreCookiesBeforeNavigate({ url: 'https://github.com/login' })
  assert.equal(out.written, 2)
  assert.deepEqual(sent.map((p) => p.name).sort(), ['logged_in', 'user_session'])
  for (const p of sent) {
    assert.equal(p.url, 'https://github.com')
    assert.equal(p.domain.includes('github.com'), true)
  }
  // 写到的是同 host 的那个目标（b），不是随便借一个
  assert.equal(sent.length, 2)
})

test('导航前写回：OA 的 origin 保留端口 :1021', async () => {
  const sent = []
  installWith(jar, [{ id: 'a', url: 'https://github.com/' }], sent)
  const out = await restoreCookiesBeforeNavigate({ url: 'http://hub.example.com:1021/wui/index.html' })
  assert.equal(out.written, 1)
  assert.equal(sent[0].name, 'JSESSIONID')
  assert.equal(sent[0].url, 'http://hub.example.com:1021')
})

test('导航前写回：host-only cookie 不写给子域；过期的 cookie 不写', async () => {
  const sent = []
  installWith(jar, [{ id: 'a', url: 'https://github.com/' }], sent)
  const out = await restoreCookiesBeforeNavigate({ url: 'https://api.github.com/' })
  assert.equal(out.written, 1)
  assert.deepEqual(sent.map((p) => p.name), ['logged_in'])
})

test('导航前写回：账本里没有这个 host 的 cookie 时如实说，不写', async () => {
  const sent = []
  installWith(jar, [{ id: 'a', url: 'https://github.com/' }], sent)
  const out = await restoreCookiesBeforeNavigate({ url: 'https://example.org/' })
  assert.equal(out.written, 0)
  assert.equal(sent.length, 0)
  assert.match(out.reason, /没有 example\.org 的 cookie/)
})
