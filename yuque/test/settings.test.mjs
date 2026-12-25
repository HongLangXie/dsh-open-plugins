/**
 * The settings + credential split: what may be a file, what must never be, and
 * the clamping that keeps "0" from meaning "no timeout".
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

import {
  DEFAULT_MAX_READ_CHARS, DEFAULT_REQUEST_INTERVAL_MS, DEFAULT_SETTINGS, DEFAULT_TIMEOUT_MS, TOKEN_KEY,
  checkConfigured, clearToken, credentialRecordFor, mergeConfig, normalizeNamespace, normalizeSettings,
  readSettingsFile, readToken, requireTokenText, resolveDshHome, settingsFile, writeSettingsFile, writeToken,
} from '../src/settings.js'
import { FAKE_TOKEN, fakeCredentials, makeHome } from './helpers.mjs'

test('resolveDshHome: DSH_HOME wins, otherwise ~/.dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: 'C:/custom/home' }).replace(/\\/g, '/'), 'C:/custom/home')
  assert.match(resolveDshHome({}).replace(/\\/g, '/'), /\/\.dsh$/)
})

test('normalizeSettings: documented defaults, and nothing unbounded', () => {
  assert.deepEqual({ ...normalizeSettings({}) }, { ...DEFAULT_SETTINGS })
  assert.equal(normalizeSettings({}).readOnly, true, '默认只读')
  assert.equal(normalizeSettings({ timeoutMs: 0 }).timeoutMs, DEFAULT_TIMEOUT_MS, '0 不是"无上限"')
  assert.equal(normalizeSettings({ timeoutMs: 999_999 }).timeoutMs, 120_000)
  assert.equal(normalizeSettings({ requestIntervalMs: 10 }).requestIntervalMs, 300, '间隔有 300ms 地板')
  assert.equal(normalizeSettings({ requestIntervalMs: 999_999 }).requestIntervalMs, 10_000)
  assert.equal(normalizeSettings({ maxReadChars: 5 }).maxReadChars, 1_000)
  assert.equal(normalizeSettings({ readOnly: 'false' }).readOnly, false, '字符串 "false" 不能变成 true')
})

test('normalizeNamespace: slashes trimmed, spaces survive (they get encoded)', () => {
  assert.equal(normalizeNamespace('alice/mynotes'), 'alice/mynotes')
  assert.equal(normalizeNamespace('/alice/mynotes/'), 'alice/mynotes')
  assert.equal(normalizeNamespace('   '), '')
  assert.equal(normalizeNamespace('alice/my notes'), 'alice/my notes', '空格在 URL 里编成 %20，不在这里丢掉')
  assert.equal(normalizeNamespace(undefined), '')
})

test('mergeConfig: the file wins, an unset field falls back to the profile', () => {
  const merged = mergeConfig({ defaultNamespace: 'file/repo' }, { defaultNamespace: 'profile/repo', timeoutMs: 5000 })
  assert.equal(merged.defaultNamespace, 'file/repo')
  assert.equal(merged.timeoutMs, 5000, '文件没写的字段回落到 profile')
  const empty = mergeConfig({ defaultNamespace: '' }, { defaultNamespace: 'profile/repo' })
  assert.equal(empty.defaultNamespace, 'profile/repo', '空字符串算"没设置"')
})

test('the token record has exactly the shape the host store admits', () => {
  assert.deepEqual(credentialRecordFor('abc'), { kind: 'api-key', key: 'abc' })
  assert.deepEqual(Object.keys(credentialRecordFor('abc')).sort(), ['key', 'kind'])
})

test('writeSettingsFile refuses a token - it has one legal home', async () => {
  const home = await makeHome()
  await assert.rejects(() => writeSettingsFile(home, { token: FAKE_TOKEN }), /凭据服务|不进设置文件/)
  await assert.rejects(() => writeSettingsFile(home, { secret: FAKE_TOKEN }), /凭据服务|不进设置文件/)
  await writeSettingsFile(home, { readOnly: false })
  const raw = await readFile(settingsFile(home), 'utf8')
  assert.equal(raw.includes(FAKE_TOKEN), false)
  assert.equal(raw.includes('token'), false, '设置文件里连 token 这个键都不该出现')
})

test('settings round trip through the file', async () => {
  const home = await makeHome()
  assert.equal((await readSettingsFile(home)).readOnly, true, '文件不存在 = 默认')
  const saved = await writeSettingsFile(home, { defaultNamespace: 'alice/mynotes', maxReadChars: 1234 })
  assert.equal(saved.defaultNamespace, 'alice/mynotes')
  assert.equal((await readSettingsFile(home)).maxReadChars, 1234)
})

test('a corrupt settings file says which file it could not read', async () => {
  const home = await makeHome()
  const dir = path.join(home, 'yuque')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'settings.json'), '{not json', 'utf8')
  await assert.rejects(() => readSettingsFile(home), (error) => {
    assert.match(error.message, /设置文件读不出来/)
    assert.match(error.message, /settings\.json/)
    return true
  })
})

test('writeToken / readToken: stored as an api-key record, empty refused', async () => {
  const credentials = fakeCredentials()
  const ctx = { get: (key) => (key === 'credentials' ? credentials : undefined) }

  await assert.rejects(() => writeToken(ctx, ''), /不能为空/)
  await assert.rejects(() => writeToken(ctx, '   '), /不能为空/)
  assert.equal(credentials.records.size, 0, '空令牌不该写任何记录')

  await writeToken(ctx, FAKE_TOKEN)
  assert.deepEqual(credentials.records.get(TOKEN_KEY), { kind: 'api-key', key: FAKE_TOKEN })

  const read = await readToken(ctx)
  assert.equal(read.token, FAKE_TOKEN, '请求构建时能拿到令牌（唯一读者）')
  assert.equal(read.configured, true)

  await clearToken(ctx)
  assert.equal((await readToken(ctx)).configured, false)
  assert.equal(credentials.records.has(TOKEN_KEY), false)
})

test('without a credentials service the plugin says so instead of pretending', async () => {
  const read = await readToken({ get: () => undefined })
  assert.equal(read.configured, false)
  assert.equal(read.unavailable, true)
  assert.equal(checkConfigured(read).ok, false)
  assert.match(checkConfigured(read).message, /credentials/)
  await assert.rejects(() => writeToken({ get: () => undefined }, FAKE_TOKEN), /credentials/)
})

test('checkConfigured: the one hard blocker is the token, and the message says where to get one', () => {
  const missing = checkConfigured({ configured: false })
  assert.equal(missing.ok, false)
  assert.match(missing.message, /设置 → 令牌/)
  assert.match(missing.message, /yuque_token_set/)
  assert.equal(checkConfigured({ configured: true }).ok, true)
})

test('requireTokenText: empty and absurdly short values are refused with a hint', () => {
  assert.equal(requireTokenText(` ${FAKE_TOKEN} `), FAKE_TOKEN)
  assert.throws(() => requireTokenText(''), /不能为空/)
  assert.throws(() => requireTokenText('   '), /不能为空/)
  assert.throws(() => requireTokenText('abc'), /太短/)
})

test('the default interval is the documented one', () => {
  assert.equal(DEFAULT_REQUEST_INTERVAL_MS, 300)
  assert.equal(DEFAULT_MAX_READ_CHARS, 20_000)
})
