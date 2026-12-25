/**
 * Accounts and settings: the multi-PAT half.
 *
 * The point of this file is not "the tool works" but three invariants:
 *   1. a token only ever lands in the credentials service - never in
 *      `settings.json`, never in a return value;
 *   2. every credential write needs `confirm: true`;
 *   3. a missing credentials service is reported, not crashed on.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { resolveAccount, writeSettingsFile } from '../src/settings.js'
import { TOKEN, assertLossless, seedSecret, settingsFixture, withGithub } from './helpers.mjs'

const SECOND = 'ghp_second_0123456789abcdef'

test('github_account_add：存第一个账户，自动成为默认；符号别名统一小写', async () => {
  const gh = await withGithub({ settings: { accounts: [], defaultAccount: '' }, token: null })
  try {
    const value = await gh.tool('github_account_add').execute({
      alias: 'Work', token: TOKEN, login: 'octocat', confirm: true,
    })
    assert.equal(value.ok, true)
    assert.equal(value.alias, 'work', '别名统一小写（它要进凭据记录 key）')
    assert.equal(value.isDefault, true, '第一个账户自动是默认')
    assert.equal(value.accountCount, 1)
    assert.equal(value.tokenConfigured, true)
    assert.equal(value.apiBase, 'https://api.github.com', '不填 apiBase 就是公共 API')
    assert.ok(!JSON.stringify(value).includes(TOKEN), '返回值里不许出现 token 原文')
    assertLossless(value, 'github_account_add')
  } finally {
    await gh.cleanup()
  }
})

test('github_account_add：token 进凭据服务、不进 settings.json，记录形状是 {kind,key}', async () => {
  const gh = await withGithub({ settings: { accounts: [], defaultAccount: '' }, token: null })
  try {
    await gh.tool('github_account_add').execute({ alias: 'work', token: TOKEN, confirm: true })
    const raw = await readFile(path.join(gh.dshHome, 'github', 'settings.json'), 'utf8')
    assert.ok(!raw.includes(TOKEN), 'settings.json 里绝不许出现 token')
    const saved = JSON.parse(raw)
    assert.deepEqual(saved.accounts, [{ alias: 'work', login: '', apiBase: 'https://api.github.com' }])
    assert.equal(saved.readOnly, true, '默认只读')
    // 宿主凭据服务只认 api-key 的 kind + key；多写字段会让 .credentials.yaml 下次解析失败
    assert.deepEqual(gh.credentials.records.get('github/work'), { kind: 'api-key', key: TOKEN })
  } finally {
    await gh.cleanup()
  }
})

test('github_account_add：重复 alias 是更新（换 PAT），不是新增一个账户', async () => {
  const gh = await withGithub()
  try {
    const value = await gh.tool('github_account_add').execute({ alias: 'work', token: SECOND, confirm: true })
    assert.equal(value.accountCount, 1)
    assert.equal(gh.credentials.records.get('github/work').key, SECOND, 'PAT 被换掉了')
    assert.equal(value.login, 'alice', '没传 login 时保留已存的账户名')
  } finally {
    await gh.cleanup()
  }
})

test('github_accounts：列出账户；整份返回值里搜不到 token 原文', async () => {
  const gh = await withGithub()
  try {
    const value = await gh.tool('github_accounts').execute({})
    assert.equal(value.accountCount, 1)
    assert.deepEqual(value.accounts[0], {
      alias: 'work', login: 'alice', apiBase: 'https://api.github.test',
      isDefault: true, tokenConfigured: true, unavailable: false,
    })
    assert.ok(!JSON.stringify(value).includes(TOKEN), 'token 不许出现在返回值的任何角落')
    assertLossless(value, 'github_accounts')
    const rendered = gh.tool('github_accounts').output.render({}, value)
    assert.match(rendered[0].text, /PAT 已存/)
    assert.match(rendered[0].text, /只读模式：开/)
  } finally {
    await gh.cleanup()
  }
})

test('github_accounts：一个账户都没存时说清楚下一步怎么做', async () => {
  const gh = await withGithub({ settings: { accounts: [], defaultAccount: '' }, token: null })
  try {
    const value = await gh.tool('github_accounts').execute({})
    assert.equal(value.accountCount, 0)
    assert.equal(value.defaultAccount, null)
    assert.deepEqual(value.accounts, [])
    const rendered = gh.tool('github_accounts').output.render({}, value)
    assert.match(rendered[0].text, /github_account_add/)
  } finally {
    await gh.cleanup()
  }
})

test('github_account_remove：删账户连同 PAT；默认账户落到剩下的第一个', async () => {
  const gh = await withGithub({
    settings: settingsFixture({
      accounts: [
        { alias: 'work', login: 'alice', apiBase: 'https://api.github.test' },
        { alias: 'personal', login: 'bob', apiBase: 'https://api.github.test' },
      ],
      defaultAccount: 'work',
    }),
  })
  try {
    await seedSecret(gh.credentials, 'personal', SECOND)
    const value = await gh.tool('github_account_remove').execute({ alias: 'work', confirm: true })
    assert.equal(value.ok, true)
    assert.equal(value.removed, 'work')
    assert.equal(value.accountCount, 1)
    assert.equal(value.defaultAccount, 'personal', '默认账户转移了')
    assert.equal(gh.credentials.records.has('github/work'), false, 'PAT 一起清了')
    assert.equal(gh.credentials.records.has('github/personal'), true, '别人的 PAT 不能被误删')
  } finally {
    await gh.cleanup()
  }
})

test('github_account_remove：缺 confirm 时拒绝，且凭据还在', async () => {
  const gh = await withGithub()
  try {
    await assert.rejects(() => gh.tool('github_account_remove').execute({ alias: 'work' }), /confirm: true/)
    assert.equal(gh.credentials.records.has('github/work'), true)
    const listed = await gh.tool('github_accounts').execute({})
    assert.equal(listed.accountCount, 1)
  } finally {
    await gh.cleanup()
  }
})

test('github_account_remove：删不存在的别名时列出已存的，不猜', async () => {
  const gh = await withGithub()
  try {
    await assert.rejects(
      () => gh.tool('github_account_remove').execute({ alias: 'nope', confirm: true }),
      /没有别名为 nope 的账户.*work/,
    )
  } finally {
    await gh.cleanup()
  }
})

test('github_account_add：alias 不合法 / token 为空时直接拒绝，且不写任何东西', async () => {
  const gh = await withGithub({ settings: { accounts: [], defaultAccount: '' }, token: null })
  try {
    await assert.rejects(
      () => gh.tool('github_account_add').execute({ alias: 'a b', token: TOKEN, confirm: true }),
      /alias 不合法/,
    )
    await assert.rejects(
      () => gh.tool('github_account_add').execute({ alias: 'work', token: '   ', confirm: true }),
      /token 不能为空/,
    )
    assert.equal(gh.credentials.records.size, 0, '被拒绝的调用不许留下凭据')
    const listed = await gh.tool('github_accounts').execute({})
    assert.equal(listed.accountCount, 0)
  } finally {
    await gh.cleanup()
  }
})

test('github_configure：不传字段就是纯读，不需要 confirm，秘密只报 configured', async () => {
  const gh = await withGithub()
  try {
    const value = await gh.tool('github_configure').execute({})
    assert.equal(value.ok, true)
    assert.deepEqual(value.changed, [])
    assert.equal(value.readOnly, true)
    assert.equal(value.timeoutMs, 30000)
    assert.equal(value.defaultAccount, 'work')
    assert.equal(value.accounts[0].tokenConfigured, true)
    assert.ok(!JSON.stringify(value).includes(TOKEN))
    assertLossless(value, 'github_configure')
  } finally {
    await gh.cleanup()
  }
})

test('github_configure：改设置必须 confirm；没有它 readOnly 不许被关掉', async () => {
  const gh = await withGithub()
  try {
    await assert.rejects(() => gh.tool('github_configure').execute({ readOnly: false }), /confirm: true/)
    const unchanged = await gh.tool('github_configure').execute({})
    assert.equal(unchanged.readOnly, true, '被拒绝的调用不许改设置')

    const changed = await gh.tool('github_configure').execute({ readOnly: false, timeoutMs: 60000, confirm: true })
    assert.deepEqual(changed.changed, ['readOnly', 'timeoutMs'])
    assert.equal(changed.readOnly, false)
    assert.equal(changed.timeoutMs, 60000)
  } finally {
    await gh.cleanup()
  }
})

test('github_configure：timeoutMs 越界 / defaultAccount 不存在时拒绝', async () => {
  const gh = await withGithub()
  try {
    await assert.rejects(
      () => gh.tool('github_configure').execute({ timeoutMs: 50, confirm: true }),
      /timeoutMs 要在 1000-120000 之间/,
    )
    await assert.rejects(
      () => gh.tool('github_configure').execute({ defaultAccount: 'ghost', confirm: true }),
      /没有别名为 ghost 的账户/,
    )
  } finally {
    await gh.cleanup()
  }
})

test('writeSettingsFile：拒绝把 token 写进设置文件', async () => {
  const gh = await withGithub()
  try {
    await assert.rejects(() => writeSettingsFile(gh.dshHome, { token: TOKEN }), /不进设置文件/)
    await assert.rejects(() => writeSettingsFile(gh.dshHome, { readOnly: false, pat: TOKEN }), /不进设置文件/)
    const raw = await readFile(path.join(gh.dshHome, 'github', 'settings.json'), 'utf8')
    assert.ok(!raw.includes(TOKEN))
  } finally {
    await gh.cleanup()
  }
})

test('宿主没有 credentials 服务时：存 PAT 报错，列表如实说 unavailable', async () => {
  const gh = await withGithub({ noCredentials: true })
  try {
    await assert.rejects(
      () => gh.tool('github_account_add').execute({ alias: 'work2', token: TOKEN, confirm: true }),
      /credentials 服务/,
    )
    const value = await gh.tool('github_accounts').execute({})
    assert.equal(value.accounts[0].tokenConfigured, false)
    assert.equal(value.accounts[0].unavailable, true)
  } finally {
    await gh.cleanup()
  }
})

test('resolveAccount：未知别名报错并列出已存账户；不指定就用默认账户', () => {
  const settings = settingsFixture({
    accounts: [
      { alias: 'work', login: 'alice', apiBase: 'https://api.github.com' },
      { alias: 'personal', login: 'bob', apiBase: 'https://api.github.com' },
    ],
    defaultAccount: 'personal',
  })
  assert.equal(resolveAccount(settings, 'work').account.alias, 'work')
  assert.equal(resolveAccount(settings, '').account.alias, 'personal')
  assert.equal(resolveAccount(settings, undefined).account.alias, 'personal')
  const missing = resolveAccount(settings, 'ghost')
  assert.equal(missing.ok, false)
  assert.match(missing.message, /没有别名为 "ghost" 的账户.*work、personal/)
  const empty = resolveAccount(settingsFixture({ accounts: [], defaultAccount: '' }), '')
  assert.equal(empty.ok, false)
  assert.match(empty.message, /github_account_add/)
})
