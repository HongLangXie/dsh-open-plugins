/**
 * `src/liveness.js` 的判活测试。
 *
 * 这个文件的每条断言都对应一个**会误删活会话**的失败模式，所以断言写得很死：
 * 服务缺失、信号矛盾、id 为空 —— 一律 `unknown`，一律不删。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  classifyLiveness,
  DANGEROUS_LIVENESS_STATES,
  describeLiveness,
  LIVENESS_STATES,
  makeLivenessProbe,
  readLivenessServices,
} from '../src/liveness.js'

/** 造一个假宿主上下文。 */
function makeCtx({ sessions, agents } = {}) {
  const services = { sessions, agents }
  return {
    get(name) {
      return services[name]
    },
  }
}

const ID = 'session-109b8d08-35bc-4662-8c20-97aadf121912'

test('四种状态是完整集合，且只有 not-live 是安全值', () => {
  assert.deepEqual([...LIVENESS_STATES], ['running', 'idle-live', 'not-live', 'unknown'])
  assert.deepEqual([...DANGEROUS_LIVENESS_STATES], ['running', 'idle-live', 'unknown'])
  assert.ok(!DANGEROUS_LIVENESS_STATES.includes('not-live'))
})

test('加载着且在跑 → running', () => {
  const ctx = makeCtx({
    sessions: { get: () => ({ id: ID }) },
    agents: { get: () => ({ status: 'running' }) },
  })
  assert.equal(classifyLiveness(ctx, ID), 'running')
})

test('加载着但没在跑 → idle-live（等输入的会话不能当冷会话）', () => {
  const ctx = makeCtx({
    sessions: { get: () => ({ id: ID }) },
    agents: { get: () => ({ status: 'idle' }) },
  })
  assert.equal(classifyLiveness(ctx, ID), 'idle-live')
})

test('会话表不认识它、Agent 也没在跑 → not-live（唯一可删值）', () => {
  const ctx = makeCtx({
    sessions: { get: () => undefined },
    agents: { get: () => ({ status: 'idle' }) },
  })
  assert.equal(classifyLiveness(ctx, ID), 'not-live')
})

test('会话服务缺失 → unknown（不是"没人在跑"）', () => {
  const ctx = makeCtx({ sessions: null, agents: null })
  assert.equal(classifyLiveness(ctx, ID), 'unknown')
})

test('会话服务没有 get() → unknown', () => {
  const ctx = makeCtx({ sessions: {}, agents: null })
  assert.equal(classifyLiveness(ctx, ID), 'unknown')
})

test('两个探针矛盾（会话表不认识、Agent 说在跑）→ unknown，不猜', () => {
  const ctx = makeCtx({
    sessions: { get: () => undefined },
    agents: { get: () => ({ status: 'running' }) },
  })
  assert.equal(classifyLiveness(ctx, ID), 'unknown')
})

test('agents 服务缺失但 sessions 有 → 保守报 idle-live（不报 not-live）', () => {
  const ctx = makeCtx({ sessions: { get: () => ({ id: ID }) }, agents: null })
  assert.equal(classifyLiveness(ctx, ID), 'idle-live')
})

test('sessions.get 抛异常 → unknown', () => {
  const ctx = makeCtx({
    sessions: {
      get() {
        throw new Error('boom')
      },
    },
    agents: null,
  })
  assert.equal(classifyLiveness(ctx, ID), 'unknown')
})

test('id 为空 → unknown', () => {
  const ctx = makeCtx({ sessions: { get: () => undefined }, agents: null })
  assert.equal(classifyLiveness(ctx, ''), 'unknown')
  assert.equal(classifyLiveness(ctx, null), 'unknown')
})

test('makeLivenessProbe：服务不可用时所有会话都是 unknown（一条都不删）', () => {
  const probe = makeLivenessProbe(makeCtx({ sessions: null }))
  assert.equal(probe(ID), 'unknown')
  assert.equal(probe('anything'), 'unknown')
})

test('makeLivenessProbe：服务可用时逐条判定', () => {
  const live = new Set([ID])
  const probe = makeLivenessProbe(makeCtx({
    sessions: { get: (id) => (live.has(id) ? { id } : undefined) },
    agents: { get: () => ({ status: 'idle' }) },
  }))
  assert.equal(probe(ID), 'idle-live')
  assert.equal(probe('session-other'), 'not-live')
})

test('readLivenessServices：两个服务都拿不到时给出原因', () => {
  const result = readLivenessServices(makeCtx({}))
  assert.equal(result.sessions, null)
  assert.equal(result.agents, null)
  assert.ok(result.reason && result.reason.length > 0)
})

test('describeLiveness 四种都有中文说明', () => {
  for (const state of LIVENESS_STATES) {
    assert.ok(describeLiveness(state).length > 0, `${state} 缺少说明`)
  }
})
