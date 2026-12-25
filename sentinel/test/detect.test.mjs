/**
 * 判定逻辑的测试。**纯函数、不起真宿主**（设计文档第六节第 5 条）。
 *
 * 判据全部按宿主实时事件目录的权威契约构造事件：
 *   `session/event` 的 `event = { type, seq, time, data }`；`turn/end` 的 reason.kind 取值见 detect.js。
 *
 * 最要紧的两条：**「静默停住」必须抓得住**、**「人主动打断」绝对不能记成事故**。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  AGENT_ERROR,
  API_ERROR,
  STALLED_RUNNING,
  TURN_ENDED_ERROR,
  TURN_OPEN_WHILE_IDLE,
  applyAgentStatus,
  applyFailure,
  applySessionEvent,
  checkStall,
  describeTurnEnd,
  emptySession,
} from '../src/detect.js'

const T0 = 1_700_000_000_000
const turnStart = (turn, at = T0) => ({ type: 'turn/start', seq: turn * 2, time: at, data: { turn } })
const turnEnd = (turn, reason, at = T0 + 1000) => ({ type: 'turn/end', seq: turn * 2 + 1, time: at, data: { turn, reason } })
const toolResult = (turn, at) => ({ type: 'tool/result', seq: 99, time: at, data: { turn, step: 1 } })

test('正常一轮：turn/start → tool/result → turn/end(completed) → 没有任何事故', () => {
  let state = emptySession('s1')
  let result = applySessionEvent(state, turnStart(1), T0)
  assert.equal(result.state.openTurn, 1, '回合开着')
  assert.deepEqual(result.incidents, [])

  result = applySessionEvent(result.state, toolResult(1, T0 + 500), T0 + 500)
  assert.equal(result.state.lastEventType, 'tool/result', '心跳要跟着动')

  result = applySessionEvent(result.state, turnEnd(1, { kind: 'completed' }), T0 + 1000)
  assert.equal(result.state.openTurn, null, '收尾后不再开着')
  assert.deepEqual(result.incidents, [], 'completed 不是事故')

  result = applyAgentStatus(result.state, 'idle', T0 + 1100)
  assert.deepEqual(result.incidents, [], '正常收尾后回到 idle 不该报')
})

test('**静默停住**：状态回到 idle 但回合没有 turn/end → 高严重度事故', () => {
  let state = emptySession('s1')
  state = applySessionEvent(state, turnStart(7), T0).state
  state = applySessionEvent(state, toolResult(7, T0 + 2000), T0 + 2000).state

  const result = applyAgentStatus(state, 'idle', T0 + 3000)
  assert.equal(result.incidents.length, 1)
  const incident = result.incidents[0]
  assert.equal(incident.kind, TURN_OPEN_WHILE_IDLE)
  assert.equal(incident.severity, 'high')
  assert.equal(incident.turn, 7)
  assert.match(incident.detail, /回合 7 没有 turn\/end/)
  assert.match(incident.detail, /tool\/result/, '要把"最近一个事件"带上，人才知道卡在哪')

  // 同一次事故不该反复记：再报一次 idle 也不再产生事故
  const again = applyAgentStatus(result.state, 'idle', T0 + 4000)
  assert.deepEqual(again.incidents, [], '同一次事故只能记一次')
})

test('**人主动打断不算事故**（aborted + reason.kind=user）', () => {
  let state = emptySession('s1')
  state = applySessionEvent(state, turnStart(3), T0).state
  const result = applySessionEvent(state, turnEnd(3, { kind: 'aborted', reason: { kind: 'user' } }), T0 + 100)
  assert.deepEqual(result.incidents, [], '用户按停止不是"agent 挂了"——记它会让看护失去信任')

  // 别的 aborted 原因要记
  for (const reason of ['parent', 'hook', 'disposed']) {
    let s = applySessionEvent(emptySession('s'), turnStart(4), T0).state
    const r = applySessionEvent(s, turnEnd(4, { kind: 'aborted', reason: { kind: reason } }), T0 + 100)
    assert.equal(r.incidents.length, 1, `aborted(${reason}) 应当记一条`)
    assert.equal(r.incidents[0].kind, TURN_ENDED_ERROR)
  }
})

test('回合以失败收尾：error / interrupted / blocked 各自记一条，且带上原因', () => {
  const cases = [
    [{ kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: 'too many requests' } }, /RATE_LIMIT 429/, 'high'],
    [{ kind: 'interrupted' }, /interrupted/, 'high'],
    [{ kind: 'blocked' }, /blocked/, 'medium'],
  ]
  for (const [reason, pattern, severity] of cases) {
    const state = applySessionEvent(emptySession('s'), turnStart(9), T0).state
    const result = applySessionEvent(state, turnEnd(9, reason), T0 + 100)
    assert.equal(result.incidents.length, 1, `${reason.kind} 应当记一条`)
    assert.equal(result.incidents[0].severity, severity)
    assert.match(result.incidents[0].detail, pattern)
    assert.equal(result.incidents[0].turn, 9)
  }
  // max-tokens / forked 不算失败（一个是平台限制，一个是分叉）
  for (const reason of [{ kind: 'max-tokens' }, { kind: 'forked' }]) {
    const state = applySessionEvent(emptySession('s'), turnStart(9), T0).state
    const result = applySessionEvent(state, turnEnd(9, reason), T0 + 100)
    assert.deepEqual(result.incidents, [], `${reason.kind} 不该记成事故`)
  }
})

test('没有配对的 turn/end 却先来了 turn/end → 不误报（形状不对就放行）', () => {
  const state = emptySession('s')
  const result = applySessionEvent(state, turnEnd(1, { kind: 'error', error: { code: 'X' } }), T0)
  assert.deepEqual(result.incidents, [], '没开过回合就收尾，不是我们能判的事，放行')
})

test('显式失败：agent/error 与 api-session/error', () => {
  const agentError = applyFailure(emptySession('s'), AGENT_ERROR, { agent: { id: 's' }, turn: 11, step: 2, error: { message: 'boom' } })
  assert.equal(agentError.incidents.length, 1)
  assert.equal(agentError.incidents[0].severity, 'high')
  assert.equal(agentError.incidents[0].turn, 11)
  assert.match(agentError.incidents[0].detail, /boom/)
  assert.match(agentError.incidents[0].detail, /turn 11 step 2/)

  const apiError = applyFailure(emptySession('s'), API_ERROR, '连接被重置')
  assert.equal(apiError.incidents.length, 1)
  assert.match(apiError.incidents[0].detail, /连接被重置/)

  // 没有细节也不能崩
  const bare = applyFailure(emptySession('s'), AGENT_ERROR, undefined)
  assert.equal(bare.incidents.length, 1)
  assert.match(bare.incidents[0].detail, /没有细节/)
})

test('心跳体检：running 且超时才算"怀疑卡住"；报过之后把心跳往后推，不刷屏', () => {
  const base = { ...emptySession('s'), status: 'running', lastEventAt: T0, lastEventType: 'tool/call' }

  assert.deepEqual(checkStall(base, T0 + 1000, { stallMs: 180_000 }).incidents, [], '还没超时')
  assert.deepEqual(checkStall({ ...base, status: 'idle' }, T0 + 999_999, { stallMs: 180_000 }).incidents, [], 'idle 不是卡住')

  const hit = checkStall(base, T0 + 200_000, { stallMs: 180_000 })
  assert.equal(hit.incidents.length, 1)
  assert.equal(hit.incidents[0].kind, STALLED_RUNNING)
  assert.equal(hit.incidents[0].severity, 'medium', '它只是"怀疑"（可能真在跑长工具）')
  assert.match(hit.incidents[0].detail, /200 秒/)
  assert.equal(hit.state.lastEventAt, T0 + 200_000, '报过之后心跳推到现在，避免每次体检都刷一条')
  assert.deepEqual(checkStall(hit.state, T0 + 200_500, { stallMs: 180_000 }).incidents, [])
})

test('describeTurnEnd：reason 形状不对也不抛，说人话', () => {
  assert.match(describeTurnEnd('error', undefined), /回合以 error 收尾/)
  assert.match(describeTurnEnd('aborted', {}), /原因：unknown/)
  assert.match(describeTurnEnd('weird-kind', {}), /weird-kind/)
  // 超长错误信息要截断（不然一条事故能把账本撑爆）
  const long = describeTurnEnd('error', { error: { message: 'x'.repeat(500) } })
  assert.ok(long.length < 400, `该截断，实际 ${long.length} 字`)
})
