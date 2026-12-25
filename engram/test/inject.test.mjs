/**
 * 注入层：系统提示词段的形状、子智能体跳过、读失败不抛。
 *
 * 守的风险（插件规范 第五节）：`section.text()` 抛异常会让整份系统提示词组装失败，
 * 等于把每个会话的每个请求都打死。这是本插件最不可接受的失败。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createSectionText, isDelegated, readPreface } from '../src/inject.js'
import { normalizeSettings } from '../src/settings.js'

const settings = normalizeSettings({}, { DSH_HOME: 'C:\\dsh-home' })

function memoryOf(entries, ok = true) {
  return () => ({ entries, ok })
}

const noPending = () => ({ entries: [] })

test('isDelegated：origin=subagent 与 delegationDepth>0 都算，顶层不算', () => {
  assert.equal(isDelegated({ session: { header: { origin: 'subagent' } } }), true)
  assert.equal(isDelegated({ session: { header: { delegationDepth: 1 } } }), true)
  assert.equal(isDelegated({ session: { header: { delegationDepth: 0 } } }), false)
  assert.equal(isDelegated({ session: { header: {} } }), false)
  assert.equal(isDelegated({ header: { delegationDepth: 2 } }), true)
  assert.equal(isDelegated(undefined), false)
})

test('sectionText：顶层会话拿到记忆正文', () => {
  const text = createSectionText({
    settings,
    readMemory: memoryOf([{ id: 'a', text: '报数字不报形容词', weight: 1 }]),
    readPending: noPending,
  })
  const out = text({ agent: { session: { header: { delegationDepth: 0 } } } })
  assert.match(out, /报数字不报形容词/)
})

test('sectionText：子智能体拿到空串（skipSubagents 默认 true）', () => {
  const text = createSectionText({
    settings,
    readMemory: memoryOf([{ id: 'a', text: '甲', weight: 1 }]),
    readPending: noPending,
  })
  assert.equal(text({ agent: { session: { header: { origin: 'subagent' } } } }), '')
  assert.equal(text({ agent: { session: { header: { delegationDepth: 1 } } } }), '')
})

test('sectionText：skipSubagents=false 时子智能体也注入', () => {
  const relaxed = normalizeSettings({ skipSubagents: false }, { DSH_HOME: 'C:\\dsh-home' })
  const text = createSectionText({
    settings: relaxed,
    readMemory: memoryOf([{ id: 'a', text: '甲', weight: 1 }]),
    readPending: noPending,
  })
  assert.match(text({ agent: { session: { header: { origin: 'subagent' } } } }), /甲/)
})

test('sectionText：readMemory 抛异常 → 返回空串，不冒出去', () => {
  const text = createSectionText({
    settings,
    readMemory: () => {
      throw new Error('boom')
    },
    readPending: noPending,
  })
  assert.equal(text({}), '')
})

test('sectionText：readPending 抛异常 → 返回空串，不冒出去', () => {
  const text = createSectionText({
    settings,
    readMemory: memoryOf([{ id: 'a', text: '甲', weight: 1 }]),
    readPending: () => {
      throw new Error('boom')
    },
  })
  assert.equal(text({}), '')
})

test('sectionText：读盘失败（ok=false）但上一版有内容 → 沿用上一版', () => {
  let ok = true
  const text = createSectionText({
    settings,
    readMemory: () => ({ entries: ok ? [{ id: 'a', text: '甲', weight: 1 }] : [], ok }),
    readPending: noPending,
  })
  assert.match(text({}), /甲/)
  ok = false
  assert.match(text({}), /甲/) // 沿用，不让记忆突然消失
})

test('sectionText：读盘失败且从来没有成功过 → 空串', () => {
  const text = createSectionText({
    settings,
    readMemory: () => ({ entries: [], ok: false }),
    readPending: noPending,
  })
  assert.equal(text({}), '')
})

test('sectionText：没有记忆时返回空串', () => {
  const text = createSectionText({ settings, readMemory: memoryOf([]), readPending: noPending })
  assert.equal(text({}), '')
})

test('sectionText：待确认条数出现在说明里', () => {
  const text = createSectionText({
    settings,
    readMemory: memoryOf([{ id: 'a', text: '甲', weight: 1 }]),
    readPending: () => ({ entries: [{ id: 'p1' }, { id: 'p2' }] }),
  })
  assert.match(text({}), /2 条待确认/)
})

test('readPreface：读得到就返回正文，读不到返回空串', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-preface-'))
  try {
    const file = path.join(dir, 'instructions.md')
    fs.writeFileSync(file, '## 常设指令\r\n\r\n先拆后做\r\n', 'utf8')
    assert.equal(readPreface(file), '## 常设指令\n\n先拆后做')
    assert.equal(readPreface(path.join(dir, 'missing.md')), '')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('sectionText：takeoverPreface=true 时把常设指令拼在记忆前面', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-preface-'))
  try {
    const file = path.join(dir, 'instructions.md')
    fs.writeFileSync(file, '## 常设指令\n\n先拆后做', 'utf8')
    const takeover = normalizeSettings({ takeoverPreface: true, prefaceFile: file }, { DSH_HOME: 'C:\\dsh-home' })
    const text = createSectionText({
      settings: takeover,
      readMemory: memoryOf([{ id: 'a', text: '报数字', weight: 1 }]),
      readPending: noPending,
    })
    const out = text({})
    assert.ok(out.indexOf('先拆后做') < out.indexOf('报数字'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
