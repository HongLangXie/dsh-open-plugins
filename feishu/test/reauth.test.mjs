/**
 * Re-authorization recovery for the Feishu tab (offline: fake fetch, temp home).
 *
 * The 2026-12-22 failure: the stored session still existed, but its refresh_token
 * had expired (Feishu issues a 7-day refresh_token; the last successful refresh
 * was 2026-12-11). `status()` used to answer `configured: true` because a session
 * file existed, so the tab rendered the workspace with "未登录" and errors and
 * never offered 「去授权」. These tests pin the new classification:
 *
 *   - Feishu's own rejection (20037 / 20064 / no refresh token / 4xx) => reauth;
 *   - a network blip or 5xx => still configured, retryable error;
 *   - the tab and the `feishu_auth` tool share one service instance per dshHome.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { needsReauth } from '../src/auth.js'
import { createPanelService } from '../src/panel-service.js'
import { sharedPanelService } from '../src/panel-shared.js'
import { sessionPath, writeSettings } from '../src/settings.js'

const NOW = Date.now()
const SECRET = 'app-secret-abcdef123456'

async function withHome(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-reauth-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, async json() { return body } }
}

async function seedSession(home, session) {
  await mkdir(path.join(home, 'feishu'), { recursive: true })
  await writeFile(sessionPath(home), `${JSON.stringify(session, null, 2)}\n`, 'utf8')
}

function ctxWithSecret(secret = SECRET) {
  return {
    get(name) {
      if (name !== 'credentials') return undefined
      return {
        async readRecord(key) {
          if (key !== 'feishu/app-secret') throw new Error('not found')
          return { kind: 'api-key', key: secret }
        },
      }
    },
  }
}

test('needsReauth：飞书数字错误码 / 无 refresh_token / 写回失败算需要重新授权；网络与 5xx 不算', () => {
  assert.equal(needsReauth({ code: 'token-expired', upstreamCode: 20037 }), true)
  assert.equal(needsReauth({ code: 'token-expired', upstreamCode: 20064 }), true)
  assert.equal(needsReauth({ code: 'token-expired', upstreamCode: 'oauth-no-refresh-token' }), true)
  assert.equal(needsReauth({ code: 'token-expired', upstreamCode: 'oauth-empty-token' }), true)
  assert.equal(needsReauth({ code: 'token-expired', upstreamCode: 'oauth-http-400' }), true)
  assert.equal(needsReauth({ code: 'token-expired', upstreamCode: 'oauth-network' }), false)
  assert.equal(needsReauth({ code: 'token-expired', upstreamCode: 'oauth-http-500' }), false)
  assert.equal(needsReauth({ code: 'no-session' }), true)
  assert.equal(needsReauth({ code: 'session-write-failed' }), true)
  assert.equal(needsReauth({ code: 'session-unreadable' }), true)
  assert.equal(needsReauth({ code: 'not-configured' }), false)
  assert.equal(needsReauth(null), false)
})

test('status：refresh_token 过期（20037）→ configured=false + reauthRequired=true，页签显示重新授权卡片', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_dead' })
    await seedSession(home, {
      accessToken: 'u-at-dead', refreshToken: 'ur-rt-dead', expiresAt: NOW - 1000, scope: 'drive:drive',
    })
    const calls = []
    const fetchImpl = async (url) => {
      calls.push(String(url))
      return jsonResponse(400, { code: 20037, msg: 'refresh token expired' })
    }
    const service = createPanelService({ ctx: ctxWithSecret(), dshHome: home, fetchImpl })
    const out = await service.status()
    assert.equal(out.configured, false)
    assert.equal(out.reauthRequired, true)
    assert.match(out.error, /20037/)
    assert.match(out.error, /需要重新授权/)
    assert.equal(calls.length, 1, '只打一次令牌接口，不再继续打 user_info / listFiles')
    assert.ok(!JSON.stringify(out).includes('ur-rt-dead'), 'refresh_token 不进返回值')
    assert.ok(!JSON.stringify(out).includes(SECRET), 'app secret 不进返回值')
  })
})

test('status：网络错误不算授权失效（仍 configured=true，可重试）', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_net' })
    await seedSession(home, {
      accessToken: 'u-at-old', refreshToken: 'ur-rt-old', expiresAt: NOW - 1000, scope: 'drive:drive',
    })
    const fetchImpl = async () => { throw new Error('connect ECONNREFUSED') }
    const service = createPanelService({ ctx: ctxWithSecret(), dshHome: home, fetchImpl })
    const out = await service.status()
    assert.equal(out.configured, true)
    assert.equal(out.reauthRequired, false)
    assert.match(out.error, /令牌刷新失败/)
  })
})

test('sharedPanelService：同一 dshHome 返回同一个实例（工具与页签共用授权尝试）', () => {
  const a = sharedPanelService({ dshHome: 'D:/tmp/feishu-shared-test-a' })
  const b = sharedPanelService({ dshHome: 'D:/tmp/feishu-shared-test-a' })
  const c = sharedPanelService({ dshHome: 'D:/tmp/feishu-shared-test-b' })
  assert.equal(a, b)
  assert.notEqual(a, c)
})
