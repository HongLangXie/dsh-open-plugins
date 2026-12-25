/**
 * Settings + credentials.
 *
 * The three facts worth pinning down here:
 *   - the password has exactly one legal home (the credentials service), so the
 *     settings file rejects it - including the tempting nested shape
 *     `{ sites: { oa: { password } } }`;
 *   - the record shape is the one the host store admits (`kind` + `key` only),
 *     because an extra field makes `.credentials.yaml` unreadable on next boot;
 *   - "was this field set in the file?" is decided on the **raw** object, else
 *     the profile's default layer never applies.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  DEFAULT_TIMEOUT_MS, credentialKeyOf, credentialRecordFor, findSecretFieldNames, mergeConfig,
  normalizeLoginHints, normalizeLoginUrl, normalizeRecipeSteps, normalizeSettings, normalizeSiteName,
  readRawSettings, readSecret, readSettingsFile, redactedView, settingsFile, writeSecret, writeSettingsFile,
  clampTimeoutMs, clearSecret, checkSiteConfigured,
} from '../src/settings.js'
import { cordisLikeCtx, fakeCredentials } from './helpers.mjs'

async function withHome(fn) {
  const dshHome = await mkdtemp(path.join(tmpdir(), 'webvault-settings-'))
  try {
    return await fn(dshHome)
  } finally {
    await rm(dshHome, { recursive: true, force: true })
  }
}

test('site 名：大小写归一、非法字符拒绝、长度上限', () => {
  assert.equal(normalizeSiteName(' OA '), 'oa')
  assert.equal(normalizeSiteName('jira'), 'jira')
  assert.equal(normalizeSiteName('my.mail_1'), 'my.mail_1')
  assert.equal(normalizeSiteName('a'), 'a')
  assert.equal(normalizeSiteName('a/b'), '', '斜杠会打碎凭据键名 webvault/<site>')
  assert.equal(normalizeSiteName('web vault'), '')
  assert.equal(normalizeSiteName(''), '')
  assert.equal(normalizeSiteName(undefined), '')
  assert.equal(normalizeSiteName('a'.repeat(41)), '', '超过 40 字符不是"短名"')
})

test('登录页 URL：保留路径与查询、丢掉锚点、缺 scheme 补 https://', () => {
  assert.equal(normalizeLoginUrl('https://oa.example.com/login?redirect=/home#x'), 'https://oa.example.com/login?redirect=/home')
  assert.equal(normalizeLoginUrl('oa.example.com/login'), 'https://oa.example.com/login')
  assert.equal(normalizeLoginUrl('http://oa.example.com/'), 'http://oa.example.com')
  assert.equal(normalizeLoginUrl('https://oa.example.com/app/'), 'https://oa.example.com/app/', '路径末尾的斜杠是 URL 的一部分')
  assert.equal(normalizeLoginUrl('ftp://oa.example.com'), '')
  assert.equal(normalizeLoginUrl('not a url at all'), '')
  assert.equal(normalizeLoginUrl(''), '')
})

test('配方步骤：顺序不动、空行与非字符串丢掉、数量夹紧', () => {
  const steps = normalizeRecipeSteps([' 导航 https://a  ', '', '点击 文本=登录', 42, '读取 表格#id'])
  assert.deepEqual(steps, ['导航 https://a', '点击 文本=登录', '读取 表格#id'])
  assert.equal(normalizeRecipeSteps('导航 a\n点击 b').length, 2, '单个字符串按行切')
  assert.equal(normalizeRecipeSteps(Array.from({ length: 60 }, (_, i) => `第${i}步`)).length, 40)
  assert.deepEqual(normalizeRecipeSteps(undefined), [])
})

test('登录提示：数组或分号/换行字符串都认，去重且保序', () => {
  assert.deepEqual(normalizeLoginHints(['有图形验证码', '有图形验证码', '要先扫码']), ['有图形验证码', '要先扫码'])
  assert.deepEqual(normalizeLoginHints('有图形验证码；二次验证走手机'), ['有图形验证码', '二次验证走手机'])
  assert.deepEqual(normalizeLoginHints(undefined), [])
})

test('设置默认值：allowWritesInRecipes 关、超时 30s、version 1', () => {
  const settings = normalizeSettings({})
  assert.equal(settings.version, 1)
  assert.equal(settings.allowWritesInRecipes, false, '默认不许存写操作配方')
  assert.equal(settings.timeoutMs, DEFAULT_TIMEOUT_MS)
  assert.equal(settings.defaultSite, '')
  assert.deepEqual(settings.sites, {})
  assert.deepEqual(settings.recipes, {})
  assert.equal(clampTimeoutMs(0), DEFAULT_TIMEOUT_MS, '0 不是"无限"，而是用默认值')
  assert.equal(clampTimeoutMs(999999), 120000)
})

test('设置文件拒绝秘密字段（含嵌套的 sites.oa.password），且不覆盖原文件', async () => {
  await withHome(async (dshHome) => {
    await writeSettingsFile(dshHome, { defaultSite: '', sites: { oa: { url: 'https://oa.example.com/login' } } })
    const before = await readFile(settingsFile(dshHome), 'utf8')
    await assert.rejects(
      () => writeSettingsFile(dshHome, { sites: { oa: { url: 'https://oa.example.com/login', password: 'hunter2' } } }),
      (error) => error.code === 'SECRET_NOT_STORED_HERE' && !String(error.message).includes('hunter2'),
    )
    assert.equal(await readFile(settingsFile(dshHome), 'utf8'), before, '被拒绝的写入不能留下半个文件')
    assert.deepEqual(findSecretFieldNames({ sites: { oa: { password: 'x' } } }), ['settings.sites.oa.password'])
    assert.deepEqual(findSecretFieldNames({ defaultSite: 'oa' }), [])
  })
})

test('凭据记录只有 kind + key（多一个字段会让 .credentials.yaml 下次启动整份解析失败）', () => {
  const record = credentialRecordFor('hunter2')
  assert.deepEqual(record, { kind: 'api-key', key: 'hunter2' })
  assert.deepEqual(Object.keys(record).sort(), ['key', 'kind'])
  assert.equal(credentialKeyOf('oa'), 'webvault/oa')
})

test('凭据读写：空密码是拒绝（不是清除），清除走 clearSecret', async () => {
  const credentials = fakeCredentials()
  const ctx = cordisLikeCtx({ credentials })
  await writeSecret(ctx, 'oa', 'hunter2')
  assert.deepEqual(credentials.records.get('webvault/oa'), { kind: 'api-key', key: 'hunter2' })
  assert.equal((await readSecret(ctx, 'oa')).configured, true)
  assert.equal((await readSecret(ctx, 'oa')).password, 'hunter2')
  await assert.rejects(() => writeSecret(ctx, 'oa', '   '))
  assert.equal((await readSecret(ctx, 'oa')).password, 'hunter2', '空密码不能把已存的覆盖掉')
  await clearSecret(ctx, 'oa')
  assert.equal((await readSecret(ctx, 'oa')).configured, false)
})

test('没有 credentials 服务时：读回"没配"，写/删给出明确错误（不是静默成功）', async () => {
  const ctx = cordisLikeCtx({})
  const record = await readSecret(ctx, 'oa')
  assert.equal(record.configured, false)
  assert.equal(record.unavailable, true)
  await assert.rejects(() => writeSecret(ctx, 'oa', 'hunter2'), /credentials/)
  await assert.rejects(() => clearSecret(ctx, 'oa'), /credentials/)
})

test('redactedView：密码只以布尔出现，返回里找不到密码原文', async () => {
  const credentials = fakeCredentials()
  await credentials.modifyRecord('webvault/oa', () => credentialRecordFor('hunter2'))
  const ctx = cordisLikeCtx({ credentials })
  await withHome(async (dshHome) => {
    const settings = await writeSettingsFile(dshHome, {
      defaultSite: 'oa',
      sites: { oa: { url: 'https://oa.example.com/login', username: 'alice' } },
      recipes: { oa: { 查订单: { site: 'oa', action: '查订单', steps: ['导航 https://oa.example.com'] } } },
    })
    const view = await redactedView(ctx, settings)
    assert.equal(view.defaultSite, 'oa')
    assert.equal(view.siteCount, 1)
    assert.equal(view.recipeCount, 1)
    assert.deepEqual(view.configured, { oa: true })
    assert.ok(!JSON.stringify(view).includes('hunter2'))
  })
})

test('mergeConfig：文件有值就赢，没写过的字段回落到 profile 配置', () => {
  const fromConfig = mergeConfig({}, { timeoutMs: 5000, allowWritesInRecipes: true })
  assert.equal(fromConfig.timeoutMs, 5000)
  assert.equal(fromConfig.allowWritesInRecipes, true)
  const fromFile = mergeConfig({ timeoutMs: 9000, allowWritesInRecipes: false }, { timeoutMs: 5000, allowWritesInRecipes: true })
  assert.equal(fromFile.timeoutMs, 9000)
  assert.equal(fromFile.allowWritesInRecipes, false)
  assert.deepEqual(mergeConfig(undefined, undefined).sites, {})
})

test('readRawSettings 存在（mergeConfig 要用未规整的原对象）', async () => {
  await withHome(async (dshHome) => {
    assert.deepEqual(await readRawSettings(dshHome), {}, '文件不存在时是空对象，不是 null')
    await writeSettingsFile(dshHome, { timeoutMs: 8000 })
    assert.equal((await readRawSettings(dshHome)).timeoutMs, 8000)
    assert.equal((await readSettingsFile(dshHome)).timeoutMs, 8000)
  })
})

test('checkSiteConfigured：没 url / 没密码 / 没有凭据服务各有各的说法', () => {
  assert.equal(checkSiteConfigured(undefined, undefined).ok, false)
  assert.match(checkSiteConfigured({ site: 'oa', url: '' }, { configured: true }).message, /登录地址/)
  assert.match(checkSiteConfigured({ site: 'oa', url: 'https://x' }, { configured: false }).message, /还没存密码/)
  assert.match(checkSiteConfigured({ site: 'oa', url: 'https://x' }, { unavailable: true }).message, /credentials/)
  assert.equal(checkSiteConfigured({ site: 'oa', url: 'https://x' }, { configured: true }).ok, true)
})
