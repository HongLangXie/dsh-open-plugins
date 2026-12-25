/**
 * 0.2.2 的两处回归（都是「不该静默」的问题）：
 *
 *   ① **能力闸门**：复杂档要 `reasoningEffort: high`，但 codearts 只声明 on/off、trae 根本没声明
 *      ——"发一个上游不认的档位"轻则被静默忽略（工具输出就成了假话），重则被当成非法请求拒掉。
 *      规矩：effort 只发给**声明支持**它的路由；要求 effort 时候选链**先挑支持的**；
 *      一条支持的都没有 → 路由照旧（最省优先不能被可选字段改写），只是不发，并写明为什么。
 *
 *   ② **候选全不可用必须可诊断**：把 `explainPick` 的逐条 `skipped`（未接入 / 已禁用 / 额度已过期 /
 *      最近失败过）一路带进 `reason` / `gateReason` / 工具输出，不许含糊成"没配全 provider/model"。
 *
 * 纯函数用例用注入的 `channelState` / `now`（不碰真实磁盘与时钟）；接线用例用 `harness.mjs`
 * 的假 ctx + 临时 `DSH_HOME`（理由见那边注释）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../index.js'
import { applyChoice, effortsForRoute, judgeTier, resolveTier, supportsEffort } from '../src/ladder.js'
import { DEFAULT_EFFORTS, normalizeEfforts, normalizeSettings } from '../src/settings.js'
import {
  account,
  childAgent,
  createHarness,
  request,
  withChannelAccounts,
  withTask,
} from './harness.mjs'

/** 2026-10-22 12:30 +08:00。 */
const NOW = Date.UTC(2026, 9, 22, 4, 30)
const HOUR = 3600_000
const DAY = 24 * HOUR
const FLASH = 'deepseek-v4.1-flash'

const channel = (expiresAt, enabled = true) => ({ enabled, expiresAt })
const allUsable = Object.freeze({
  codearts: channel(NOW + DAY),
  trae: channel(NOW + 13 * DAY),
  buddy: channel(NOW + 27 * DAY),
})
const context = (state = allUsable, extra = {}) => ({ channelState: state, now: NOW, ...extra })

// ───────────────────────── ① 能力表与查询 ─────────────────────────

test('能力表：codearts 只声明 on/off（所以 high 不发）、buddy 声明 high、commandcode 的 4.1 Flash 声明 high', () => {
  const settings = normalizeSettings()
  // codearts：适配器只认 on/off —— 这就是"复杂档把 high 发给 codearts"那个问题的根源。
  assert.deepEqual(effortsForRoute(settings, 'codearts', FLASH), ['on', 'off'])
  assert.equal(supportsEffort(settings, 'codearts', FLASH, 'high'), false)
  assert.equal(supportsEffort(settings, 'codearts', FLASH, 'off'), true)
  // buddy：产品目录声明 low/high/max
  assert.equal(supportsEffort(settings, 'buddy', FLASH, 'high'), true)
  // trae：**没声明**（目录里没这个字段，适配器只是盲转发）→ 不发，要放行必须显式声明
  assert.equal(supportsEffort(settings, 'trae', FLASH, 'high'), false)
  assert.deepEqual(effortsForRoute(settings, 'trae', FLASH), [])
  // 付费档：provider 自己的 KNOWN_EFFORTS 里有 high
  assert.equal(supportsEffort(settings, 'commandcode', 'deepseek/deepseek-v4.1-flash', 'high'), true)
  // 不要求 effort 时恒为真（连没登记的路由也一样）：这条闸门只管"发不发那个可选字段"
  assert.equal(supportsEffort(settings, 'trae', FLASH, undefined), true)
  assert.equal(supportsEffort(settings, 'unknown', 'unknown/model', null), true)
  assert.equal(supportsEffort(settings, 'unknown', 'unknown/model', 'high'), false)
})

test('normalizeEfforts：默认打底 + 逐条覆盖（不是整表替换）；空数组 = 显式声明"零档位"', () => {
  // 只加一行 trae，不该把 codearts / buddy 的声明挤掉
  const withTrae = normalizeEfforts({ 'trae/deepseek-v4.1-flash': ['low', ' high ', 'high', 42, ''] })
  assert.deepEqual(withTrae['trae/deepseek-v4.1-flash'], ['low', 'high'])
  assert.deepEqual(withTrae['codearts/deepseek-v4.1-flash'], ['on', 'off'], '逐条覆盖，其余默认行原样保留')
  assert.deepEqual(withTrae['buddy/deepseek-v4.1-flash'], ['low', 'high', 'max'])

  const narrowed = normalizeEfforts({ 'codearts/deepseek-v4.1-flash': ['on'] })
  assert.deepEqual(narrowed['codearts/deepseek-v4.1-flash'], ['on'])
  // 显式空数组 = "这条路由哪个档位都不支持"（与"没登记"是两件事，前者是明确的声明）
  const none = normalizeEfforts({ 'buddy/deepseek-v4.1-flash': [] })
  assert.deepEqual(none['buddy/deepseek-v4.1-flash'], [])
  // 非法值跳过那一条、保留默认；整表非法时仍是完整默认表
  assert.deepEqual(normalizeEfforts({ 'codearts/deepseek-v4.1-flash': 'high' })['codearts/deepseek-v4.1-flash'], ['on', 'off'])
  assert.deepEqual(Object.keys(normalizeEfforts('不是对象')).sort(), Object.keys(DEFAULT_EFFORTS).sort())
  // 默认表是冻结的，归一化结果不是同一份引用（改它不影响默认值）
  assert.notEqual(normalizeEfforts()['buddy/deepseek-v4.1-flash'], DEFAULT_EFFORTS['buddy/deepseek-v4.1-flash'])
})

test('复杂档：三条渠道都可用 → 命中 buddy（三条里唯一声明 high 的），high 真的发出去', () => {
  const settings = normalizeSettings()
  const choice = resolveTier(settings, 'complex', context())
  assert.equal(choice.applied, true)
  assert.equal(choice.source, 'candidates')
  assert.equal(choice.entry.provider, 'buddy')
  assert.equal(choice.entry.reasoningEffort, 'high')
  assert.equal(choice.effortSkipped, false)
  assert.equal(choice.effortNote, null)
  // 跳过的两条要写明原因，且顺序与原候选链一致
  assert.deepEqual(choice.skipped, [
    { provider: 'codearts', why: '未声明支持 reasoningEffort high' },
    { provider: 'trae', why: '未声明支持 reasoningEffort high' },
  ])
  assert.match(choice.reason, /候选链命中 buddy/)
  assert.match(choice.reason, /带 reasoningEffort high/)
  // 常规档不要求 effort：优先级一点没变（仍是最省的 codearts 在前）
  assert.equal(resolveTier(settings, 'normal', context()).entry.provider, 'codearts')
})

test('复杂档：没有任何渠道声明 high → 路由照旧最省优先，但 effort 不发，并把原因写出来', () => {
  const settings = normalizeSettings()
  // buddy 过期 → 剩下两条都不声明 high
  const noBuddy = { ...allUsable, buddy: channel(NOW - HOUR) }
  const choice = resolveTier(settings, 'complex', context(noBuddy))
  assert.equal(choice.applied, true)
  assert.equal(choice.entry.provider, 'codearts', '消掉一个"可选字段"不能改写渠道优先级')
  assert.equal(choice.entry.reasoningEffort, undefined)
  assert.equal(choice.effortSkipped, true)
  assert.match(choice.effortNote, /codearts\/deepseek-v4\.1-flash 未声明支持 reasoningEffort high/)
  assert.match(choice.reason, /本次不发该字段/)
  // 真的删掉，而不是发一个空值（宿主 deepFreeze，只能复制后改）
  const original = Object.freeze({ provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash', reasoningEffort: 'high' })
  const applied = applyChoice(original, choice.entry)
  assert.equal(applied.provider, 'codearts')
  assert.equal('reasoningEffort' in applied, false)
  assert.equal(original.reasoningEffort, 'high')
})

test('显式定渠道（没有候选链）：支持的照发，不支持的就不发', () => {
  const buddy = normalizeSettings({ ladder: { complex: { provider: 'buddy', model: FLASH } } })
  const ok = resolveTier(buddy, 'complex', context())
  assert.equal(ok.applied, true)
  assert.equal(ok.source, 'provider')
  assert.equal(ok.entry.reasoningEffort, 'high')
  assert.equal(ok.effortNote, null)

  const codearts = normalizeSettings({ ladder: { complex: { provider: 'codearts', model: FLASH } } })
  const dropped = resolveTier(codearts, 'complex', context())
  assert.equal(dropped.applied, true, 'effort 不支持**不影响**这一档能不能用（它不是价格闸门）')
  assert.equal(dropped.entry.provider, 'codearts')
  assert.equal(dropped.entry.reasoningEffort, undefined)
  assert.equal(dropped.effortSkipped, true)
  assert.match(dropped.reason, /未声明支持 reasoningEffort high/)

  // 配置里显式声明 trae 支持 high → 闸门立刻放行（"没声明"这件事是可配的，不是写死的）
  const declared = normalizeSettings({
    ladder: { complex: { provider: 'trae', model: FLASH } },
    efforts: { 'trae/deepseek-v4.1-flash': ['low', 'high', 'max'] },
  })
  const trae = resolveTier(declared, 'complex', context())
  assert.equal(trae.entry.reasoningEffort, 'high')
  assert.equal(trae.effortSkipped, false)
})

test('effort 不支持时：工具的档位行显示的是**实际会发**的 effort，并带一条 effortNote', () => {
  const settings = normalizeSettings()
  const noBuddy = { ...allUsable, buddy: channel(NOW - HOUR) }
  const row = judgeTier(settings, 'complex', context(noBuddy))
  assert.equal(row.allowed, true)
  assert.equal(row.provider, 'codearts')
  assert.equal(row.entry.reasoningEffort, undefined, '声称 high 而实际没发，就是工具在说假话')
  assert.equal(row.effortRequested, 'high', '但"这一档要求过 high"这件事也要看得见')
  assert.match(row.effortNote, /未声明支持 reasoningEffort high/)
  // buddy 可用时：要求 = 实际 = high，没有 note
  const supported = judgeTier(settings, 'complex', context())
  assert.equal(supported.entry.reasoningEffort, 'high')
  assert.equal(supported.effortNote, null)
})

// ───────────────────────── ② 候选全不可用：理由必须可诊断 ─────────────────────────

test('候选全不可用：reason / skipped 逐条点名"未接入 / 已禁用 / 额度已过期"', () => {
  const settings = normalizeSettings()
  const state = {
    codearts: channel(NOW + DAY, false), // 已禁用
    trae: channel(NOW - HOUR), // 额度已过期
    // buddy 缺条目 = 未接入
  }
  const choice = resolveTier(settings, 'mechanical', context(state))
  assert.deepEqual(choice.skipped, [
    { provider: 'codearts', why: '已禁用' },
    { provider: 'trae', why: '额度已过期' },
    { provider: 'buddy', why: '未接入' },
  ])
  // 三句都在 reason 里（这句是给模型/人看的，单说"没有可用渠道"等于没说）
  for (const why of ['已禁用', '额度已过期', '未接入']) assert.match(choice.reason, new RegExp(why))
  assert.match(choice.reason, /回落到兜底 provider/)
})

test('候选全不可用：被拉黑过的渠道也要点名"最近失败过"', () => {
  const settings = normalizeSettings()
  const isBlacklisted = (provider) => provider === 'codearts'
  const choice = resolveTier(settings, 'mechanical', context(allUsable, { isBlacklisted }))
  assert.equal(choice.entry.provider, 'trae', '被拉黑的跳过、换下一条')
  assert.deepEqual(choice.skipped, [{ provider: 'codearts', why: '最近失败过（10 分钟内跳过）' }])
  assert.match(choice.reason, /最近失败过/)
})

test('一个候选都不可用且这一档没有兜底 provider：理由不再含糊成"没配全 provider/model"', () => {
  // 手工造 settings：故意不写 provider（正常归一化不会产出这种形状，但函数必须能自证）
  const raw = {
    ladder: { special: { candidates: ['codearts'], model: FLASH, reasoningEffort: 'high' } },
    prices: { 'codearts/deepseek-v4.1-flash': { input: 0, output: 0 } },
    efforts: DEFAULT_EFFORTS,
    fallbackTier: 'normal',
    denyAbove: 2,
  }
  const judgment = judgeTier(raw, 'special', { channelState: {}, now: NOW })
  assert.equal(judgment.allowed, false)
  assert.equal(judgment.provider, undefined)
  assert.doesNotMatch(judgment.reason, /没配全/)
  assert.match(judgment.reason, /候选链一个都不可用/)
  assert.match(judgment.reason, /codearts：未接入/)

  const choice = resolveTier(raw, 'special', { channelState: {}, now: NOW })
  assert.equal(choice.applied, false)
  assert.equal(choice.provider, null)
  assert.match(choice.reason, /codearts：未接入/)
  assert.match(choice.reason, /且该档没有兜底 provider/)
  assert.match(choice.gateReason, /候选链没有可用渠道：codearts：未接入/)
})

test('候选命中了但没通过价格闸门：理由说的是"命中的那条没过闸门"，不是"候选链没有可用渠道"', () => {
  const settings = normalizeSettings({ ladder: { mechanical: { candidates: ['codearts'], model: 'unknown/model' } } })
  const choice = resolveTier(settings, 'mechanical', context())
  assert.equal(choice.applied, false)
  assert.match(choice.reason, /候选链命中的 codearts/)
  assert.match(choice.reason, /没过闸门/)
  assert.match(choice.reason, /unknown\/model 不在价格白名单里/)
  assert.deepEqual(choice.skipped, [], 'codearts 本身是可用的，没有任何候选被跳过')
})

// ───────────────────────── 接线：请求里到底带了什么 ─────────────────────────

test('接线：复杂档 + 三条渠道都在 → 请求走 buddy，且真的带 reasoningEffort high', async () => {
  await withChannelAccounts(
    [account('codearts', Date.now() + DAY), account('trae', Date.now() + 13 * DAY), account('buddy', Date.now() + 27 * DAY)],
    async () => {
      const harness = createHarness()
      apply(harness.ctx, {})
      const agent = childAgent()
      await withTask(harness, agent, '把 b 模块重构成新的接口，再补测试')
      const result = await request(harness, agent)
      assert.equal(result.provider, 'buddy')
      assert.equal(result.model, FLASH)
      assert.equal(result.reasoningEffort, 'high')
      assert.equal(result.maxTokens, 2048, '非路由字段原样保留')
    },
  )
})

test('接线：只有 codearts/trae 接上（都不声明 high）→ 走 codearts，reasoningEffort 被删掉', async () => {
  await withChannelAccounts(
    [account('codearts', Date.now() + DAY), account('trae', Date.now() + 13 * DAY)],
    async () => {
      const harness = createHarness()
      apply(harness.ctx, {})
      const agent = childAgent()
      await withTask(harness, agent, '把 b 模块重构成新的接口')
      const result = await request(harness, agent)
      assert.equal(result.provider, 'codearts')
      assert.equal(result.model, FLASH)
      assert.equal('reasoningEffort' in result, false, '不支持就不发：继承来的 high 必须删掉')
    },
  )
})

test('接线：工具输出把"跳过谁、为什么"全量带出来（不截断），没有任何渠道时也一样', async () => {
  await withChannelAccounts(null, async () => {
    const harness = createHarness({ systemPromptAvailable: false })
    apply(harness.ctx, {})
    const tool = harness.registeredTools.find((item) => item.name === 'model_ladder')
    const value = await tool.execute({ text: '把这几个变量改名：foo → bar' }, { agent: childAgent() })
    // 机械档的兜底 provider 是 trae（在价格白名单里）→ 覆盖照常发生；但"为什么不是 codearts"必须是看得见的。
    assert.equal(value.decision.applied, true)
    assert.equal(value.decision.source, 'fallback-provider')
    assert.equal(value.decision.entry, 'trae/deepseek-v4.1-flash')
    assert.deepEqual(value.decision.skippedChannels, [
      'codearts：未接入',
      'trae：未接入',
      'buddy：未接入',
    ])
    assert.match(value.decision.channelNote, /codearts：未接入/)
    const text = tool.output.render({}, value).map((block) => block.text).join('\n')
    assert.match(text, /跳过：codearts：未接入；trae：未接入；buddy：未接入/)
  })
})