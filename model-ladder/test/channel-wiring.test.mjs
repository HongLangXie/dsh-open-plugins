/**
 * 候选链接线测试：插件真的会按 `state.json` 挑渠道，并在失败后短期拉黑。
 *
 * 需求：**按实际情况自动推荐先用哪个渠道，不可用时再用下一个。**
 * 这里验的是**接线**（env → 读盘 → resolveTier → 请求配置），不是纯函数（那在 channels.test.mjs）。
 * 假 ctx 与临时 DSH_HOME 夹具来自 `harness.mjs`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../index.js'
import {
  account,
  assertLossless,
  CHANNELS,
  childAgent,
  createHarness,
  DAY,
  HOUR,
  NOW,
  request,
  withChannelAccounts,
  withTask,
} from './harness.mjs'

// ───────────────────────── 候选链：按渠道真实可用性挑 ─────────────────────────

test('机械档：三条渠道都有效 → 挑最省的 codearts', async () => {
  await withChannelAccounts(CHANNELS, async () => {
    const harness = createHarness()
    apply(harness.ctx, {})
    const agent = childAgent()
    await withTask(harness, agent, '把这几个变量改名：foo → bar')
    const result = await request(harness, agent)
    assert.equal(result.provider, 'codearts', 'codearts 是 benefit 每日免费额度，最省')
    assert.equal(result.model, 'deepseek-v4.1-flash')
    assert.equal('reasoningEffort' in result, false)
  })
})

test('机械档：codearts 的 access token 过期 → 自动退到 trae（仍用免费渠道，不跳常规档）', async () => {
  const expiredCodearts = [
    account('codearts', NOW - HOUR),
    account('trae', NOW + 13 * DAY),
    account('buddy', NOW + 27 * DAY),
  ]
  await withChannelAccounts(expiredCodearts, async () => {
    const harness = createHarness()
    apply(harness.ctx, {})
    const agent = childAgent()
    await withTask(harness, agent, '把这几个变量改名：foo → bar')
    const result = await request(harness, agent)
    assert.equal(result.provider, 'trae')
    assert.equal(result.model, 'deepseek-v4.1-flash')
    assert.equal(result.provider, 'trae', '不许因为 codearts 过期就换成付费的 commandcode')
  })
})

test('机械档：三条全过期 → 回落到兜底 provider（trae），请求照常发出', async () => {
  const allExpired = [
    account('codearts', NOW - HOUR),
    account('trae', NOW - DAY),
    account('buddy', NOW - DAY),
  ]
  await withChannelAccounts(allExpired, async () => {
    const harness = createHarness()
    apply(harness.ctx, {})
    const agent = childAgent()
    await withTask(harness, agent, '把这几个变量改名：foo → bar')
    assert.equal((await request(harness, agent)).provider, 'trae')
  })
})

test('机械档：没有 state.json（另一台机器没装 our-free-model）→ 兜底 trae，插件照常工作', async () => {
  await withChannelAccounts(null, async () => {
    const harness = createHarness()
    apply(harness.ctx, {})
    const agent = childAgent()
    await withTask(harness, agent, '把这几个变量改名：foo → bar')
    assert.equal((await request(harness, agent)).provider, 'trae')
  })
})

// ───────────────────────── 失败拉黑 ─────────────────────────

test('失败拉黑：本轮限流（agent/error）→ 下一次自动换下一条候选', async () => {
  await withChannelAccounts(CHANNELS, async () => {
    const harness = createHarness()
    apply(harness.ctx, {})
    const agent = childAgent()
    await withTask(harness, agent, '把这几个变量改名：foo → bar')
    assert.equal((await request(harness, agent)).provider, 'codearts')

    const error = Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT' })
    await harness.emit('agent/error', { agent, error })

    assert.equal((await request(harness, agent)).provider, 'trae', '10 分钟内跳过刚失败的渠道')
  })
})

test('失败拉黑：turn/end 的 reason.kind=error（走 session/event）也认，按会话 id 认领渠道', async () => {
  await withChannelAccounts(CHANNELS, async () => {
    const harness = createHarness()
    apply(harness.ctx, {})
    const agent = childAgent('child-session-1')
    await withTask(harness, agent, '把这几个变量改名：foo → bar')
    assert.equal((await request(harness, agent)).provider, 'codearts')
    harness.emitArgs( 'session/event', { header: { id: 'child-session-1' } }, {
      type: 'turn/end',
      seq: 3,
      time: Date.now(),
      data: { turn: 1, reason: { kind: 'error', error: { code: 'SERVER', status: 503 } } },
    })

    assert.equal((await request(harness, agent)).provider, 'trae')
  })
})

test('失败拉黑：AUTH / 人主动打断 不拉黑（那不是"渠道临时不行"）', async () => {
  await withChannelAccounts(CHANNELS, async () => {
    const harness = createHarness()
    apply(harness.ctx, {})
    const agent = childAgent('child-session-2')
    await withTask(harness, agent, '把这几个变量改名：foo → bar')
    assert.equal((await request(harness, agent)).provider, 'codearts')

    const auth = Object.assign(new Error('bad key'), { code: 'AUTH', status: 401 })
    await harness.emit('agent/error', { agent, error: auth })
    harness.emitArgs( 'session/event', { header: { id: 'child-session-2' } }, {
      type: 'turn/end',
      data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })

    assert.equal((await request(harness, agent)).provider, 'codearts', '账号问题不是渠道问题，不拉黑')
  })
})

// ───────────────────────── 工具里的候选链信息 ─────────────────────────

test('工具 model_ladder：返回值里能看到"候选链命中谁、为什么"，渲染文本也有渠道那行', async () => {
  await withChannelAccounts(CHANNELS, async () => {
    const harness = createHarness()
    apply(harness.ctx, {})
    const tool = harness.registeredTools.find((item) => item.name === 'model_ladder')
    const value = await tool.execute({ text: '把这几个变量改名：foo → bar' }, { agent: childAgent() })

    assertLossless(value)
    assert.equal(value.decision.tier, 'mechanical')
    assert.equal(value.decision.source, 'candidates')
    assert.equal(value.decision.entry, 'codearts/deepseek-v4.1-flash')
    assert.match(value.decision.channelNote, /候选链命中 codearts/)
    assert.equal(value.decision.applied, true)
    // 档位表里 mechanical 行显示的就是"现在会用"的渠道
    const row = value.tiers.find((item) => item.tier === 'mechanical')
    assert.equal(row.provider, 'codearts')
    assert.equal(row.selected, true)

    const text = tool.output.render({}, value).map((block) => block.text).join('\n')
    assert.match(text, /渠道：.*候选链命中 codearts/)
  })
})

test('工具 model_ladder：兜底 provider 也进返回值（source=fallback-provider）', async () => {
  await withChannelAccounts(null, async () => {
    const harness = createHarness()
    apply(harness.ctx, {})
    const tool = harness.registeredTools.find((item) => item.name === 'model_ladder')
    const value = await tool.execute({ text: '把这几个变量改名：foo → bar' }, { agent: childAgent() })
    assertLossless(value)
    assert.equal(value.decision.source, 'fallback-provider')
    assert.equal(value.decision.entry, 'trae/deepseek-v4.1-flash')
    assert.match(value.decision.channelNote, /回落到兜底 provider trae/)
  })
})
