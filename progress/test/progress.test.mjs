/**
 * progress 测试：纯函数判定 + 宿主半边接线（假 ctx，不起真宿主）。
 *
 * 最要紧的四条：
 *   1. 正常换着工具干活**不报**（不能把长活误判成打转）；
 *   2. 重复同一调用、结果也不变 → 报 `watch` / `loop`；
 *   3. 提醒走 `agent.inject()`（不唤醒新回合），**绝不**调 `cancel` / `steer`；
 *   4. 提醒消息带 `id`、`source.kind === 'plugin'`（平台验证过的形状）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULTS,
  LEVEL_LOOP,
  LEVEL_OK,
  LEVEL_WATCH,
  applySessionEvent,
  buildReminder,
  callSignature,
  describeState,
  emptySession,
  evaluateWindow,
  normalizeArgs,
  normalizeConfig,
  normalizeText,
  resultSignature,
} from '../src/detect.js'
import { apply, buildReminderMessage } from '../index.js'

const T0 = 1_700_000_000_000

const ev = (type, data, time = T0) => ({ type, seq: 1, time, data })
const turnStart = (turn = 1) => ev('turn/start', { turn })
const stepStart = (step) => ev('step/start', { turn: 1, step })
const call = (id, name, args, step = 1) => ev('tool/call', { turn: 1, step, callId: id, name, arguments: JSON.stringify(args) })
const result = (id, text, step = 1) => ev('tool/result', { turn: 1, step, message: { role: 'tool', content: [{ type: 'text', text }], toolCallId: id } })
const assistant = (step, { text = '', call = false } = {}) => ev('assistant/message', {
  turn: 1, step, message: { role: 'assistant', content: [
    ...(text ? [{ type: 'text', text }] : []),
    ...(call ? [{ type: 'tool-call', id: 'c', name: 'x', arguments: '{}' }] : []),
  ] },
})

/** 跑一串事件，返回最后状态与提醒列表。 */
function run(events, config = DEFAULTS) {
  let state = emptySession('s1')
  const reminders = []
  for (const event of events) {
    const r = applySessionEvent(state, event, T0, config)
    state = r.state
    if (r.reminder) reminders.push(r.reminder)
  }
  return { state, reminders }
}

test('归一：数字变 #、空白折叠、对象键排序（数值原样保留）', () => {
  assert.equal(normalizeText('tick 42.txt'), 'tick #.txt')
  const norm = normalizeArgs({ b: 2, a: 1 })
  assert.equal(norm.a, 1, '数值类型要原样保留（变成字符串会与字符串键不一致）')
  assert.equal(Object.keys(norm).join(','), 'a,b', '对象键排序')
  assert.equal(callSignature('pwsh', { command: "Get-ChildItem probe-123 | sort", timeoutMs: 30000 }).includes('#'), true)
  assert.equal(resultSignature([{ type: 'text', text: 'exited=false 42' }]), 'exited=false #')
})

test('正常换着调用：窗口里 10 种不同调用、10 种不同结果 → 正常，不提醒', () => {
  const events = [turnStart(1)]
  for (let i = 0; i < 30; i++) {
    events.push(assistant(i + 1, { call: true }))
    events.push(call('c' + i, 'pwsh', { command: 'echo ' + String.fromCharCode(65 + (i % 26)) + ' ' + 'abc'.repeat(i % 3) + i }, i + 1))
    events.push(result('c' + i, 'out ' + String.fromCharCode(65 + (i % 26)) + ' ' + i, i + 1))
  }
  const { reminders, state } = run(events)
  assert.equal(reminders.length, 0, '换着做法干活不能误报')
  assert.equal(state.level, LEVEL_OK)
})

test('重复同一调用且结果不变：连续 5 次 → watch，继续到窗口打转 → loop，提醒带上卡点与下一步', () => {
  const events = [turnStart(1)]
  for (let i = 0; i < 12; i++) {
    events.push(assistant(i + 1, { call: true }))
    events.push(call('c' + i, 'pwsh', { command: "Get-ChildItem probe-* | sort", timeoutMs: 15000 }, i + 1))
    events.push(result('c' + i, 'exited=False\r\nno log\r\n', i + 1))
  }
  const { reminders, state } = run(events)
  assert.ok(reminders.length >= 2, `应先 watch 再 loop，实际 ${reminders.length} 条`)
  assert.equal(reminders[0].level, LEVEL_WATCH)
  assert.ok(reminders.some((r) => r.level === LEVEL_LOOP), '应判到原地打转')
  assert.match(reminders.find((r) => r.level === LEVEL_LOOP).text, /原地打转/)
  assert.match(reminders.find((r) => r.level === LEVEL_LOOP).text, /下一步/)
  assert.equal(state.level, LEVEL_LOOP)
  assert.ok(state.reminders <= DEFAULTS.maxRemindersPerTurn, '每回合提醒有上限')
})

test('数字归一：同一段脚本只改 tickNN.txt 也算同一调用', () => {
  const a = callSignature('pwsh', { command: 'copy tick86.txt out86.txt' })
  const b = callSignature('pwsh', { command: 'copy tick87.txt out87.txt' })
  assert.equal(a, b)
})

test('有界：每回合提醒次数受 maxRemindersPerTurn 限制；换回合清零', () => {
  const config = { ...DEFAULTS, maxRemindersPerTurn: 1, cooldownSteps: 1 }
  const events = [turnStart(1)]
  for (let i = 0; i < 16; i++) {
    events.push(assistant(i + 1, { call: true }))
    events.push(call('c' + i, 'pwsh', { command: 'same', timeoutMs: 15000 }, i + 1))
    events.push(result('c' + i, 'same', i + 1))
  }
  const first = run(events, config)
  assert.equal(first.reminders.length, 1, '同一回合只提醒一次（上限 1）')
  const second = run([...events, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }), turnStart(2)], config)
  assert.equal(second.state.reminders, 0, '新回合计数清零')
})

test('给用户说了话（有 text）→ 静默步数归零；只有工具调用才累计', () => {
  let state = emptySession('s1')
  state = applySessionEvent(state, turnStart(1), T0).state
  state = applySessionEvent(state, assistant(1, { call: true }), T0).state
  state = applySessionEvent(state, assistant(2, { call: true }), T0).state
  assert.equal(state.silentSteps, 2)
  state = applySessionEvent(state, assistant(3, { text: '我先说一句' }), T0).state
  assert.equal(state.silentSteps, 0)
})

test('describeState：字段全是普通 JSON；没有事件时给正常与建议', () => {
  const view = describeState(emptySession('s1'), DEFAULTS, T0)
  assert.equal(view.level, LEVEL_OK)
  assert.equal(view.levelLabel, '正常')
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view)
  assert.match(view.hint, /继续/)
})

test('buildReminder：写清回合/步数、只换了个数字也算同一种、给下一步', () => {
  let state = emptySession('s1')
  state = applySessionEvent(state, turnStart(1), T0).state
  for (let i = 0; i < 10; i++) {
    state = applySessionEvent(state, call('c' + i, 'pwsh', { command: 'Get-ChildItem probe-*' }), T0).state
    state = applySessionEvent(state, result('c' + i, 'exited=false no log'), T0).state
  }
  const text = buildReminder(state, LEVEL_LOOP, { ...DEFAULTS, windowSize: 10 })
  assert.match(text, /不是用户消息/)
  assert.match(text, /判定：原地打转/)
  assert.match(text, /重复最多的调用：pwsh/)
  assert.match(text, /停止重复同一调用/)
})

test('normalizeConfig：非法值回落默认、越界夹取', () => {
  assert.equal(normalizeConfig({ windowSize: 'abc' }).windowSize, DEFAULTS.windowSize)
  assert.equal(normalizeConfig({ windowSize: 2 }).windowSize, 4, '下限 4')
  assert.equal(normalizeConfig({ windowSize: 999 }).windowSize, 30, '上限 30')
  assert.equal(normalizeConfig({ enabled: false }).enabled, false)
  assert.equal(normalizeConfig().loopMaxCalls, 3)
})

// ---------- 宿主半边：假 ctx，看真的调了什么 ----------
function makeCtx() {
  const state = { registered: [], listeners: [], effects: [], injects: [], cancels: 0, steers: 0 }
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (definition) => state.registered.push(definition) },
    on: (event, handler) => { state.listeners.push({ event, handler }); return () => {} },
    effect: (fn) => { state.effects.push(fn); const cleanup = fn(); return cleanup },
    get: (key) => (key === 'agents' ? { get: (id) => agents.get(id) } : undefined),
  }
  const agents = { get: () => undefined }
  return { ctx, state, agents }
}

/** 一个会记录收到什么的假 agent（只实现 inject，没有 cancel/steer）。 */
function fakeAgent() {
  const received = []
  return { received, inject: (message) => { received.push(message) } }
}

test('宿主半边：注册 progress_check 工具、订阅 session/event、命中时调 agent.inject()', () => {
  const { ctx, state, agents } = makeCtx()
  apply(ctx, {})
  assert.ok(state.registered.some((t) => t.name === 'progress_check'), '只读工具要注册')
  assert.ok(state.listeners.some((l) => l.event === 'session/event'), '要订阅 session/event')
  assert.equal(state.injects.length, 0, 'apply 里不该直接碰 agent')

  const agent = fakeAgent()
  agents.get = (id) => (id === 's-progress' ? agent : undefined)
  const handler = state.listeners.find((l) => l.event === 'session/event').handler
  const session = { id: 's-progress' }
  handler(session, turnStart(1))
  for (let i = 0; i < 12; i++) {
    handler(session, assistant(i + 1, { call: true }))
    handler(session, call('c' + i, 'pwsh', { command: 'Get-ChildItem probe-*' }, i + 1))
    handler(session, result('c' + i, 'exited=false no log', i + 1))
  }
  assert.ok(agent.received.length >= 1, '命中时要送提醒')
  const msg = agent.received[0]
  assert.equal(msg.role, 'user')
  assert.equal(msg.source.kind, 'plugin')
  assert.equal(msg.source.plugin, 'progress')
  assert.equal(msg.source.form, 'snapshot')
  assert.ok(Array.isArray(msg.source.sections) && msg.source.sections.length === 1)
  assert.ok(typeof msg.id === 'string' && msg.id.length > 10, '消息必须带非空 id（铁律 6）')
  assert.match(msg.content[0].text, /进度自检/)
})

test('buildReminderMessage：形状与平台验证过的 plugin source 一致，每次新 id', () => {
  const a = buildReminderMessage('hello')
  const b = buildReminderMessage('hello')
  assert.equal(a.source.kind, 'plugin')
  assert.equal(a.source.form, 'snapshot')
  assert.deepEqual(a.source.sections, [{ name: 'progress', text: 'hello' }])
  assert.notEqual(a.id, b.id, '每条消息一个新 id')
})

test('宿主半边：没有 agents 服务时不抛（只记账不送提醒）', () => {
  const { ctx, state } = makeCtx()
  ctx.get = () => undefined // 硬把 agents 干掉
  apply(ctx, {})
  const handler = state.listeners.find((l) => l.event === 'session/event').handler
  const session = { id: 's-x' }
  handler(session, turnStart(1))
  assert.doesNotThrow(() => {
    for (let i = 0; i < 12; i++) {
      handler(session, assistant(i + 1, { call: true }))
      handler(session, call('c' + i, 'pwsh', { command: 'same' }, i + 1))
      handler(session, result('c' + i, 'same', i + 1))
    }
  })
})

test('宿主半边：enabled:false 时什么都不注册', () => {
  const { ctx, state } = makeCtx()
  apply(ctx, { enabled: false })
  assert.equal(state.registered.length, 0)
  assert.equal(state.listeners.length, 0)
})
