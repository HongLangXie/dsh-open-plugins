/**
 * The nine tools, end to end, against a throwaway DSH_HOME.
 *
 * What is really being pinned here:
 *   - the password goes into the credentials service and **never** into
 *     settings.json, and it only comes back out of `webvault_site_get` when the
 *     caller passed `reveal: true`;
 *   - removing a site is a cascade: recipes + credential + default pointer;
 *   - a recipe is data, not a program: `{{password}}` is filled in on the way
 *     out, and `readOnly: false` is refused unless the user opened the gate;
 *   - every return value survives a real JSON round-trip (no `undefined`).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { apply } from '../index.js'
import { TOOL_NAMES } from '../src/tools.js'
import { settingsFile } from '../src/settings.js'
import {
  assertRoundTrip, cordisLikeCtx, fakeCredentials, toolRegistry, withWebvault,
} from './helpers.mjs'

const SECRET = 'hunter2-SECRET'

const OA = {
  site: 'oa',
  url: 'https://oa.example.com/login',
  username: 'alice',
  password: SECRET,
  notes: '有图形验证码，登录后要等 3 秒',
  loginHints: ['用户名框：input[name=username]', '登录按钮：文本=登录'],
  confirm: true,
}

async function run(options, fn) {
  const fixture = await withWebvault(options)
  try {
    return await fn(fixture)
  } finally {
    await fixture.cleanup()
  }
}

async function settingsOnDisk(dshHome) {
  return JSON.parse(await readFile(settingsFile(dshHome), 'utf8'))
}

function saveRecipe(fixture, overrides = {}) {
  return fixture.call('webvault_recipe_set', {
    site: 'oa',
    action: '查上周订单',
    steps: [
      '导航 {{url}}',
      '填 input[name=username]={{username}}',
      '填 input[name=password]={{password}}',
      '点击 文本=登录',
      '点击 文本=订单',
      '读取 表格#list',
      '断言 文本=上周',
    ],
    expect: '表格里出现「上周订单」字样',
    confirm: true,
    ...overrides,
  })
}

test('site_set：九个工具都注册上了，且密码只进凭据服务', async () => {
  await run({}, async (fixture) => {
    assert.deepEqual([...fixture.names()].sort(), [...TOOL_NAMES].sort())
    assert.equal(TOOL_NAMES.length, 10)

    const result = await fixture.call('webvault_site_set', OA)
    assert.equal(result.site, 'oa')
    assert.equal(result.created, true)
    assert.equal(result.passwordConfigured, true)
    assert.equal(result.passwordStored, true)
    assert.equal(result.isDefault, true, '第一个站点自动成为默认站点')

    const onDisk = await settingsOnDisk(fixture.dshHome)
    assert.ok(!JSON.stringify(onDisk).includes(SECRET), '设置文件里不能有密码')
    assert.equal(onDisk.sites.oa.url, OA.url)
    assert.equal(onDisk.sites.oa.username, 'alice')
    assert.deepEqual(onDisk.sites.oa.loginHints, OA.loginHints)
    assert.deepEqual(fixture.credentials.records.get('webvault/oa'), { kind: 'api-key', key: SECRET })
  })
})

test('site_set：没有 confirm 就拒绝，且什么都没写', async () => {
  await run({}, async (fixture) => {
    await assert.rejects(
      () => fixture.call('webvault_site_set', { ...OA, confirm: false }),
      /必须显式确认/,
    )
    assert.deepEqual(fixture.credentials.calls.modify, [], '被拒绝的写入不能碰凭据服务')
    assert.deepEqual((await settingsOnDisk(fixture.dshHome)).sites, {})
  })
})

test('site_set：site 名与 url 的校验都在写之前', async () => {
  await run({}, async (fixture) => {
    await assert.rejects(() => fixture.call('webvault_site_set', { ...OA, site: 'a b' }), /site/)
    await assert.rejects(() => fixture.call('webvault_site_set', { ...OA, url: 'ftp://oa.example.com' }), /url/)
    assert.deepEqual(fixture.credentials.calls.modify, [])
  })
})

test('site_get：不带 reveal 时返回里找不到密码', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    const result = await fixture.call('webvault_site_get', { site: 'oa' })
    assert.equal(result.password, '')
    assert.equal(result.passwordConfigured, true)
    assert.equal(result.reveal, false)
    assert.equal(result.username, 'alice')
    assert.ok(!JSON.stringify(result).includes(SECRET), '默认分支里连子串都不能出现')
    assert.match(result.hint, /reveal: true/)
  })
})

test('site_get：reveal: true 才回密码', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    const result = await fixture.call('webvault_site_get', { site: 'oa', reveal: true })
    assert.equal(result.password, SECRET)
    assert.equal(result.reveal, true)
    assert.match(result.hint, /对话上下文/)
  })
})

test('site_get：没存密码时说清楚下一步，站点不存在时列出已存站点', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', { ...OA, password: undefined })
    const result = await fixture.call('webvault_site_get', { site: 'oa' })
    assert.equal(result.passwordConfigured, false)
    assert.match(result.hint, /还没存密码/)
    await assert.rejects(
      () => fixture.call('webvault_site_get', { site: 'nope' }),
      /没有这个站点「nope」.*已存的站点：oa/s,
    )
  })
})

test('site_list：只报有没有密码，绝不回密码', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    await saveRecipe(fixture)
    const result = await fixture.call('webvault_site_list', {})
    assert.equal(result.count, 1)
    assert.equal(result.sites[0].site, 'oa')
    assert.equal(result.sites[0].configured, true)
    assert.equal(result.sites[0].recipeCount, 1)
    assert.equal(result.defaultSite, 'oa')
    assert.ok(!JSON.stringify(result).includes(SECRET))
  })
})

test('site_remove：站点、配方、密码一起删，默认站点指针清空', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    await saveRecipe(fixture)
    const result = await fixture.call('webvault_site_remove', { site: 'oa', confirm: true })
    assert.equal(result.removed, true)
    assert.equal(result.recipesRemoved, 1)
    assert.equal(result.passwordConfiguredBefore, true)
    assert.equal(result.passwordCleared, true)

    assert.deepEqual(fixture.credentials.calls.delete, ['webvault/oa'], '凭据必须真的被删')
    assert.equal(fixture.credentials.records.has('webvault/oa'), false)
    const onDisk = await settingsOnDisk(fixture.dshHome)
    assert.deepEqual(onDisk.sites, {})
    assert.deepEqual(onDisk.recipes, {})
    assert.equal(onDisk.defaultSite, '')
  })
})

test('site_remove：不存在的站点报错，不删任何东西', async () => {
  await run({}, async (fixture) => {
    await assert.rejects(() => fixture.call('webvault_site_remove', { site: 'nope', confirm: true }), /没有这个站点/)
    assert.deepEqual(fixture.credentials.calls.delete, [])
  })
})

test('recipe_set / recipe_get / recipe_list / recipe_remove 全链路', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    const saved = await saveRecipe(fixture)
    assert.equal(saved.created, true)
    assert.equal(saved.readOnly, true, '默认只读')
    assert.equal(saved.stepCount, 7)

    const listed = await fixture.call('webvault_recipe_list', {})
    assert.equal(listed.count, 1)
    assert.equal(listed.recipes[0].action, '查上周订单')
    assert.equal(listed.recipes[0].readOnly, true)
    assert.equal(listed.recipes[0].stepCount, 7)
    assert.ok(!JSON.stringify(listed).includes(SECRET), '列配方不回密码')

    const one = await fixture.call('webvault_recipe_get', { site: 'oa', action: '查上周订单' })
    assert.equal(one.stepCount, 7)
    assert.equal(one.steps[0].index, 1)
    assert.equal(one.expect, '表格里出现「上周订单」字样')
    assert.match(one.text, /^1\. 导航 /)

    const removed = await fixture.call('webvault_recipe_remove', { site: 'oa', action: '查上周订单', confirm: true })
    assert.equal(removed.removed, true)
    assert.equal(removed.recipeCount, 0)
    await assert.rejects(
      () => fixture.call('webvault_recipe_get', { site: 'oa', action: '查上周订单' }),
      /没有叫「查上周订单」的配方/,
    )
  })
})

test('recipe_get：{{password}} / {{username}} / {{url}} 默认按已存的值替换', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    await saveRecipe(fixture)
    const result = await fixture.call('webvault_recipe_get', { site: 'oa', action: '查上周订单' })
    assert.equal(result.steps[0].text, `导航 ${OA.url}`)
    assert.equal(result.steps[1].text, '填 input[name=username]=alice')
    assert.equal(result.steps[2].text, `填 input[name=password]=${SECRET}`)
    assert.deepEqual([...result.substituted].sort(), ['password', 'url', 'username'])
    assert.equal(result.passwordIncluded, true)
    assert.deepEqual(result.missing, [])
    assert.ok(result.warnings.some((line) => line.includes('对话上下文')))
  })
})

test('recipe_get：reveal:false 时 {{password}} 保持原样（只拿流程）', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    await saveRecipe(fixture)
    const result = await fixture.call('webvault_recipe_get', { site: 'oa', action: '查上周订单', reveal: false })
    assert.equal(result.steps[2].text, '填 input[name=password]={{password}}')
    assert.deepEqual(result.withheld, ['password'])
    assert.equal(result.passwordIncluded, false)
    assert.ok(!JSON.stringify(result).includes(SECRET))
  })
})

test('recipe_get：站点没存密码时占位符留空并提示', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', { ...OA, password: undefined })
    await saveRecipe(fixture)
    const result = await fixture.call('webvault_recipe_get', { site: 'oa', action: '查上周订单' })
    assert.equal(result.steps[2].text, '填 input[name=password]=')
    assert.deepEqual(result.missing, ['password'])
    assert.ok(result.warnings.some((line) => line.includes('还没存密码')))
  })
})

test('recipe_set：写操作配方默认被拒，打开 allowWritesInRecipes 之后才允许', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    await assert.rejects(
      () => saveRecipe(fixture, { readOnly: false }),
      /allowWritesInRecipes/,
    )
    const configured = await fixture.call('webvault_configure', { allowWritesInRecipes: true })
    assert.equal(configured.allowWritesInRecipes, true)
    const saved = await saveRecipe(fixture, { readOnly: false })
    assert.equal(saved.readOnly, false)
    const one = await fixture.call('webvault_recipe_get', { site: 'oa', action: '查上周订单' })
    assert.ok(one.warnings.some((line) => line.includes('不是只读')))
  })
})

test('recipe_set：步骤不能为空、必须带 confirm', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    await assert.rejects(() => saveRecipe(fixture, { steps: [] }), /至少要 1 步/)
    await assert.rejects(() => saveRecipe(fixture, { confirm: false }), /必须显式确认/)
    assert.deepEqual((await settingsOnDisk(fixture.dshHome)).recipes, {})
  })
})

test('recipe_remove：没有 confirm 就拒绝，配方还在', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    await saveRecipe(fixture)
    await assert.rejects(
      () => fixture.call('webvault_recipe_remove', { site: 'oa', action: '查上周订单' }),
      /必须显式确认/,
    )
    assert.equal((await fixture.call('webvault_recipe_list', {})).count, 1)
  })
})

test('configure：改的是设置文件，返回里密码只有布尔', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    const result = await fixture.call('webvault_configure', {
      defaultSite: 'oa', timeoutMs: 8000, allowWritesInRecipes: true,
    })
    assert.equal(result.defaultSite, 'oa')
    assert.equal(result.timeoutMs, 8000)
    assert.equal(result.allowWritesInRecipes, true)
    assert.deepEqual(result.configured, { oa: true })
    assert.deepEqual(result.changed, ['defaultSite', 'timeoutMs', 'allowWritesInRecipes'])
    assert.ok(!JSON.stringify(result).includes(SECRET))
    const onDisk = await settingsOnDisk(fixture.dshHome)
    assert.equal(onDisk.timeoutMs, 8000)
    assert.equal(onDisk.allowWritesInRecipes, true)
  })
})

test('status：路径、计数、凭据可用性；设置里没有秘密字段', async () => {
  await run({}, async (fixture) => {
    await fixture.call('webvault_site_set', OA)
    await saveRecipe(fixture)
    const result = await fixture.call('webvault_status', {})
    assert.equal(result.dshHome, fixture.dshHome)
    assert.equal(result.settingsFile, settingsFile(fixture.dshHome))
    assert.equal(result.settingsExists, true)
    assert.equal(result.siteCount, 1)
    assert.equal(result.recipeCount, 1)
    assert.deepEqual(result.sites, ['oa'])
    assert.equal(result.credentialsAvailable, true)
    assert.equal(result.settingsHasSecretFields, false)
    assert.ok(!JSON.stringify(result).includes(SECRET))
  })
})

test('没有 credentials 服务：站点与配方仍可读，只是永远报「未存密码」', async () => {
  await run({ noCredentials: true }, async (fixture) => {
    const saved = await fixture.call('webvault_site_set', { ...OA, password: undefined })
    assert.equal(saved.passwordStored, false)
    const listed = await fixture.call('webvault_site_list', {})
    assert.equal(listed.credentialsAvailable, false)
    assert.equal(listed.sites[0].configured, false)
    const one = await fixture.call('webvault_site_get', { site: 'oa', reveal: true })
    assert.equal(one.password, '')
    assert.equal(one.passwordConfigured, false)
    assert.match(one.hint, /credentials/)
  })
})

test('所有工具的返回值都是无损 JSON（过一个真实序列化往返）', async () => {
  await run({}, async (fixture) => {
    const results = []
    results.push(await fixture.call('webvault_site_set', OA))
    results.push(await fixture.call('webvault_site_set', { ...OA, username: 'alice2', password: undefined }))
    results.push(await fixture.call('webvault_site_get', { site: 'oa' }))
    results.push(await fixture.call('webvault_site_list', {}))
    results.push(await saveRecipe(fixture))
    results.push(await fixture.call('webvault_recipe_get', { site: 'oa', action: '查上周订单' }))
    results.push(await fixture.call('webvault_recipe_list', { site: 'oa' }))
    results.push(await fixture.call('webvault_configure', { timeoutMs: 5000 }))
    results.push(await fixture.call('webvault_status', {}))
    results.push(await fixture.call('webvault_recipe_remove', { site: 'oa', action: '查上周订单', confirm: true }))
    results.push(await fixture.call('webvault_site_remove', { site: 'oa', confirm: true }))
    results.forEach((value, index) => assertRoundTrip(value, `第 ${index + 1} 个返回值`))
    assert.equal(results.length, 11)
  })
})

test('注册可逆：disposer 一调，工具全摘掉（禁用/启用等同于重启）', async () => {
  await run({}, async (fixture) => {
    assert.equal(fixture.names().length, 10)
    fixture.dispose()
    assert.deepEqual(fixture.names(), [])
  })
})

test('apply()：能 effect 时把注册交给框架，卸载即整体摘除', async () => {
  const dshHome = await mkdtemp(path.join(tmpdir(), 'webvault-apply-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  try {
    const effects = []
    const disposers = []
    const ctx = cordisLikeCtx({ credentials: fakeCredentials() }, {
      effect: (callback, label) => {
        effects.push(label)
        disposers.push(callback())
      },
    })
    const registry = toolRegistry()
    const toolsCtx = new Proxy(ctx, {
      get(object, prop, receiver) {
        if (prop === 'tools') return registry.service
        return Reflect.get(object, prop, receiver)
      },
    })
    apply(toolsCtx, {})
    assert.deepEqual(effects, ['webvault: tools'])
    assert.deepEqual([...registry.tools.keys()].sort(), [...TOOL_NAMES].sort())
    for (const dispose of disposers) dispose()
    assert.equal(registry.tools.size, 0, '卸载后不能留下注册')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(dshHome, { recursive: true, force: true })
  }
})
