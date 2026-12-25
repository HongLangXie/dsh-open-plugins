/**
 * 工具面：注册形状、无损 JSON、确认队列、整合。
 *
 * 假 ctx 必须模拟 Cordis 的 inject 规则：**取未声明的服务要炸**，
 * 否则单测全绿、真机第一次调用才崩（插件规范 第五节）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { registerTools } from '../src/tools.js'
import { normalizeSettings } from '../src/settings.js'
import { createStore } from '../src/store.js'

const settings = normalizeSettings({}, { DSH_HOME: 'C:\\dsh-home' })

/** 递归检查返回值是不是无损 JSON（插件规范 第六节：undefined 会让工具调用直接失败）。 */
function assertLossless(value, pathText = '$') {
  if (value === undefined) throw new Error(`${pathText} 是 undefined（宿主会判"有损 JSON"）`)
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`${pathText} 是 NaN/Infinity`)
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertLossless(item, `${pathText}[${i}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) assertLossless(item, `${pathText}.${key}`)
  }
}

function makeCtx() {
  /** @type {Map<string, object>} */
  const tools = new Map()
  const base = {
    logger: { info() {}, warn() {} },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
  }
  const ctx = new Proxy(base, {
    get(target, key) {
      if (key in target) return target[key]
      throw new Error(`假 ctx 被取用了未声明的服务：${String(key)}（应当先声明 inject）`)
    },
  })
  return { ctx, tools }
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-tools-'))
  const store = createStore({ dir })
  const { ctx, tools } = makeCtx()
  registerTools({ ctx, settings, store })
  return { dir, store, tools, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('注册 9 个工具，名字与预期一致', () => {
  const { tools, cleanup } = setup()
  try {
    assert.deepEqual([...tools.keys()].sort(), [
      'memory_consolidate',
      'memory_delete',
      'memory_list',
      'memory_propose',
      'memory_review',
      'memory_search',
      'memory_status',
      'memory_update',
      'memory_write',
    ])
  } finally {
    cleanup()
  }
})

test('每个工具都有 name / description / parameters / output.schema / execute', () => {
  const { tools, cleanup } = setup()
  try {
    for (const [name, definition] of tools) {
      assert.equal(definition.name, name)
      assert.equal(typeof definition.description, 'string')
      assert.ok(definition.description.length > 10, `${name} 的 description 太短`)
      assert.equal(definition.parameters.type, 'object')
      assert.equal(definition.output.schema.type, 'object')
      assert.equal(typeof definition.output.render, 'function')
      assert.equal(typeof definition.execute, 'function')
    }
  } finally {
    cleanup()
  }
})

test('output.schema 里没有联合类型（type: [...] 会让整台工具全不注册）', () => {
  const { tools, cleanup } = setup()
  try {
    for (const [name, definition] of tools) {
      const json = JSON.stringify(definition.output.schema)
      assert.equal(json.includes('"type":['), false, `${name} 的 output.schema 里有联合类型`)
    }
  } finally {
    cleanup()
  }
})

test('memory_write → memory_list 往返，返回值无损 JSON', async () => {
  const { tools, cleanup } = setup()
  try {
    const write = await tools.get('memory_write').execute({ text: '报数字不报形容词' })
    assertLossless(write)
    assert.equal(write.ok, true)
    assert.equal(write.action, 'added')

    const list = await tools.get('memory_list').execute({})
    assertLossless(list)
    assert.equal(list.total, 1)
    assert.equal(list.entries[0].text, '报数字不报形容词')
  } finally {
    cleanup()
  }
})

test('memory_write：重复写入返回 duplicate，不新增', async () => {
  const { tools, cleanup } = setup()
  try {
    await tools.get('memory_write').execute({ text: '报数字不报形容词' })
    const again = await tools.get('memory_write').execute({ text: '报数字不报形容词。' })
    assert.equal(again.action, 'duplicate')
    assert.equal((await tools.get('memory_list').execute({})).total, 1)
  } finally {
    cleanup()
  }
})

test('memory_write：空文本抛错（失败就抛，不返回 null 假装成功）', async () => {
  const { tools, cleanup } = setup()
  try {
    await assert.rejects(() => tools.get('memory_write').execute({ text: '   ' }))
  } finally {
    cleanup()
  }
})

test('memory_search：命中与未命中', async () => {
  const { tools, cleanup } = setup()
  try {
    await tools.get('memory_write').execute({ text: '报数字不报形容词' })
    const hit = await tools.get('memory_search').execute({ q: '数字' })
    assertLossless(hit)
    assert.equal(hit.total, 1)

    const miss = await tools.get('memory_search').execute({ q: '不存在的东西' })
    assert.equal(miss.total, 0)
    assert.deepEqual(miss.entries, [])
  } finally {
    cleanup()
  }
})

test('memory_search：空 q 抛错', async () => {
  const { tools, cleanup } = setup()
  try {
    await assert.rejects(() => tools.get('memory_search').execute({ q: '' }))
  } finally {
    cleanup()
  }
})

test('memory_update：改正文，id 跟着变', async () => {
  const { tools, cleanup } = setup()
  try {
    const write = await tools.get('memory_write').execute({ text: '旧正文' })
    const update = await tools.get('memory_update').execute({ id: write.id, text: '新正文' })
    assertLossless(update)
    assert.equal(update.previous, '旧正文')
    const list = await tools.get('memory_list').execute({})
    assert.equal(list.entries[0].text, '新正文')
  } finally {
    cleanup()
  }
})

test('memory_update：id 不存在抛错', async () => {
  const { tools, cleanup } = setup()
  try {
    await assert.rejects(() => tools.get('memory_update').execute({ id: 'nope', text: '甲' }))
  } finally {
    cleanup()
  }
})

test('memory_delete：删掉并归档', async () => {
  const { tools, store, cleanup } = setup()
  try {
    const write = await tools.get('memory_write').execute({ text: '要删的' })
    const del = await tools.get('memory_delete').execute({ id: write.id })
    assertLossless(del)
    assert.equal(del.removed, '要删的')
    assert.equal((await tools.get('memory_list').execute({})).total, 0)
    assert.match(fs.readFileSync(store.location().archive, 'utf8'), /要删的/)
  } finally {
    cleanup()
  }
})

test('memory_propose → memory_review list：进待确认队列，不进正式记忆', async () => {
  const { tools, cleanup } = setup()
  try {
    const propose = await tools.get('memory_propose').execute({ text: '推断出来的一条', reason: '看你说过两次' })
    assertLossless(propose)
    assert.equal(propose.action, 'proposed')
    assert.equal((await tools.get('memory_list').execute({})).total, 0)

    const review = await tools.get('memory_review').execute({ action: 'list' })
    assertLossless(review)
    assert.equal(review.pending, 1)
    assert.equal(review.entries[0].reason, '看你说过两次')
  } finally {
    cleanup()
  }
})

test('memory_review confirm：转正进正式记忆，待确认清空', async () => {
  const { tools, cleanup } = setup()
  try {
    const propose = await tools.get('memory_propose').execute({ text: '推断出来的一条' })
    const confirm = await tools.get('memory_review').execute({ action: 'confirm', id: propose.id })
    assertLossless(confirm)
    assert.equal(confirm.pending, 0)
    assert.match(confirm.message, /已确认并写入/)

    const list = await tools.get('memory_list').execute({})
    assert.equal(list.total, 1)
    assert.equal(list.entries[0].source, 'confirmed')
  } finally {
    cleanup()
  }
})

test('memory_review reject：丢掉，不进正式记忆', async () => {
  const { tools, cleanup } = setup()
  try {
    const propose = await tools.get('memory_propose').execute({ text: '推断出来的一条' })
    const reject = await tools.get('memory_review').execute({ action: 'reject', id: propose.id })
    assert.equal(reject.pending, 0)
    assert.equal((await tools.get('memory_list').execute({})).total, 0)
  } finally {
    cleanup()
  }
})

test('memory_review confirm：记忆里已有同一条 → 不重复写入', async () => {
  const { tools, cleanup } = setup()
  try {
    await tools.get('memory_write').execute({ text: '报数字不报形容词' })
    const propose = await tools.get('memory_propose').execute({ text: '报数字不报形容词' })
    const confirm = await tools.get('memory_review').execute({ action: 'confirm', id: propose.id })
    assert.match(confirm.message, /已有同一条/)
    assert.equal((await tools.get('memory_list').execute({})).total, 1)
  } finally {
    cleanup()
  }
})

test('memory_review：confirm/reject 缺 id 抛错；不认识的 action 抛错', async () => {
  const { tools, cleanup } = setup()
  try {
    await assert.rejects(() => tools.get('memory_review').execute({ action: 'confirm' }))
    await assert.rejects(() => tools.get('memory_review').execute({ action: 'confirm', id: 'nope' }))
    await assert.rejects(() => tools.get('memory_review').execute({ action: '乱写', id: 'x' }))
  } finally {
    cleanup()
  }
})

test('memory_consolidate：默认只出计划，apply 才落盘', async () => {
  const { tools, store, cleanup } = setup()
  try {
    store.writeMemory([
      { text: '报数字不报形容词', weight: 2 },
      { text: '报数字，不报形容词', weight: 1 },
    ])
    const plan = await tools.get('memory_consolidate').execute({})
    assertLossless(plan)
    assert.equal(plan.applied, false)
    assert.equal(plan.merged, 1)
    assert.equal(store.readMemory().entries.length, 2) // 没落盘

    const applied = await tools.get('memory_consolidate').execute({ apply: true })
    assert.equal(applied.applied, true)
    assert.equal(store.readMemory().entries.length, 1)
  } finally {
    cleanup()
  }
})

test('memory_status：报出目录、条数、预算用量', async () => {
  const { tools, cleanup } = setup()
  try {
    await tools.get('memory_write').execute({ text: '甲' })
    const status = await tools.get('memory_status').execute({})
    assertLossless(status)
    assert.equal(status.total, 1)
    assert.equal(status.pending, 0)
    assert.equal(status.injected, 1)
    assert.equal(status.budgetChars, 1200)
    assert.equal(status.budgetEntries, 12)
    assert.equal(status.readOk, true)
  } finally {
    cleanup()
  }
})

test('每个工具的 render 都能吃自己的返回值，不抛', async () => {
  const { tools, cleanup } = setup()
  try {
    await tools.get('memory_write').execute({ text: '甲' })
    const cases = [
      ['memory_list', {}],
      ['memory_search', { q: '甲' }],
      ['memory_review', { action: 'list' }],
      ['memory_consolidate', {}],
      ['memory_status', {}],
    ]
    for (const [name, args] of cases) {
      const definition = tools.get(name)
      const value = await definition.execute(args)
      const blocks = definition.output.render(args, value)
      assert.ok(Array.isArray(blocks))
      assert.equal(blocks[0].type, 'text')
      assert.equal(typeof blocks[0].text, 'string')
    }
  } finally {
    cleanup()
  }
})

test('撤销函数：卸载后工具全部摘掉', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-tools-'))
  try {
    const store = createStore({ dir })
    const { ctx, tools } = makeCtx()
    const disposers = registerTools({ ctx, settings, store })
    assert.equal(tools.size, 9)
    for (const dispose of disposers) dispose()
    assert.equal(tools.size, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
