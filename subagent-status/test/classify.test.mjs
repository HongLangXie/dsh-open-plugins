/**
 * 判定的测试。
 *
 * **五态是契约**（设置页与台账都按它显示），所以这里的断言要"咬住"两件事：
 * 1. 每种输入落到哪个状态（尤其 `idle` 与 `running` 必须分开、`agentExists:null` 不许当成 false）；
 * 2. `why` 的文案（它会原样进台账，改文案等于改历史记录的口径）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { STATE, STATE_ORDER, STATE_TEXT, classifyEntry, countStates, stateText } from '../src/classify.js'

/** 一条正常的 catalog 条目。 */
const entry = (over = {}) => ({
  childId: 'child-1',
  label: '干活',
  mode: 'continuable',
  createdAt: 1792548356515,
  ...over,
})

/** 事实默认值：没有活 agent、目录还在（= 已完成）。 */
const facts = (over = {}) => ({ agentExists: false, agentStatus: null, dirExists: true, ...over })

test('五态的常量与中文名（契约：设置页/台账直接用这两张表）', () => {
  assert.deepEqual({ ...STATE }, {
    RUNNING: 'running',
    IDLE: 'idle',
    FINISHED: 'finished',
    LOST: 'lost',
    UNKNOWN: 'unknown',
  })
  assert.deepEqual({ ...STATE_TEXT }, {
    running: '运行中',
    idle: '空闲',
    finished: '已完成',
    lost: '失联',
    unknown: '未知',
  })
  assert.deepEqual([...STATE_ORDER], ['running', 'idle', 'finished', 'lost', 'unknown'])
  assert.ok(Object.isFrozen(STATE), 'STATE 要冻结：别人改不动契约')
  assert.ok(Object.isFrozen(STATE_TEXT))
})

test('agent 在且正在跑 → running；agent 在但 idle → idle（两者必须分开）', () => {
  const running = classifyEntry(entry(), facts({ agentExists: true, agentStatus: 'running' }))
  assert.equal(running.state, STATE.RUNNING)
  assert.equal(running.why, 'agent 正在跑一轮')

  const idle = classifyEntry(entry(), facts({ agentExists: true, agentStatus: 'idle' }))
  assert.equal(idle.state, STATE.IDLE)
  assert.equal(idle.why, 'agent 还挂着但不在跑（idle）')
  assert.notEqual(idle.state, STATE.RUNNING, '"还挂着"不许当成"正在跑"')

  const idleNoDir = classifyEntry(entry(), facts({ agentExists: true, agentStatus: 'idle', dirExists: false }))
  assert.equal(idleNoDir.state, STATE.IDLE, 'idle 也不靠目录判')
  assert.equal(idleNoDir.why, 'agent 还挂着但不在跑（idle）；会话目录已不在')
})

test('agent 在但 status 拿不到 → unknown（不猜 running，也不猜 idle）', () => {
  for (const agentStatus of [null, undefined, 'weird']) {
    const verdict = classifyEntry(entry(), facts({ agentExists: true, agentStatus, dirExists: false }))
    assert.equal(verdict.state, STATE.UNKNOWN)
    assert.equal(verdict.why, 'agent 在，但读不到它的状态，不猜')
  }
})

test('没有活 agent：目录还在 → finished；目录也没了 → lost', () => {
  const finished = classifyEntry(entry(), facts({ agentExists: false, dirExists: true }))
  assert.equal(finished.state, STATE.FINISHED)
  assert.equal(finished.why, '没有活 agent，目录还在')

  const lost = classifyEntry(entry(), facts({ agentExists: false, dirExists: false }))
  assert.equal(lost.state, STATE.LOST)
  assert.equal(lost.why, '没有活 agent，目录也没了')
})

test('agent 正在跑但目录已经没了：仍算 running，理由里写清"以活着为准"', () => {
  const verdict = classifyEntry(entry(), facts({ agentExists: true, agentStatus: 'running', dirExists: false }))
  assert.equal(verdict.state, STATE.RUNNING)
  assert.match(verdict.why, /活着/)
  assert.match(verdict.why, /目录/)
})

test('拿不到 agents 服务（agentExists 为 null）→ unknown，**不许**当成 false', () => {
  for (const value of [null, undefined]) {
    const verdict = classifyEntry(entry(), facts({ agentExists: value, dirExists: false }))
    assert.equal(verdict.state, STATE.UNKNOWN)
    assert.notEqual(verdict.state, STATE.LOST, '拿不到不是失联')
    assert.equal(verdict.why, '拿不到 agents 服务，不猜')
  }
  // facts 整个不给也不崩（同样是"拿不到"）
  assert.equal(classifyEntry(entry()).state, STATE.UNKNOWN)
})

test('空 childId → unknown（不是一条正常的子智能体）', () => {
  for (const bad of [{ childId: '' }, { childId: '   ' }, {}, null, undefined]) {
    const verdict = classifyEntry(bad, facts({ agentExists: false, dirExists: false }))
    assert.equal(verdict.state, STATE.UNKNOWN)
    assert.equal(verdict.why, '没有 childId（不是一条正常的子智能体记录）')
  }
})

test('目录列表拿不到（dirExists 为 null）→ unknown：不判失联、也不判已完成', () => {
  const verdict = classifyEntry(entry(), facts({ agentExists: false, dirExists: null }))
  assert.equal(verdict.state, STATE.UNKNOWN)
  assert.equal(verdict.why, '没有活 agent，但会话目录列表拿不到，不猜')
})

test('why 文案稳定：同一输入算两遍一模一样，且状态都在五态里', () => {
  const cases = [
    facts({ agentExists: true, agentStatus: 'running' }),
    facts({ agentExists: true, agentStatus: 'running', dirExists: false }),
    facts({ agentExists: true, agentStatus: 'idle' }),
    facts({ agentExists: true, agentStatus: 'idle', dirExists: false }),
    facts({ agentExists: true, agentStatus: null }),
    facts({ agentExists: false, dirExists: true }),
    facts({ agentExists: false, dirExists: false }),
    facts({ agentExists: false, dirExists: null }),
    facts({ agentExists: null, dirExists: true }),
  ]
  for (const input of cases) {
    const first = classifyEntry(entry(), input)
    assert.deepEqual(classifyEntry(entry(), input), first)
    assert.ok(first.why.length > 0, '每条判定都要有理由')
    assert.ok(STATE_ORDER.includes(first.state), `状态 ${first.state} 必须在五态里`)
  }
})

test('countStates：五类都数，认不出来的并进 unknown，total 是行数', () => {
  const rows = [
    { state: STATE.RUNNING },
    { state: STATE.IDLE },
    { state: STATE.FINISHED },
    { state: STATE.LOST },
    { state: STATE.UNKNOWN },
    { state: 'bogus' },
    null,
    undefined,
  ]
  // 8 行：五态各一 + 'bogus' + null + undefined → 认不出来的 3 行并进 unknown
  assert.deepEqual(countStates(rows), { running: 1, idle: 1, finished: 1, lost: 1, unknown: 4, total: 8 })
  assert.deepEqual(countStates([]), { running: 0, idle: 0, finished: 0, lost: 0, unknown: 0, total: 0 })
  assert.deepEqual(countStates(undefined), { running: 0, idle: 0, finished: 0, lost: 0, unknown: 0, total: 0 })
})

test('stateText：未知取值原样返回，空值给「未知」', () => {
  assert.equal(stateText('running'), '运行中')
  assert.equal(stateText('idle'), '空闲')
  assert.equal(stateText('bogus'), 'bogus')
  assert.equal(stateText(null), '未知')
  assert.equal(stateText(undefined), '未知')
  assert.equal(stateText(''), '未知')
})
