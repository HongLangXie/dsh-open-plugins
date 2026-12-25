/**
 * 接线测试：`agent/pre-step` 记住任务、`agent/request` 换模型、失败一律放行。
 *
 * 假 ctx 与公共夹具在 `harness.mjs`（同一份给 `channel-wiring.test.mjs` 用）：
 * 那里在 import 阶段就把 `DSH_HOME` 指到空临时目录，所以这些用例的结果不依赖本机装了哪些渠道。
 * 候选链 / 失败拉黑的接线测试在 `channel-wiring.test.mjs`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply, NOTICE_SECTION, TIER_ORDER } from '../index.js'
import {
  assertLossless,
  assertSingleTypes,
  childAgent,
  createHarness,
  ORIGINAL_CONFIG,
  preStepPayload,
  request,
  requestPayload,
  topAgent,
  withTask,
} from './harness.mjs'

// ───────────────────────── 顶层会话不动 ─────────────────────────

test('顶层会话：原样返回，一个字段都不改', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = topAgent()
  await withTask(harness, agent, '把这一整个模块重构成新架构，并发也要改')
  const result = await request(harness, agent)
  assert.equal(result, ORIGINAL_CONFIG, '必须是同一个对象：连复制都不该发生')
})

test('拿不到会话头部时不动（宁可这次没生效，也不要动主会话）', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = { session: {} }
  await withTask(harness, agent, '把这一整个模块重构成新架构')
  assert.equal(await request(harness, agent), ORIGINAL_CONFIG)
})

// ───────────────────────── 子智能体按难度换模型 ─────────────────────────

test('机械档：没有渠道状态时兜底到 TRAE 渠道的 Flash，并删掉继承来的 reasoningEffort', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = childAgent()
  await withTask(harness, agent, '把这几个变量改名：foo → bar')
  const result = await request(harness, agent)
  assert.notEqual(result, ORIGINAL_CONFIG)
  assert.equal(result.provider, 'trae')
  assert.equal(result.model, 'deepseek-v4.1-flash')
  assert.equal('reasoningEffort' in result, false)
  assert.equal(result.maxTokens, 2048, '非路由字段原样保留')
})

test('简单档：短文本、无关键词 → 兜底 TRAE 渠道的 Flash', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = childAgent()
  await withTask(harness, agent, '读一下 package.json，告诉我 version 是几')
  const result = await request(harness, agent)
  assert.equal(result.provider, 'trae')
  assert.equal(result.model, 'deepseek-v4.1-flash')
})

test('常规档：中等长度文本 → commandcode Flash', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = childAgent()
  await withTask(harness, agent, '请按下面的需求实现这个功能。'.repeat(30))
  const result = await request(harness, agent)
  // 常规档接了候选链：假 harness 没有 channelState → 候选全不可用 → 原样返回父级配置
  assert.equal(result, ORIGINAL_CONFIG)
})

test('复杂档：命中"重构" → Flash + reasoningEffort high', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = childAgent()
  await withTask(harness, agent, '把 b 模块重构成新的接口，再补测试')
  const result = await request(harness, agent)
  assert.equal(result.provider, 'commandcode')
  assert.equal(result.model, 'deepseek/deepseek-v4.1-flash')
  assert.equal(result.reasoningEffort, 'high')
})

test('疑难档：命中两个复杂关键词 → 不覆盖路由（原 cfg 原样返回，与主智能体同模型）', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = childAgent()
  await withTask(harness, agent, '做一次安全审计，顺带看看并发有没有竞态')
  const result = await request(harness, agent)
  assert.equal(result, ORIGINAL_CONFIG, '继承 = 一个字段都不改：必须是同一个对象')
  assert.equal(result.provider, 'commandcode')
  assert.equal(result.model, 'deepseek/deepseek-v4.1-flash')
  assert.equal(result.reasoningEffort, 'high')
})

test('疑难档：agent/request 返回的 config 与传入的 original 是同一个对象（identity）', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = childAgent()
  await withTask(harness, agent, '做一次安全审计，顺带看看并发有没有竞态')
  // 主智能体的路由故意选一个"不在阶梯里"的组合：只要有任何改写，identity 立刻断。
  const original = Object.freeze({
    provider: 'main-provider',
    model: 'main/model',
    reasoningEffort: 'medium',
    maxTokens: 1024,
  })
  const result = await harness.emit('agent/request', requestPayload(agent), () => Promise.resolve(original))
  assert.equal(result, original, '疑难档不覆盖路由：必须原样交回同一个对象')
})

test('还没收到任务文本 → 按回落档（normal），不猜难度', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = childAgent()
  const result = await request(harness, agent)
  assert.equal(result.provider, 'commandcode')
  assert.equal(result.model, 'deepseek/deepseek-v4.1-flash')
})

test('continuable 子智能体接到新任务：新的一轮（step 1）会覆盖判定', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = childAgent()
  await withTask(harness, agent, '读一下 README')
  assert.equal((await request(harness, agent)).model, 'deepseek-v4.1-flash')
  await withTask(harness, agent, '把整个仓库的鉴权模块重构掉，再做安全审计与迁移')
  const result = await request(harness, agent)
  assert.equal(result, ORIGINAL_CONFIG, '新任务判到疑难档时仍然继承主智能体（不升档）')
})

test('非首步的用户消息不覆盖任务文本（那是工具上下文，不是新任务）', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const agent = childAgent()
  await withTask(harness, agent, '读一下 README')
  await harness.emit(
    'agent/pre-step',
    preStepPayload(agent, '这是一条工具上下文：重构、并发、安全、迁移、审计', 2),
    () => Promise.resolve({ kind: 'enter', messages: [] }),
  )
  assert.equal((await request(harness, agent)).model, 'deepseek-v4.1-flash')
})

test('价格闸门：被拒的档回落到常规档（配置 denyAbove 把它压掉）', async () => {
  const harness = createHarness()
  apply(harness.ctx, {
    denyAbove: 1.0,
    ladder: { complex: { model: 'deepseek/deepseek-v4-pro' } },
  })
  const agent = childAgent()
  await withTask(harness, agent, '把 b 模块重构成新的接口')
  const result = await request(harness, agent)
  // 回落档 normal 也接了候选链：没有 channelState → 原样返回父级配置
  assert.equal(result, ORIGINAL_CONFIG)
})

test('目标档与回落档都被拒 → 原样返回（绝不回退到更贵的模型）', async () => {
  const harness = createHarness()
  apply(harness.ctx, { denyAbove: 0 })
  const agent = childAgent()
  await withTask(harness, agent, '把整个仓库重构成新架构')
  assert.equal(await request(harness, agent), ORIGINAL_CONFIG)
})

// ───────────────────────── 失败一律放行 ─────────────────────────

test('判定过程抛异常 → 返回原配置，且不把异常抛给宿主', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const exploding = {
    get session() {
      throw new Error('模拟拿不到会话头部')
    },
  }
  const result = await harness.emit('agent/request', { agent: exploding }, () => Promise.resolve(ORIGINAL_CONFIG))
  assert.equal(result, ORIGINAL_CONFIG)
  assert.ok(harness.warned.some((line) => line.includes('选模型失败')), '要留一条 warn，方便归因')
})

test('下游 next() 抛错必须原样抛回去（不能被本插件吞掉）', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const failure = new Error('下游解析失败')
  await assert.rejects(
    harness.emit('agent/request', requestPayload(childAgent()), () => Promise.reject(failure)),
    (error) => error === failure,
  )
})

test('enabled: false → 什么都不注册', () => {
  const harness = createHarness()
  apply(harness.ctx, { enabled: false })
  assert.equal(harness.listeners.size, 0)
  assert.equal(harness.registeredTools.length, 0)
  assert.equal(harness.registeredSections.length, 0)
})

// ───────────────────────── 只读工具 ─────────────────────────

test('工具 model_ladder：注册成功，schema 没有联合类型', () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const tool = harness.registeredTools.find((item) => item.name === 'model_ladder')
  assert.ok(tool, '必须注册 model_ladder')
  assert.equal(tool.parameters.additionalProperties, false)
  assertSingleTypes(tool.output.schema)
})

test('工具 model_ladder：五档表 + 价格 + 本次判定，返回值无损可序列化', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const tool = harness.registeredTools.find((item) => item.name === 'model_ladder')
  const value = await tool.execute({ text: '把 b 模块重构成新的接口', toolCalls: 3 }, { agent: childAgent() })

  assertLossless(value)
  assert.deepEqual(value.tiers.map((row) => row.tier), [...TIER_ORDER])
  assert.equal(value.tiers.length, 5)
  assert.equal(value.decision.tier, 'complex')
  // 复杂档接了候选链：假 harness 没有 channelState → 不改路由
  assert.equal(value.decision.applied, false)
  assert.equal(value.textSource, 'argument')
  // 只有一档被选中，而且就是复杂档
  // 复杂档接了候选链且假 harness 没有 channelState → 不改路由，所以没有任何档被选中
  assert.deepEqual(value.tiers.filter((row) => row.selected).map((row) => row.tier), [])
  // 价格表随行返回（价格会变，所以它只在工具里出现，不写进提示词）
  const hard = value.tiers.find((row) => row.tier === 'hard')
  assert.match(hard.label, /继承主智能体/, '疑难档在工具里要说清楚是继承，不是某个具体模型')
  assert.equal(hard.inputPrice, null, '继承档没有自己的价格')
  assert.equal(hard.outputPrice, null)
  assert.equal(hard.allowed, true)
  assert.equal(hard.selected, false)
  // 渲染成给模型看的文本，不能抛
  const blocks = tool.output.render({}, value)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /判定/)
})

test('工具 model_ladder：疑难档显示为"继承主智能体"，默认推荐里不再出现 v4-pro', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const tool = harness.registeredTools.find((item) => item.name === 'model_ladder')
  const value = await tool.execute({ text: '做一次安全审计，顺带看看并发有没有竞态' }, { agent: childAgent() })

  assert.equal(value.decision.tier, 'hard')
  assert.equal(value.decision.applied, false)
  assert.equal(value.decision.fallback, false)
  assert.equal(value.decision.entry, null)

  const hard = value.tiers.find((row) => row.tier === 'hard')
  assert.match(hard.label, /继承主智能体/)
  assert.equal(hard.selected, false)
  assert.equal(JSON.stringify(value).includes('deepseek-v4-pro'), false, '默认阶梯不再推荐 v4-pro')

  const text = tool.output.render({}, value).map((block) => block.text).join('\n')
  assert.match(text, /继承主智能体/, '给人/模型看的文本里也要写"继承"，不能显示成闸门拒绝')
  assert.match(text, /不做路由覆盖/)
  assert.doesNotMatch(text, /deepseek-v4-pro/)
  assert.doesNotMatch(text, /两档都被价格闸门拒/)
})

test('工具文字输出：继承档那一行写"—（继承主智能体）/ — / 继承"，不再显示空白路由或"价格未知"', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const tool = harness.registeredTools.find((item) => item.name === 'model_ladder')
  const value = await tool.execute({ text: '做一次安全审计，顺带看看并发有没有竞态' }, { agent: childAgent() })

  assert.equal(value.decision.inherit, true)
  const text = tool.output.render({}, value).map((block) => block.text).join('\n')

  // "采用"那句：写清楚是继承，而不是"采用：无（…）"
  assert.match(text, /\*\*疑难档：继承主智能体\*\*（不覆盖 provider\/model\/effort/)
  assert.doesNotMatch(text, /采用：无/)
  // 档位表里的 hard 行：路由/价格两列都要有明确占位，状态是"继承"
  const hardLine = text.split('\n').find((line) => line.trimStart().startsWith('hard '))
  assert.ok(hardLine, '档位表里必须有 hard 行')
  assert.match(hardLine, /—（继承主智能体）/, 'provider/model 列不许留空')
  assert.match(hardLine, /\s继承\s*$/, '状态列必须是"继承"（不是"可用"）')
  assert.doesNotMatch(hardLine, /价格未知/)
  assert.match(text, /继承主智能体/)
  assert.doesNotMatch(text, /deepseek-v4-pro/)
})

test('工具 model_ladder：不传 text 时用调用者自己的子任务；都没有就是空文本', async () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  const tool = harness.registeredTools.find((item) => item.name === 'model_ladder')
  const agent = childAgent()
  await withTask(harness, agent, '把这个模块重构成新接口')

  const fromAgent = await tool.execute({}, { agent })
  assert.equal(fromAgent.textSource, 'agent-task')
  assert.equal(fromAgent.decision.tier, 'complex')

  const empty = await tool.execute({}, { agent: undefined })
  assert.equal(empty.textSource, 'empty')
  assert.equal(empty.decision.tier, 'normal')
})

// ───────────────────────── 提示词段 ─────────────────────────

test('提示词段：全局注册、静态正文、order 可配', () => {
  const harness = createHarness()
  apply(harness.ctx, { noticeOrder: 42 })
  const section = harness.registeredSections.find((item) => item.name === NOTICE_SECTION)
  assert.ok(section, '必须注入解释段')
  assert.equal(section.order, 42)
  assert.equal(section.interpolate, false)
  const first = section.text()
  const second = section.text()
  assert.equal(first, second, '每次必须是同一个字符串（前缀缓存的前提）')
  assert.equal(/\d/.test(first), false, '段里不许有数字')
})

test('宿主没有 systemPrompt 时：工具照注册，选模型照工作，只 warn 一次', async () => {
  const harness = createHarness({ systemPromptAvailable: false })
  apply(harness.ctx, {})
  assert.equal(harness.registeredSections.length, 0)
  assert.equal(harness.registeredTools.length, 1)
  assert.ok(harness.warned.some((line) => line.includes('systemPrompt.section')))
  const agent = childAgent()
  await withTask(harness, agent, '读一下 README')
  assert.equal((await request(harness, agent)).model, 'deepseek-v4.1-flash')
})

// ───────────────────────── 可逆性 ─────────────────────────

test('卸载：effect 释放后监听器与注册项都清干净（禁用再启用 = 重启）', () => {
  const harness = createHarness()
  apply(harness.ctx, {})
  assert.ok(harness.listeners.get('agent/request')?.length === 1)
  assert.ok(harness.listeners.get('agent/error')?.length === 1, '失败拉黑①：agent/error')
  assert.ok(harness.listeners.get('session/event')?.length === 1, '失败拉黑②：turn/end 走 session/event')
  assert.ok(harness.registeredTools.length === 1)
  assert.ok(harness.registeredSections.length === 1)

  for (const effect of harness.effects) effect.dispose?.()

  assert.equal((harness.listeners.get('agent/request') ?? []).length, 0)
  assert.equal((harness.listeners.get('agent/pre-step') ?? []).length, 0)
  assert.equal((harness.listeners.get('agent/disposed') ?? []).length, 0)
  assert.equal((harness.listeners.get('agent/error') ?? []).length, 0)
  assert.equal((harness.listeners.get('session/event') ?? []).length, 0)
  assert.equal(harness.registeredTools.length, 0)
  assert.equal(harness.registeredSections.length, 0)
})

test('假 ctx 确实会拒绝未声明的服务（证明上面那些测试不是"假宽松"）', () => {
  const harness = createHarness()
  assert.throws(() => harness.ctx.credentials, /without inject/)
})
