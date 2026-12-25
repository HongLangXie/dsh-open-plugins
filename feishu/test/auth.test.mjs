/**
 * OAuth invariants, all offline (every call takes a fake `fetchImpl` and a frozen
 * `now`). The point is not "the request is shaped right" but four rules:
 *
 *   1. authorisation goes through the **v2** endpoint, with a space-separated scope
 *      list that is percent-encoded (the v1 page silently issues a token with only
 *      `auth:user.id:read` - the trap that cost four round trips);
 *   2. a refresh **rotates** the refresh token, and the new value is written back
 *      atomically inside the same `getAccessToken()` call;
 *   3. a failed refresh throws `token-expired` saying 需要重新授权 and leaves the
 *      stored session byte-identical - it never quietly keeps using the dead token;
 *   4. no token or app secret ever appears in an error message.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  AUTHORIZE_ENDPOINT, DEFAULT_SCOPES, TOKEN_ENDPOINT, buildAuthorizeUrl, exchangeCode,
  getAccessToken, readSession, redirectUri, refreshSession, writeSession,
} from '../src/auth.js'
import { sessionPath, writeSettings } from '../src/settings.js'

const NOW = 1_700_000_000_000
const SECRET = 'app-secret-abcdef123456'
const STATE = 'st-0123456789'
const CODE = 'auth-code-1'
const OLD_RT = 'ur-rt-old-secret-value'
const NEW_RT = 'ur-rt-new-secret-value'
const CALLBACK = 'http://127.0.0.1:8765/feishu/callback'

/** Run `fn` against a fresh temp dir, removed afterwards whatever happens. */
async function withHome(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-auth-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Minimal `Response` stand-in: only `status` and `json()` are ever used. */
function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, async json() { return body } }
}

/** Write a session file the way the process would have left it. */
async function seedSession(home, session) {
  await mkdir(path.join(home, 'feishu'), { recursive: true })
  await writeFile(sessionPath(home), `${JSON.stringify(session, null, 2)}\n`, 'utf8')
}

/** A token payload shaped like the v2 endpoint's success body. */
function tokenBody({ accessToken, refreshToken, expiresIn = 7200, scope = 'drive:drive' }) {
  return {
    code: 0,
    msg: 'success',
    data: {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: expiresIn,
      refresh_token_expires_in: 604_800,
      scope,
    },
  }
}

test('buildAuthorizeUrl：走 v2 端点，scope 空格分隔且已编码，不用 + 号', () => {
  const url = buildAuthorizeUrl({
    appId: 'cli_abc123',
    redirectUri: CALLBACK,
    state: STATE,
    scopes: ['drive:drive', 'wiki:wiki'],
  })
  assert.ok(url.startsWith(`${AUTHORIZE_ENDPOINT}?`), '必须是 v2 授权端点')
  assert.ok(!url.includes('/authen/v1/index'), 'v1 index 页是踩过的坑，不许出现')

  const parsed = new URL(url)
  assert.equal(parsed.searchParams.get('client_id'), 'cli_abc123')
  assert.equal(parsed.searchParams.get('redirect_uri'), CALLBACK)
  assert.equal(parsed.searchParams.get('response_type'), 'code')
  assert.equal(parsed.searchParams.get('state'), STATE)
  assert.equal(parsed.searchParams.get('scope'), 'drive:drive wiki:wiki', '解码回来是空格分隔')

  assert.ok(url.includes('scope=drive%3Adrive%20wiki%3Awiki'), 'scope 用 %20 连接，冒号也编码')
  assert.ok(url.includes('redirect_uri=http%3A%2F%2F127.0.0.1%3A8765%2Ffeishu%2Fcallback'), 'redirect_uri 已编码')
  assert.ok(!url.includes('+'), 'URLSearchParams 会写成 + 号，这里不许用')
  assert.ok(!url.includes('secret'), '授权 URL 里不可能有 app secret')
})

test('buildAuthorizeUrl：不传 scopes 时用那 10 条默认清单；缺 appId 直接抛错', () => {
  const url = buildAuthorizeUrl({ appId: 'cli_x', redirectUri: redirectUri(8765) })
  assert.equal(new URL(url).searchParams.get('scope'), [...DEFAULT_SCOPES].join(' '))
  assert.equal(new URL(url).searchParams.get('state'), '', '没给 state 就是空，不是 undefined')
  assert.throws(() => buildAuthorizeUrl({ redirectUri: CALLBACK }), /appId 不能为空/)
  assert.throws(() => buildAuthorizeUrl({ appId: 'cli_x' }), /redirectUri 不能为空/)
})

test('redirectUri(port)：回环地址与回调节点固定', () => {
  assert.equal(redirectUri(8765), CALLBACK)
  assert.equal(redirectUri('9000'), 'http://127.0.0.1:9000/feishu/callback')
  assert.throws(() => redirectUri(0), /redirectPort 不合法/)
  assert.throws(() => redirectUri(70000), /redirectPort 不合法/)
  assert.throws(() => redirectUri('abc'), /redirectPort 不合法/)
})

test('exchangeCode：POST JSON 到 v2 令牌端点，解析出三个字段，raw 已脱敏', async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return jsonResponse(200, tokenBody({ accessToken: 'u-at-1', refreshToken: 'ur-rt-1', scope: 'drive:drive' }))
  }
  const result = await exchangeCode({
    appId: 'cli_abc123', appSecret: SECRET, code: CODE, redirectUri: CALLBACK,
    fetchImpl, now: NOW,
  })

  assert.equal(seen.url, TOKEN_ENDPOINT)
  assert.equal(seen.init.method, 'POST')
  assert.match(seen.init.headers['content-type'], /application\/json/)
  const body = JSON.parse(seen.init.body)
  assert.equal(body.grant_type, 'authorization_code')
  assert.equal(body.client_id, 'cli_abc123')
  assert.equal(body.client_secret, SECRET)
  assert.equal(body.code, CODE)
  assert.equal(body.redirect_uri, CALLBACK)

  assert.equal(result.ok, true)
  assert.equal(result.accessToken, 'u-at-1')
  assert.equal(result.refreshToken, 'ur-rt-1')
  assert.equal(result.expiresAt, NOW + 7200 * 1000)
  assert.equal(result.scope, 'drive:drive')
  assert.equal(result.mustPersistRefreshToken, true)
  assert.match(result.note, /refresh_token/)

  const rawText = JSON.stringify(result.raw)
  assert.ok(!rawText.includes('u-at-1'), 'raw 里不许有 access_token 原文')
  assert.ok(!rawText.includes('ur-rt-1'), 'raw 里不许有 refresh_token 原文')
  assert.match(result.raw.data.access_token, /已隐去 6 字符/, '留长度便于排查')
  assert.equal(result.raw.data.token_type, 'Bearer', 'token_type 不是秘密，保留')
  assert.equal(result.raw.data.refresh_token_expires_in, 604_800, '过期秒数是数字，不该被隐去')
})

test('exchangeCode：失败抛带 code 的错误（oauth-20029），消息里没有密钥与授权码原文', async () => {
  const fetchImpl = async () => jsonResponse(400, {
    code: 20029,
    msg: `redirect_uri 请求不合法（client_secret=${SECRET}，code=${CODE}）`,
  })
  await assert.rejects(
    () => exchangeCode({
      appId: 'cli_abc123', appSecret: SECRET, code: CODE, redirectUri: CALLBACK, fetchImpl, now: NOW,
    }),
    (error) => {
      assert.equal(error.code, 'oauth-20029', '错误码要带出来，调用方据此判断')
      assert.match(error.message, /飞书令牌接口返回失败/)
      assert.match(error.message, /20029/)
      assert.ok(!error.message.includes(SECRET), 'app secret 不许出现在错误消息里')
      assert.ok(!error.message.includes(CODE), '授权码同样不许出现')
      assert.ok(!JSON.stringify(error.message).includes('ur-rt'), '更不许出现任何令牌')
      return true
    },
  )
})

test('exchangeCode：appSecret / code 为空时，在发请求之前就拒绝', async () => {
  let called = 0
  const fetchImpl = async () => { called += 1; return jsonResponse(200, tokenBody({ accessToken: 'a', refreshToken: 'b' })) }
  await assert.rejects(
    () => exchangeCode({ appId: 'cli_x', appSecret: '   ', code: CODE, redirectUri: CALLBACK, fetchImpl }),
    /appSecret 不能为空/,
  )
  await assert.rejects(
    () => exchangeCode({ appId: 'cli_x', appSecret: SECRET, code: '', redirectUri: CALLBACK, fetchImpl }),
    /code 不能为空/,
  )
  assert.equal(called, 0, '参数不全时不许发请求')
})

test('refreshSession：提醒调用方把新 refresh_token 存回去', async () => {
  const fetchImpl = async () => jsonResponse(200, tokenBody({ accessToken: 'u-at-2', refreshToken: NEW_RT }))
  const result = await refreshSession({
    appId: 'cli_abc123', appSecret: SECRET, refreshToken: OLD_RT, fetchImpl, now: NOW,
  })
  assert.equal(result.refreshToken, NEW_RT)
  assert.equal(result.mustPersistRefreshToken, true)
  assert.match(result.note, /原子写回/)
  assert.ok(!JSON.stringify(result.raw).includes(NEW_RT))
})

test('getAccessToken：缓存没过期就直接用，一个请求都不发、文件一个字节都不动', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_cached' })
    await seedSession(home, {
      accessToken: 'u-at-cached', refreshToken: OLD_RT, expiresAt: NOW + 3600_000, scope: 'drive:drive',
    })
    const before = await readFile(sessionPath(home), 'utf8')
    let called = 0
    const out = await getAccessToken({
      dshHome: home, appSecret: SECRET, now: NOW,
      fetchImpl: async () => { called += 1; throw new Error('不该发请求') },
    })
    assert.equal(out.accessToken, 'u-at-cached')
    assert.equal(out.refreshed, false)
    assert.equal(called, 0)
    assert.equal(await readFile(sessionPath(home), 'utf8'), before, '未过期的会话不许被改写')
  })
})

test('getAccessToken：剩余 121 秒不算过期（不刷新）', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_margin' })
    await seedSession(home, {
      accessToken: 'u-at-121', refreshToken: OLD_RT, expiresAt: NOW + 121_000, scope: 'drive:drive',
    })
    let called = 0
    const out = await getAccessToken({
      dshHome: home, appSecret: SECRET, now: NOW,
      fetchImpl: async () => { called += 1; throw new Error('不该发请求') },
    })
    assert.equal(out.accessToken, 'u-at-121')
    assert.equal(out.refreshed, false)
    assert.equal(called, 0, '只差 121 秒还不算过期')
  })
})

test('getAccessToken：剩余 119 秒算过期（提前 120 秒刷新）', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_margin' })
    await seedSession(home, {
      accessToken: 'u-at-119', refreshToken: OLD_RT, expiresAt: NOW + 119_000, scope: 'drive:drive',
    })
    let called = 0
    const fetchImpl = async () => {
      called += 1
      return jsonResponse(200, tokenBody({ accessToken: 'u-at-fresh', refreshToken: NEW_RT }))
    }
    const out = await getAccessToken({ dshHome: home, appSecret: SECRET, now: NOW, fetchImpl })
    assert.equal(called, 1, '提前 120 秒就该刷新')
    assert.equal(out.refreshed, true)
    assert.equal(out.accessToken, 'u-at-fresh')
    assert.equal(JSON.parse(await readFile(sessionPath(home), 'utf8')).refreshToken, NEW_RT)
  })
})

test('getAccessToken：刷新会换发 refresh_token，并在同一次调用里原子写回（旧值消失）', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_rotate' })
    await seedSession(home, {
      accessToken: 'u-at-old', refreshToken: OLD_RT, expiresAt: NOW - 1000, scope: 'drive:drive',
    })
    let sent = null
    const fetchImpl = async (url, init) => {
      sent = { url, body: JSON.parse(init.body) }
      return jsonResponse(200, tokenBody({
        accessToken: 'u-at-new', refreshToken: NEW_RT, scope: 'drive:drive wiki:wiki',
      }))
    }
    const out = await getAccessToken({ dshHome: home, appSecret: SECRET, now: NOW, fetchImpl })

    assert.equal(sent.url, TOKEN_ENDPOINT)
    assert.equal(sent.body.grant_type, 'refresh_token')
    assert.equal(sent.body.client_id, 'cli_rotate')
    assert.equal(sent.body.client_secret, SECRET)
    assert.equal(sent.body.refresh_token, OLD_RT, '用旧的去换新的')

    assert.equal(out.refreshed, true)
    assert.equal(out.accessToken, 'u-at-new')

    const raw = await readFile(sessionPath(home), 'utf8')
    assert.ok(!raw.includes(OLD_RT), '旧的 refresh_token 必须从文件里消失（它已经失效）')
    const stored = JSON.parse(raw)
    assert.equal(stored.refreshToken, NEW_RT, '新的写回了')
    assert.equal(stored.accessToken, 'u-at-new')
    assert.equal(stored.expiresAt, NOW + 7200 * 1000)
    assert.equal(stored.scope, 'drive:drive wiki:wiki')
    assert.equal(stored.updatedAt, NOW)
    assert.deepEqual((await readdir(path.join(home, 'feishu'))).filter((n) => n.endsWith('.tmp')), [],
      '原子写不留临时文件')
  })
})

test('getAccessToken：刷新失败（400 / 20064）抛 token-expired，且不覆盖已存会话、不泄露令牌', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_dead' })
    await seedSession(home, {
      accessToken: 'u-at-dead', refreshToken: OLD_RT, expiresAt: NOW - 1000, scope: 'drive:drive',
    })
    const before = await readFile(sessionPath(home), 'utf8')
    const fetchImpl = async () => jsonResponse(400, {
      code: 20064,
      msg: `refresh_token 已失效：${OLD_RT}`,
    })
    await assert.rejects(
      () => getAccessToken({ dshHome: home, appSecret: SECRET, now: NOW, fetchImpl }),
      (error) => {
        assert.equal(error.code, 'token-expired', '刷新失败归到"令牌过期"这一类')
        assert.match(error.message, /需要重新授权/)
        assert.match(error.message, /20064/)
        assert.ok(!error.message.includes(OLD_RT), 'refresh_token 原文不许进错误消息')
        assert.ok(!error.message.includes(SECRET), 'app secret 同样不许')
        assert.ok(!JSON.stringify(error.message).includes('u-at-dead'))
        assert.equal(error.upstreamCode, 20064)
        return true
      },
    )
    assert.equal(await readFile(sessionPath(home), 'utf8'), before, '刷新失败不许动已存会话')
  })
})

test('getAccessToken：新 refresh_token 写不回磁盘时抛 session-write-failed，绝不静默用旧值', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_ro' })
    await seedSession(home, {
      accessToken: 'u-at-old', refreshToken: OLD_RT, expiresAt: NOW - 1000, scope: 'drive:drive',
    })
    const before = await readFile(sessionPath(home), 'utf8')
    const fetchImpl = async () => jsonResponse(200, tokenBody({ accessToken: 'u-at-new', refreshToken: NEW_RT }))
    const writeSessionImpl = async () => {
      const failure = new Error('磁盘只读')
      failure.code = 'EACCES'
      throw failure
    }
    await assert.rejects(
      () => getAccessToken({ dshHome: home, appSecret: SECRET, now: NOW, fetchImpl, writeSessionImpl }),
      (error) => {
        assert.equal(error.code, 'session-write-failed')
        assert.match(error.message, /需要重新授权/)
        assert.match(error.message, /EACCES/)
        assert.ok(!error.message.includes(NEW_RT), '没写回的新令牌也不许进消息')
        assert.ok(!error.message.includes(OLD_RT))
        return true
      },
    )
    assert.equal(await readFile(sessionPath(home), 'utf8'), before, '写失败时磁盘必须停在原样')
  })
})

test('getAccessToken：没会话 / 没 appId / 没 appSecret / 没 refresh_token 各自说清楚', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_cfg' })
    await assert.rejects(
      () => getAccessToken({ dshHome: home, appSecret: SECRET, now: NOW, fetchImpl: async () => jsonResponse(200, {}) }),
      (error) => {
        assert.equal(error.code, 'no-session')
        assert.match(error.message, /需要重新授权/)
        assert.match(error.message, /v2 授权流程/)
        return true
      },
    )

    await seedSession(home, {
      accessToken: 'u-at-x', refreshToken: OLD_RT, expiresAt: NOW - 1000, scope: 'drive:drive',
    })
    await rm(path.join(home, 'feishu', 'settings.json'))
    await assert.rejects(
      () => getAccessToken({ dshHome: home, appSecret: SECRET, now: NOW, fetchImpl: async () => jsonResponse(200, {}) }),
      (error) => {
        assert.equal(error.code, 'not-configured')
        assert.match(error.message, /appId/)
        return true
      },
    )

    await writeSettings(home, { appId: 'cli_cfg' })
    await assert.rejects(
      () => getAccessToken({ dshHome: home, appSecret: '', now: NOW, fetchImpl: async () => jsonResponse(200, {}) }),
      (error) => {
        assert.equal(error.code, 'not-configured')
        assert.match(error.message, /appSecret/)
        assert.match(error.message, /feishu\/app-secret/, '说清楚它该从哪个键读')
        return true
      },
    )

    await seedSession(home, { accessToken: 'u-at-only', refreshToken: '', expiresAt: NOW - 1000, scope: '' })
    await assert.rejects(
      () => getAccessToken({ dshHome: home, appSecret: SECRET, now: NOW, fetchImpl: async () => jsonResponse(200, {}) }),
      (error) => {
        assert.equal(error.code, 'token-expired')
        assert.match(error.message, /需要重新授权/)
        assert.match(error.message, /offline_access/)
        return true
      },
    )
  })
})

test('readSession：文件缺失或坏 JSON 都当"没有会话"；写会话拒绝 clientSecret 与空会话', async () => {
  await withHome(async (home) => {
    assert.equal(await readSession(home), null, '文件不存在')

    await mkdir(path.join(home, 'feishu'), { recursive: true })
    await writeFile(sessionPath(home), '{ not json', 'utf8')
    assert.equal(await readSession(home), null, '坏 JSON 不抛，按没有会话处理')
    assert.equal(await readFile(sessionPath(home), 'utf8'), '{ not json', '坏文件不动')

    await assert.rejects(
      () => writeSession(home, { accessToken: 'u-at', refreshToken: OLD_RT, clientSecret: SECRET }),
      /不进会话文件/,
    )
    await assert.rejects(() => writeSession(home, { scope: 'drive:drive' }), /至少要有一个/)
    await assert.rejects(() => writeSession(home, {}), /至少要有一个/)
  })
})

test('writeSession / readSession：往返一致、丢掉多余字段、原子写不留临时文件', async () => {
  await withHome(async (home) => {
    const written = await writeSession(home, {
      accessToken: 'u-at-rt', refreshToken: OLD_RT, expiresAt: NOW + 1000, scope: 'drive:drive',
      updatedAt: NOW, extra: 'ignored',
    })
    assert.deepEqual(written, {
      accessToken: 'u-at-rt', refreshToken: OLD_RT, expiresAt: NOW + 1000, scope: 'drive:drive', updatedAt: NOW,
    })
    assert.deepEqual(await readSession(home), written)
    assert.deepEqual(await readdir(path.join(home, 'feishu')), ['session.json'])

    // 下划线写法也认（文件被人手改过时不该直接变砖）
    await writeFile(sessionPath(home), JSON.stringify({
      access_token: 'u-at-snake', refresh_token: NEW_RT, expires_at: NOW + 2000,
    }), 'utf8')
    assert.deepEqual(await readSession(home), {
      accessToken: 'u-at-snake', refreshToken: NEW_RT, expiresAt: NOW + 2000, scope: '', updatedAt: 0,
    })

    // 一个令牌都没有的文档 = 不可用
    await writeFile(sessionPath(home), JSON.stringify({ scope: 'drive:drive' }), 'utf8')
    assert.equal(await readSession(home), null)
  })
})