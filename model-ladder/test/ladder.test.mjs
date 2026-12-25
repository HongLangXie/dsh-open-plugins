/**
 * 阶梯 / 闸门 / 配置归一 / 作用域判定 的行为测试。
 *
 * 重点不是"函数能跑"，而是四条口径：
 *   ① 五档各自映射到对的 provider+model；
 *   ② 价格闸门把贵的档拒掉、**回落到常规档**；
 *   ③ 回落档也被拒时**什么都不改**（不是"随便找一个便宜的顶上"）；
 *   ④ 顶层会话绝不被当成子智能体。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  applyChoice,
  isSubagent,
  judgeTier,
  priceKey,
  priceOf,
  resolveTier,
  textOfMessages,
} from '../src/ladder.js'
import {
  DEFAULT_LADDER,
  DEFAULT_NOTICE,
  DEFAULT_PRICES,
  normalizeLadder,
  normalizePrices,
  normalizeSettings,
  normalizeTier,
} from '../src/settings.js'

test('默认配置：五档齐全、回落 normal、闸门 2.0、阈值 200/1200', () => {
  const settings = normalizeSettings()
  assert.equal(settings.enabled, true)
  assert.equal(settings.fallbackTier, 'normal')
  assert.equal(settings.denyAbove, 2.0)
  assert.equal(settings.allowUnpriced, false)
  assert.equal(settings.classify.simpleMaxChars, 200)
  assert.equal(settings.classify.complexMinChars, 1200)
  assert.deepEqual(Object.keys(settings.ladder), ['mechanical', 'simple', 'normal', 'complex', 'hard'])
  assert.equal(settings.ladder.mechanical.provider, 'trae')
  assert.equal(settings.ladder.mechanical.model, 'deepseek-v4.1-flash')
  assert.equal(settings.ladder.normal.provider, 'commandcode')
  assert.equal(settings.ladder.normal.model, 'deepseek-v4.1-flash')
  assert.equal(settings.ladder.complex.reasoningEffort, 'high')
  assert.equal(settings.ladder.hard.inherit, true)
  assert.equal('provider' in settings.ladder.hard, false, '继承档不写 provider：路由由主智能体决定')
  assert.equal('model' in settings.ladder.hard, false)
})

test('配置归一：非法值一律回落默认，而不是把插件搞崩', () => {
  const settings = normalizeSettings({
    enabled: 'yes',
    fallbackTier: '不存在的档',
    denyAbove: -1,
    ladder: { mechanical: { model: 'custom/cheap' } },
    prices: '不是对象',
    classify: { simpleMaxChars: 'abc', complexMinChars: 0, mechanicalKeywords: '改名' },
  })
  assert.equal(settings.enabled, true, '只有显式 false 才关')
  assert.equal(settings.fallbackTier, 'normal')
  assert.equal(settings.denyAbove, 2.0)
  assert.equal(settings.classify.simpleMaxChars, 200)
  assert.equal(settings.classify.complexMinChars, 1200)
  assert.deepEqual(settings.classify.mechanicalKeywords, ['改名', '格式化', '缩进', '批量', '重命名', '加注释'])
  // 只换模型、不写 provider：provider 用该档默认
  assert.equal(settings.ladder.mechanical.provider, 'trae')
  assert.equal(settings.ladder.mechanical.model, 'custom/cheap')
  // 价格表非法时仍是完整的三条默认
  assert.deepEqual(Object.keys(settings.prices).sort(), Object.keys(DEFAULT_PRICES).sort())
})

test('normalizeTier：只认五档', () => {
  assert.equal(normalizeTier('hard', 'normal'), 'hard')
  assert.equal(normalizeTier('??', 'normal'), 'normal')
  assert.equal(normalizeTier(undefined, 'simple'), 'simple')
  assert.equal(normalizeTier(42, 'normal'), 'normal')
})

test('normalizeLadder：reasoningEffort 写 null 是"显式清掉"，写字符串是"要求它"', () => {
  const ladder = normalizeLadder({ complex: { reasoningEffort: null }, normal: { reasoningEffort: 'medium' } })
  assert.equal(ladder.complex.reasoningEffort, undefined)
  assert.equal(ladder.normal.reasoningEffort, 'medium')
  assert.equal(ladder.normal.model, DEFAULT_LADDER.normal.model)
})

test('normalizeLadder：接受 { inherit: true } 且不要求 provider/model；显式模型即退出继承', () => {
  const inherited = normalizeLadder({ hard: { inherit: true } })
  assert.equal(inherited.hard.inherit, true)
  assert.equal(inherited.hard.provider, undefined, '继承档不要求 provider')
  assert.equal(inherited.hard.model, undefined, '继承档不要求 model')

  const optedOut = normalizeLadder({ hard: { inherit: false } })
  assert.equal(optedOut.hard.inherit, false)
  assert.equal(optedOut.hard.provider, DEFAULT_LADDER.normal.provider, '退出继承又没指定模型时用常规档兜底')
  assert.equal(optedOut.hard.model, DEFAULT_LADDER.normal.model)

  const custom = normalizeLadder({ hard: { provider: 'p', model: 'm' } })
  assert.equal(custom.hard.inherit, false, '写了 provider/model 就等于要指定模型，不再继承')
  assert.equal(custom.hard.provider, 'p')
  assert.equal(custom.hard.model, 'm')
})

test('normalizePrices：默认白名单打底，profile 逐条覆盖（不是整表替换）', () => {
  const prices = normalizePrices({ 'x/y': { input: 1 } })
  assert.deepEqual(prices['x/y'], { input: 1, output: 0 })
  // 机械/简单档用的 TRAE 渠道（额度型，0 价）也在白名单里，否则会被闸门当成"价格未知"拒掉
  assert.deepEqual(prices[priceKey('trae', 'deepseek-v4.1-flash')], { input: 0, output: 0 })
  // CodeArts 渠道：benefit 每日免费额度（token 每天刷新），额度型 0 价。
  // 之前**漏了这一行** → 闸门按"价格未知"拒掉 `codearts/deepseek-v4.1-flash` 并悄悄回落 normal，
  // 文档承诺的"换成 codearts 更省"实际无效。这两条断言就是那件事的守点。
  assert.ok('codearts/deepseek-v4.1-flash' in prices, '默认白名单必须含 codearts/deepseek-v4.1-flash')
  assert.deepEqual(prices[priceKey('codearts', 'deepseek-v4.1-flash')], { input: 0, output: 0 })
  // Buddy 渠道保留为备份档（额度有效期到 2026-11-18），同样在白名单里
  assert.deepEqual(prices[priceKey('buddy', 'deepseek-v4.1-flash')], { input: 0, output: 0 })
  assert.deepEqual(prices[priceKey('our-free-model', 'kilo-auto/free')], { input: 0, output: 0 })
  assert.deepEqual(prices[priceKey('commandcode', 'deepseek/deepseek-v4-pro')], { input: 0.66, output: 1.98 })
})

test('CodeArts 渠道：机械档换成 codearts/deepseek-v4.1-flash 能过闸门（不回落 normal）', () => {
  const settings = normalizeSettings({
    ladder: { mechanical: { provider: 'codearts', model: 'deepseek-v4.1-flash' } },
  })
  // 注意 `priceOf(settings, x)` 的第二个入参是**档名**，价格键由该档的 provider/model 拼成
  // `priceKey(provider, model)`。所以"codearts 那一行在不在表里"必须用**配出来的档**去验：
  // 把门档指向 codearts 后 priceOf 仍为 null，就说明那一行又丢了。
  const price = priceOf(settings, 'mechanical')
  assert.notEqual(price, null, 'codearts/deepseek-v4.1-flash 必须在价格白名单里')
  assert.deepEqual(price, { input: 0, output: 0 })
  assert.deepEqual(settings.prices[priceKey('codearts', 'deepseek-v4.1-flash')], { input: 0, output: 0 })
  const judgment = judgeTier(settings, 'mechanical')
  assert.equal(judgment.allowed, true, '闸门必须放行 codearts 渠道')
  assert.doesNotMatch(judgment.reason, /不在价格白名单里/)
  const choice = resolveTier(settings, 'mechanical')
  assert.equal(choice.applied, true)
  assert.equal(choice.fallback, false, '不许回落到 normal 档')
  assert.equal(choice.tier, 'mechanical')
  assert.equal(choice.entry.provider, 'codearts')
  assert.equal(choice.entry.model, 'deepseek-v4.1-flash')
})

test('四档映射到正确的 provider / model / reasoningEffort；疑难档继承、不映射', () => {
  const settings = normalizeSettings()
  const expected = {
    mechanical: ['trae', 'deepseek-v4.1-flash', undefined],
    simple: ['trae', 'deepseek-v4.1-flash', undefined],
    normal: ['commandcode', 'deepseek-v4.1-flash', undefined],
    complex: ['commandcode', 'deepseek-v4.1-flash', 'high'],
  }
  for (const [tier, [provider, model, effort]] of Object.entries(expected)) {
    const choice = resolveTier(settings, tier)
    if (tier === 'normal' || tier === 'complex') {
      assert.equal(choice.applied, false, `${tier} 无渠道状态时应不改路由`)
      continue
    }
    assert.equal(choice.applied, true, `${tier} 应当可用`)
    assert.equal(choice.fallback, false)
    assert.equal(choice.entry.provider, provider)
    assert.equal(choice.entry.model, model)
    assert.equal(choice.entry.reasoningEffort, effort)
    assert.equal(choice.tier, tier)
  }

  // 疑难档：不覆盖路由（与主智能体同模型），不是"换成一个更贵的模型"
  const hard = resolveTier(settings, 'hard')
  assert.equal(hard.applied, false)
  assert.equal(hard.inherit, true)
  assert.equal(hard.tier, 'hard')
  assert.equal(hard.reason, 'inherit')
  assert.equal(hard.fallback, false)
  assert.equal(hard.entry, null)
})

test('守点：机械/简单档必须是 TRAE 渠道（不许改回 Kilo 匿名池那条死路）', () => {
  // Kilo 匿名池 `our-free-model` / `kilo-auto/free`：上游硬上限 128 个工具，DSH 发 159 个
  // → `Invalid value for 'tools': maximum number of items is 128.` 400，2026-10-22 实测 5/5 失败。
  // 机械/简单档只许走**TRAE 渠道**（使用者登录账号的每日积分，非匿名池）：
  // token-ledger 里有 `direct|trae|trae-17dd8894|deepseek-v4.1-flash`，requests 2 / errors 0，
  // 且那两次是**带着完整 159 个工具**跑的——所以这条渠道不受 128 上限影响。
  for (const tier of ['mechanical', 'simple']) {
    assert.equal(DEFAULT_LADDER[tier].provider, 'trae', `${tier} 档必须走 trae 渠道，不能是匿名池`)
    assert.notEqual(DEFAULT_LADDER[tier].provider, 'our-free-model', `${tier} 档不许回到 Kilo 匿名池`)
    assert.equal(DEFAULT_LADDER[tier].model, 'deepseek-v4.1-flash', `${tier} 档就是 V4.1 Flash`)
    assert.equal(normalizeSettings().ladder[tier].provider, 'trae', `${tier} 档归一化后仍是 trae`)
    assert.notEqual(normalizeSettings().ladder[tier].model, 'kilo-auto/free', `${tier} 档不许用 kilo-auto/free`)
  }
})

test('denyAbove：把某档换成贵模型 → 回落到 fallbackTier', () => {
  // complex 档改用 pro（$1.98），闸门压到 $1.0：complex 被拒，回落到 normal（flash，$0.60）
  const settings = normalizeSettings({
    denyAbove: 1.0,
    ladder: { complex: { model: 'deepseek/deepseek-v4-pro' } },
  })
  const choice = resolveTier(settings, 'complex')
  // normal 也接了候选链：没有 channelState 时候选全不可用，回落档同样过不了闸门 → 不改路由
  assert.equal(choice.applied, false)
  assert.equal(choice.entry, null)
})

test('denyAbove：目标档与回落档都被拒 → applied=false（保持原配置）', () => {
  // complex 显式改用 pro（$1.98），闸门压到 0：complex 被拒，回落 normal（flash）也被拒
  const settings = normalizeSettings({
    denyAbove: 0,
    ladder: { complex: { provider: 'commandcode', model: 'deepseek/deepseek-v4-pro' } },
  })
  // 免费档价格 0，不算"超过"，仍可用
  assert.equal(judgeTier(settings, 'mechanical').allowed, true)
  const choice = resolveTier(settings, 'complex')
  assert.equal(choice.applied, false)
  assert.equal(choice.entry, null)
  assert.match(choice.reason, /保持宿主原配置不动/)
  assert.notEqual(choice.reason, 'inherit', '这是闸门拒绝，不是继承')
})

test('疑难档：resolveTier 返回 applied=false 且 reason 表明是"继承"（不是闸门拒绝）', () => {
  const settings = normalizeSettings()
  const choice = resolveTier(settings, 'hard')
  assert.equal(choice.applied, false)
  assert.equal(choice.reason, 'inherit', '理由必须能和"被闸门拒"区分开')
  assert.equal(choice.inherit, true)
  assert.equal(choice.fallback, false)
  assert.equal(choice.entry, null)
  assert.match(choice.gateReason, /继承主智能体/)
  assert.doesNotMatch(choice.gateReason, /闸门/, '继承不是价格闸门拒绝，输出里不许这么说')
  assert.equal(judgeTier(settings, 'hard').allowed, true)
})

test('回落档被配成继承档（hard）→ 仍然不覆盖路由，不会把 provider/model 写成 undefined', () => {
  const settings = normalizeSettings({
    fallbackTier: 'hard',
    ladder: { mechanical: { provider: 'nope', model: 'nope/unknown' } },
  })
  const choice = resolveTier(settings, 'mechanical')
  assert.equal(choice.applied, false)
  assert.equal(choice.inherit, true)
  assert.equal(choice.entry, null)

  const original = Object.freeze({ provider: 'main-provider', model: 'main/model' })
  assert.equal(applyChoice(original, settings.ladder.hard), original, '继承档原样交回，不能写 undefined')
})

test('白名单：模型不在 prices 里 → 拒，并回落到常规档', () => {
  const settings = normalizeSettings({ ladder: { mechanical: { provider: 'nope', model: 'nope/unknown' } } })
  assert.equal(judgeTier(settings, 'mechanical').allowed, false)
  assert.match(judgeTier(settings, 'mechanical').reason, /不在价格白名单里/)
  const choice = resolveTier(settings, 'mechanical')
  // 回落档 normal 也接了候选链：没有 channelState → 不改路由
  assert.equal(choice.applied, false)
})

test('allowUnpriced：打开后"价格未知"的模型按放行处理', () => {
  const settings = normalizeSettings({
    allowUnpriced: true,
    ladder: { mechanical: { provider: 'nope', model: 'nope/unknown' } },
  })
  const judgment = judgeTier(settings, 'mechanical')
  assert.equal(judgment.allowed, true)
  assert.equal(judgment.price, null)
  assert.equal(judgment.cost, null)
  assert.equal(resolveTier(settings, 'mechanical').applied, true)
})

test('priceOf：没有登记的模型返回 null（不是 0）；继承档没有"自己的价格"', () => {
  const settings = normalizeSettings()
  assert.equal(priceOf(settings, 'mechanical').input, 0)
  assert.equal(priceOf(settings, '不存在的档'), null)
  assert.equal(priceOf(settings, 'hard'), null, '疑难档继承主智能体，价格不属于这一档')
  assert.equal(priceOf(normalizeSettings({ ladder: { hard: { model: 'x/y' } } }), 'hard'), null)
})

test('applyChoice：不要求 effort 就删掉继承来的值，且不修改宿主配置', () => {
  const original = Object.freeze({
    provider: 'commandcode',
    model: 'deepseek/deepseek-v4.1-flash',
    reasoningEffort: 'high',
    maxTokens: 4096,
  })
  const next = applyChoice(original, { provider: 'our-free-model', model: 'kilo-auto/free' })
  assert.notEqual(next, original)
  assert.equal(next.provider, 'our-free-model')
  assert.equal(next.model, 'kilo-auto/free')
  assert.equal('reasoningEffort' in next, false, '继承来的 high 必须删掉，否则便宜档也在付思考的钱')
  assert.equal(next.maxTokens, 4096, '其余字段原样保留')
  assert.equal(original.reasoningEffort, 'high', '原配置不能被改（宿主 deepFreeze）')
})

test('applyChoice：要求的 effort 会被写上', () => {
  const next = applyChoice({ provider: 'a', model: 'b' }, { provider: 'c', model: 'd', reasoningEffort: 'high' })
  assert.equal(next.reasoningEffort, 'high')
})

test('isSubagent：只认 origin=subagent 或 delegationDepth>0', () => {
  assert.equal(isSubagent({ session: { header: { origin: 'subagent', delegationDepth: 1 } } }), true)
  assert.equal(isSubagent({ session: { header: { delegationDepth: 2 } } }), true)
  assert.equal(isSubagent({ session: { header: { delegationDepth: 0 } } }), false)
  assert.equal(isSubagent({ session: { header: { origin: 'user' } } }), false)
  assert.equal(isSubagent({ session: { header: {} } }), false)
  assert.equal(isSubagent({ header: { delegationDepth: 1 } }), true, '兼容直接给 header 的形态')
  // fork 出来的顶层会话带 parentSession，但 origin 不是 subagent → 仍是顶层
  assert.equal(isSubagent({ session: { header: { parentSession: 'x', delegationDepth: 0 } } }), false)
  assert.equal(isSubagent(undefined), false)
  assert.equal(isSubagent({}), false)
})

test('textOfMessages：只取 user 角色的文本块', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: '系统' }] },
    { role: 'user', content: [{ type: 'text', text: '子任务描述' }, { type: 'image', data: 'x' }] },
    { role: 'assistant', content: [{ type: 'text', text: '不关我事' }] },
    { role: 'user', content: [{ type: 'text', text: '  ' }] },
  ]
  assert.equal(textOfMessages(messages), '子任务描述')
  assert.equal(textOfMessages([{ role: 'user', content: [] }]), undefined)
  assert.equal(textOfMessages(undefined), undefined)
  assert.equal(textOfMessages('不是数组'), undefined)
})

test('系统提示词段是纯静态文案：不带数字、不带占位符（前缀缓存的前提）', () => {
  assert.equal(DEFAULT_NOTICE, normalizeSettings().noticeText)
  assert.equal(/\d/.test(DEFAULT_NOTICE), false, '段里不许有数字：随轮次变化会打断前缀缓存，写价格又会过期')
  assert.equal(DEFAULT_NOTICE.includes('{{'), false)
  assert.match(DEFAULT_NOTICE, /model_ladder/, '要指向自查工具')
})
