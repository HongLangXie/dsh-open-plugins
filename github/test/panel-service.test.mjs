/**
 * The settings page's host half, exercised against fakes only: a fake
 * `credentials` service, a fake `fetch`, and a throwaway DSH_HOME. No test here
 * opens a socket.
 *
 * What these tests are for, in one line each:
 *   - a PAT goes into the credentials record and **never** comes back out
 *     (not in a return value, not in `settings.json`, not in an error message);
 *   - an empty token does not wipe a working credential;
 *   - 401 / rate-limited say something a human can act on;
 *   - turning read-only off needs a second confirmation;
 *   - every return value is lossless JSON (the host rejects `undefined`).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createPanelService } from '../src/panel-service.js'
import { readSettingsFile, settingsFile, writeSettingsFile } from '../src/settings.js'
import {
  TOKEN, assertLossless, cordisLikeCtx, fakeCredentials, fakeFetch, jsonResponse, seedSecret, settingsFixture,
} from './helpers.mjs'

/** A second, differently-shaped token (fine-grained PAT), to prove nothing is tied to `ghp_`. */
const TOKEN2 = 'github_pat_11ABCDEFG0123456789_zyxwvutsrqponmlkjihgfedcba'

/**
 * Build one panel service over a temp DSH_HOME plus the fakes.
 * @param {{ settings?: object, credentials?: object | null, seed?: boolean, handler?: Function, config?: object }} [options]
 */
async function withPanel(options = {}) {
  const dshHome = await mkdtemp(path.join(tmpdir(), 'github-panel-'))
  const credentials = options.credentials === undefined ? fakeCredentials() : options.credentials
  const ctx = cordisLikeCtx(credentials ? { credentials, logger: { info() {} } } : { logger: { info() {} } })
  const settings = options.settings ?? settingsFixture()
  await writeSettingsFile(dshHome, settings)
  if (credentials && options.seed !== false) {
    for (const account of settings.accounts ?? []) {
      await seedSecret(credentials, account.alias, TOKEN)
    }
  }
  const fetchImpl = fakeFetch(options.handler ?? (() => {
    throw new Error('测试没有提供 fetch handler —— 这次调用本来不该发出请求')
  }))
  const panel = createPanelService({ ctx, dshHome, configDefaults: options.config, fetchImpl })
  return {
    panel,
    dshHome,
    credentials,
    fetchImpl,
    async cleanup() {
      await rm(dshHome, { recursive: true, force: true })
    },
  }
}

/** Predicate for `assert.rejects`: the thrown error must carry this code. */
const codeIs = (expected) => (error) => {
  assert.equal(error.code, expected)
  return true
}

test('status：账户 / 默认 / 只读 / 超时都在，返回值里没有令牌原文', async () => {
  const h = await withPanel()
  try {
    const value = await h.panel.status()
    assertLossless(value)
    assert.deepEqual(value.accounts, [{
      alias: 'work', login: 'alice', apiBase: 'https://api.github.test', isDefault: true, hasToken: true,
    }])
    assert.equal(value.defaultAccount, 'work')
    assert.equal(value.readOnly, true)
    assert.equal(value.timeoutMs, 30000)
    assert.equal(value.maxAccounts, 8)
    assert.equal(value.credentialsAvailable, true)
    assert.ok(!JSON.stringify(value).includes(TOKEN), 'status 不能回显令牌')
  } finally {
    await h.cleanup()
  }
})

test('status：没有 credentials 服务时如实报 hasToken=false，不抛', async () => {
  const h = await withPanel({ credentials: null, seed: false })
  try {
    const value = await h.panel.status()
    assertLossless(value)
    assert.equal(value.credentialsAvailable, false)
    assert.deepEqual(value.accounts.map((account) => account.hasToken), [false])
  } finally {
    await h.cleanup()
  }
})

test('saveAccount：令牌进凭据服务（kind=api-key），返回值与设置文件都不含令牌原文', async () => {
  const h = await withPanel()
  try {
    const value = await h.panel.saveAccount({
      alias: 'personal', token: TOKEN2, apiBase: 'ghe.example.com/api/v3', login: 'bob', makeDefault: true,
    })
    assertLossless(value)
    assert.ok(!JSON.stringify(value).includes(TOKEN2), '返回值不能回显令牌')
    assert.deepEqual(h.credentials.records.get('github/personal'), { kind: 'api-key', key: TOKEN2 })

    const fileText = await readFile(settingsFile(h.dshHome), 'utf8')
    assert.ok(!fileText.includes(TOKEN2), 'settings.json 里不能出现令牌')
    assert.ok(!/"token"/.test(fileText), 'settings.json 里不能出现 token 字段')

    const saved = await readSettingsFile(h.dshHome)
    assert.equal(saved.defaultAccount, 'personal', 'makeDefault 要生效')
    const savedPersonal = saved.accounts.find((account) => account.alias === 'personal')
    assert.equal(savedPersonal.apiBase, 'https://ghe.example.com/api/v3', 'apiBase 要补协议并去掉尾斜杠')
    assert.equal(savedPersonal.login, 'bob')
    assert.equal(value.view.defaultAccount, 'personal')
    assert.equal(value.view.accounts.length, 2)
  } finally {
    await h.cleanup()
  }
})

test('saveAccount：空令牌一律拒绝——新别名什么也不写，已有 PAT 也不被覆盖', async () => {
  const h = await withPanel({ seed: false })
  try {
    await assert.rejects(() => h.panel.saveAccount({ alias: 'fresh', token: '   ' }), codeIs('invalid-token'))
    assert.equal(h.credentials.records.size, 0, '一个凭据都不该被写进去')
    assert.deepEqual((await readSettingsFile(h.dshHome)).accounts.map((account) => account.alias), ['work'],
      '账户表不动')
  } finally {
    await h.cleanup()
  }

  const withToken = await withPanel()
  try {
    await assert.rejects(() => withToken.panel.saveAccount({ alias: 'work', token: '' }), codeIs('invalid-token'))
    assert.deepEqual(withToken.credentials.records.get('github/work'), { kind: 'api-key', key: TOKEN },
      '空框不是「清除」，也不能覆盖已存的 PAT')
  } finally {
    await withToken.cleanup()
  }
})

test('saveAccount：同一个别名再存一次 = 换 PAT（并更新非秘密字段），默认账户不变', async () => {
  const h = await withPanel()
  try {
    const value = await h.panel.saveAccount({ alias: 'work', token: TOKEN2, login: 'alice2', apiBase: 'https://ghe.example.com/api/v3' })
    assertLossless(value)
    assert.deepEqual(h.credentials.records.get('github/work'), { kind: 'api-key', key: TOKEN2 }, 'token 要真的轮换')
    const saved = await readSettingsFile(h.dshHome)
    assert.equal(saved.accounts.length, 1, '同一个别名不新增账户')
    assert.equal(saved.accounts[0].login, 'alice2')
    assert.equal(saved.accounts[0].apiBase, 'https://ghe.example.com/api/v3')
    assert.equal(saved.defaultAccount, 'work', '没勾「设为默认」就不动默认')
    assert.ok(!JSON.stringify(value).includes(TOKEN2))
  } finally {
    await h.cleanup()
  }
})

test('saveAccount：别名不合规、apiBase 不合规都拒绝，且带稳定 code', async () => {
  const h = await withPanel()
  try {
    await assert.rejects(() => h.panel.saveAccount({ alias: 'Work Account', token: TOKEN }), codeIs('invalid-alias'))
    await assert.rejects(
      () => h.panel.saveAccount({ alias: 'other', token: TOKEN, apiBase: 'ftp://example.com' }),
      codeIs('invalid-api-base'),
    )
    assert.equal(h.credentials.records.has('github/other'), false, '被拒绝的账户不该留下凭据')
  } finally {
    await h.cleanup()
  }
})

test('removeAccount：调 deleteRecord，账户与凭据一起没了，也没回显令牌', async () => {
  const h = await withPanel()
  try {
    const deleted = []
    const original = h.credentials.deleteRecord
    h.credentials.deleteRecord = async (key) => {
      deleted.push(key)
      return original.call(h.credentials, key)
    }
    const value = await h.panel.removeAccount({ alias: 'work' })
    assertLossless(value)
    assert.deepEqual(deleted, ['github/work'], '必须真的调 deleteRecord')
    assert.equal(h.credentials.records.has('github/work'), false)
    const saved = await readSettingsFile(h.dshHome)
    assert.equal(saved.accounts.length, 0)
    assert.equal(saved.defaultAccount, '')
    assert.equal(value.view.accounts.length, 0)
    assert.ok(!JSON.stringify(value).includes(TOKEN))
  } finally {
    await h.cleanup()
  }
})

test('removeAccount / testAccount：未知别名 → unknown-alias（不静默当成功）', async () => {
  const h = await withPanel()
  try {
    await assert.rejects(() => h.panel.removeAccount({ alias: 'nope' }), codeIs('unknown-alias'))
    await assert.rejects(() => h.panel.testAccount({ alias: 'nope' }), codeIs('unknown-alias'))
    assert.equal(h.fetchImpl.count(), 0)
  } finally {
    await h.cleanup()
  }
})

test('testAccount：401 说「令牌不对」，返回值里没有令牌', async () => {
  const h = await withPanel({
    handler: () => jsonResponse(401, { message: 'Bad credentials' }, { 'x-ratelimit-remaining': '0' }),
  })
  try {
    const value = await h.panel.testAccount({ alias: 'work' })
    assertLossless(value)
    assert.equal(value.ok, false)
    assert.equal(value.code, 'http-401')
    assert.match(value.message, /令牌不对/)
    assert.ok(value.hint, '要给下一步怎么做')
    assert.ok(!JSON.stringify(value).includes(TOKEN), '错误信息里也不能有令牌')
  } finally {
    await h.cleanup()
  }
})

test('testAccount：403 + x-ratelimit-remaining:0 → 给出重置时间（约 N 分钟后）', async () => {
  const resetSeconds = Math.floor(Date.now() / 1000) + 47 * 60
  const h = await withPanel({
    handler: () => jsonResponse(403, { message: 'API rate limit exceeded' }, {
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(resetSeconds),
    }),
  })
  try {
    const value = await h.panel.testAccount({ alias: 'work' })
    assertLossless(value)
    assert.equal(value.ok, false)
    assert.equal(value.code, 'rate-limited')
    assert.match(value.message, /剩余额度 0/)
    assert.match(value.message, /分钟后/)
    assert.ok(value.resetAt, 'resetAt 要能被界面显示出来')
    assert.equal(value.minutesUntilReset, 47)
    assert.ok(!JSON.stringify(value).includes(TOKEN))
  } finally {
    await h.cleanup()
  }
})

test('testAccount：成功 → login / 名字 / 公开仓库数 / 额度；请求就是 GET /user 带 Bearer', async () => {
  const handler = (url, init) => {
    assert.equal(new URL(url).pathname, '/user')
    assert.equal(String(init.method).toUpperCase(), 'GET')
    assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`)
    return jsonResponse(200, {
      login: 'octocat', name: 'The Octocat', public_repos: 8, html_url: 'https://github.com/octocat',
    }, { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '1893456000' })
  }
  const h = await withPanel({ handler })
  try {
    const value = await h.panel.testAccount({ alias: 'work' })
    assertLossless(value)
    assert.equal(value.ok, true)
    assert.equal(value.login, 'octocat')
    assert.equal(value.name, 'The Octocat')
    assert.equal(value.publicRepos, 8)
    assert.deepEqual(value.rate, {
      limit: 5000, remaining: 4999, resetAt: new Date(1893456000 * 1000).toISOString(),
    })
    assert.ok(!JSON.stringify(value).includes(TOKEN), '成功返回值里也不能有令牌')
  } finally {
    await h.cleanup()
  }
})

test('testAccount：账户没有 PAT 时直接说清楚，一个请求都不发', async () => {
  const h = await withPanel({ credentials: null, seed: false })
  try {
    const value = await h.panel.testAccount({ alias: 'work' })
    assertLossless(value)
    assert.equal(value.ok, false)
    assert.equal(value.stage, 'config')
    assert.equal(value.code, 'unconfigured')
    assert.equal(h.fetchImpl.count(), 0, '没 PAT 却发了请求就是泄露')
  } finally {
    await h.cleanup()
  }
})

test('setReadOnly：关只读不带 confirm → confirm-required，设置文件不动', async () => {
  const h = await withPanel()
  try {
    await assert.rejects(() => h.panel.setReadOnly({ readOnly: false }), codeIs('confirm-required'))
    assert.equal((await readSettingsFile(h.dshHome)).readOnly, true)
  } finally {
    await h.cleanup()
  }
})

test('setReadOnly：带 confirm 才关得掉；开回去不需要 confirm', async () => {
  const h = await withPanel()
  try {
    const off = await h.panel.setReadOnly({ readOnly: false, confirm: true })
    assertLossless(off)
    assert.equal(off.view.readOnly, false)
    assert.equal((await readSettingsFile(h.dshHome)).readOnly, false)
    const on = await h.panel.setReadOnly({ readOnly: true })
    assertLossless(on)
    assert.equal(on.view.readOnly, true)
    assert.equal((await readSettingsFile(h.dshHome)).readOnly, true)
    await assert.rejects(() => h.panel.setReadOnly({ readOnly: 'false' }), codeIs('invalid-argument'))
  } finally {
    await h.cleanup()
  }
})

test('toggleDefault：设默认账户；未知别名拒绝', async () => {
  const settings = settingsFixture({
    accounts: [
      { alias: 'work', login: 'alice', apiBase: 'https://api.github.test' },
      { alias: 'personal', login: 'bob', apiBase: 'https://api.github.test' },
    ],
    defaultAccount: 'work',
  })
  const h = await withPanel({ settings })
  try {
    const value = await h.panel.toggleDefault({ alias: 'personal' })
    assertLossless(value)
    assert.equal(value.view.defaultAccount, 'personal')
    assert.equal((await readSettingsFile(h.dshHome)).defaultAccount, 'personal')
    assert.deepEqual(value.view.accounts.map((account) => account.isDefault), [false, true])
    await assert.rejects(() => h.panel.toggleDefault({ alias: 'nope' }), codeIs('unknown-alias'))
  } finally {
    await h.cleanup()
  }
})

test('面板方法名与参数表一一对应（两边描述符的宿主一侧）', async () => {
  const { PANEL_METHODS, PANEL_PARAMETERS } = await import('../src/panel-service.js')
  assert.deepEqual(PANEL_METHODS.slice().sort(), Object.keys(PANEL_PARAMETERS).sort())
  for (const method of PANEL_METHODS) assert.ok(Array.isArray(PANEL_PARAMETERS[method]))
})
