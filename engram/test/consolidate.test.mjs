/**
 * 压缩与整合：合并近重复、归档超量。
 *
 * 守的风险：把"适用条件不同"的两条合成一条（信息损失），以及记忆无限膨胀。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { applyConsolidation, discriminators, findDuplicate, gramCount, isSameProposition, planConsolidation } from '../src/consolidate.js'
import { createStore } from '../src/store.js'

test('discriminators：抽出标识符、数字、引号字面量', () => {
  const out = discriminators('用 `BEGIN IMMEDIATE` 而不是 UPDATE，超时 5000')
  assert.ok(out.has('begin'))
  assert.ok(out.has('update'))
  assert.ok(out.has('5000'))
})

test('isSameProposition：相似且没有各自独有的判别词 → 同一件事', () => {
  assert.equal(isSameProposition('报数字不报形容词', '报数字，不报形容词', 0.75), true)
})

test('isSameProposition：相似但各带判别词 → 适用条件不同，不许合并', () => {
  const a = '事务要用 BEGIN IMMEDIATE'
  const b = '事务要用 UPDATE'
  assert.equal(isSameProposition(a, b, 0.5), false)
})

test('isSameProposition：不够相似 → 不是同一件事', () => {
  assert.equal(isSameProposition('先拆后做', '报数字不报形容词', 0.75), false)
})

test('planConsolidation：合并近重复，保留权重高的那条', () => {
  const entries = [
    { id: 'a', text: '报数字不报形容词', weight: 2, updatedAt: null },
    { id: 'b', text: '报数字，不报形容词', weight: 1, updatedAt: null },
  ]
  const plan = planConsolidation(entries, { threshold: 0.75, maxTotalEntries: 100 })
  assert.equal(plan.kept.length, 1)
  assert.equal(plan.kept[0].id, 'a')
  assert.equal(plan.merged.length, 1)
  assert.equal(plan.merged[0].from.id, 'b')
})

test('planConsolidation：各带判别词的两条都保留', () => {
  const entries = [
    { id: 'a', text: '事务要用 BEGIN IMMEDIATE', weight: 1, updatedAt: null },
    { id: 'b', text: '事务要用 UPDATE', weight: 1, updatedAt: null },
  ]
  const plan = planConsolidation(entries, { threshold: 0.5, maxTotalEntries: 100 })
  assert.equal(plan.kept.length, 2)
  assert.equal(plan.merged.length, 0)
})

test('planConsolidation：超过总量上限 → 从权重最低的开始归档', () => {
  const entries = Array.from({ length: 5 }, (_, i) => ({
    id: `id-${i}`,
    text: `完全不同的第${i}条记忆内容`,
    weight: i,
    updatedAt: null,
  }))
  const plan = planConsolidation(entries, { threshold: 0.75, maxTotalEntries: 3 })
  assert.equal(plan.kept.length, 3)
  assert.equal(plan.archived.length, 2)
  assert.deepEqual(plan.archived.map((entry) => entry.id).sort(), ['id-0', 'id-1'])
})

test('planConsolidation：空输入与脏输入不抛', () => {
  assert.deepEqual(planConsolidation([], { threshold: 0.75, maxTotalEntries: 10 }).kept, [])
  assert.deepEqual(planConsolidation(null, { threshold: 0.75, maxTotalEntries: 10 }).kept, [])
  const dirty = planConsolidation([null, { text: '' }, { text: '甲' }], { threshold: 0.75, maxTotalEntries: 10 })
  assert.equal(dirty.kept.length, 1)
})

test('applyConsolidation：写正式记忆 + 归档被合并的原文', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-consolidate-'))
  try {
    const store = createStore({ dir })
    store.writeMemory([
      { text: '报数字不报形容词', weight: 2 },
      { text: '报数字，不报形容词', weight: 1 },
    ])
    const memory = store.readMemory()
    const plan = planConsolidation(memory.entries, { threshold: 0.75, maxTotalEntries: 100 })
    const result = applyConsolidation({ store, plan, expectedRevision: memory.revision })

    assert.equal(result.ok, true)
    assert.equal(result.kept, 1)
    assert.equal(result.merged, 1)
    assert.equal(store.readMemory().entries.length, 1)

    const archive = fs.readFileSync(path.join(dir, 'archive.md'), 'utf8')
    assert.match(archive, /报数字，不报形容词/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('applyConsolidation：revision 冲突 → 不写、不归档', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-consolidate-'))
  try {
    const store = createStore({ dir })
    store.writeMemory([{ text: '甲' }])
    const memory = store.readMemory()
    fs.writeFileSync(path.join(dir, 'memory.md'), '# 手改\n\n- 甲\n- 乙\n', 'utf8')

    const plan = planConsolidation(memory.entries, { threshold: 0.75, maxTotalEntries: 100 })
    const result = applyConsolidation({ store, plan, expectedRevision: memory.revision })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'CONFLICT')
    assert.equal(fs.existsSync(path.join(dir, 'archive.md')), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('findDuplicate：完全一致与包含关系都算重复', () => {
  const existing = [{ id: 'a', text: '报数字不报形容词' }]
  assert.equal(findDuplicate('报数字不报形容词', existing, 0.6)?.id, 'a')
  assert.equal(findDuplicate('报数字', existing, 0.6)?.id, 'a')
  assert.equal(findDuplicate('先拆后做', existing, 0.6), null)
})

test('findDuplicate：空文本返回 null', () => {
  assert.equal(findDuplicate('', [{ id: 'a', text: '甲' }], 0.6), null)
  assert.equal(findDuplicate('   ', [{ id: 'a', text: '甲' }], 0.6), null)
})

test('gramCount：太短的文本二元组为 0（检索会失效，写记忆时该拦住）', () => {
  assert.equal(gramCount('甲'), 0)
  assert.ok(gramCount('甲乙丙') > 0)
})
