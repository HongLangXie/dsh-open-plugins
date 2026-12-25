/**
 * local-watch 的门控逻辑：什么时候该跑一次同步。
 *
 * 这些断言守的是"不自己触发自己"和"连续保存只跑一次"两件事——真出 bug 就是
 * 无限同步循环（把飞书请求量打满），所以必须钉住。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createChangeGate } from '../src/local-watch.js'

/** 可拨的假时钟。 */
function clock(start = 1_000_000) {
  let value = start
  return {
    now: () => value,
    advance: (ms) => { value += ms },
  }
}

test('gate: 变化后要静默够 debounceMs 才算到期', () => {
  const t = clock()
  const gate = createChangeGate({ debounceMs: 3000, quietMs: 12_000, now: t.now })

  assert.equal(gate.notify(), true, '第一次变化应被接受')
  assert.equal(gate.due(), false, '刚变完不算到期')
  t.advance(2999)
  assert.equal(gate.due(), false, '差 1ms 也不算')
  t.advance(1)
  assert.equal(gate.due(), true, '满 3 秒到期')
})

test('gate: 连续保存只在停下来之后跑一次', () => {
  const t = clock()
  const gate = createChangeGate({ debounceMs: 3000, quietMs: 12_000, now: t.now })

  gate.notify()
  t.advance(1000)
  gate.notify() // 编辑器又写了一次，计时重置
  t.advance(2000)
  assert.equal(gate.due(), false, '被后来的写入重置了')
  t.advance(1000)
  assert.equal(gate.consume(), true, '停下来之后跑一次')
  assert.equal(gate.consume(), false, '同一次不能跑两遍')
  assert.equal(gate.fired, 1)
})

test('gate: 自己写文件期间的事件被忽略（防自触发死循环）', () => {
  const t = clock()
  const gate = createChangeGate({ debounceMs: 3000, quietMs: 12_000, now: t.now })

  gate.markSelfWrite()
  assert.equal(gate.notify(), false, '静默期内的事件要丢掉')
  t.advance(11_999)
  assert.equal(gate.notify(), false, '还没过静默期')
  t.advance(1)
  assert.equal(gate.notify(), true, '过了静默期就恢复响应')
})

test('gate: 消费后不会因为旧事件再跑（清账）', () => {
  const t = clock()
  const gate = createChangeGate({ debounceMs: 1000, quietMs: 5000, now: t.now })

  gate.notify()
  t.advance(1000)
  assert.equal(gate.consume(), true)
  t.advance(10_000)
  assert.equal(gate.due(), false, '没有一个新事件，就不该再跑')
})
