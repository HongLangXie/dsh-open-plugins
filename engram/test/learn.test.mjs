/**
 * 自动学习与入口接线。
 *
 * 守的风险：
 *   - 把 AGENTS.md 注入、工具结果、子智能体的话当成"使用者的偏好"（记错）；
 *   - 学习失败把会话搞挂；
 *   - 注册不可逆（禁用再启用会重复注册）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply, inject, name } from '../index.js'
import { createLearner } from '../src/learn.js'
import { normalizeSettings, SECTION_NAME } from '../src/settings.js'
import { createStore } from '../src/store.js'

const settings = normalizeSettings({}, { DSH_HOME: 'C:\\dsh-home' })

/**
 * 造一条"使用者亲手打的"消息。
 *
 * 必须带 `clientTimeZone`——那是客户端上下文，只有人在客户端里发消息才有
 * （`isUserAuthored` 的判据，见 src/extract.js）。
 */
function userEvent(text, id = 'msg-1') {
  return {
    type: 'user/message',
    data: { id, role: 'user', source: { kind: 'user', rpcId: `rpc-${id}`, clientTimeZone: 'Etc/GMT-8' }, content: text },
  }
}

/** 造一条"别的插件投进来的"消息：kind 也是 user，但没有客户端上下文。 */
function pluginEvent(text, id = 'plugin-1') {
  return { type: 'user/message', data: { id, role: 'user', source: { kind: 'user', rpcId: 'guard-check-1796311072' }, content: text } }
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-learn-'))
  const store = createStore({ dir })
  const learner = createLearner({ settings, store })
  return { dir, store, learner, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('学习者：使用者亲口说的方向 → 直接进正式记忆', () => {
  const { store, learner, cleanup } = setup()
  try {
    learner.handle({ header: {} }, userEvent('以后示例里的称呼统一用「小助手」。'))
    const memory = store.readMemory()
    assert.equal(memory.entries.length, 1)
    assert.equal(memory.entries[0].source, 'user')
  } finally {
    cleanup()
  }
})

test('学习者：AGENTS.md 注入（source.kind=agent-instructions）不学', () => {
  const { store, learner, cleanup } = setup()
  try {
    learner.handle(
      { header: {} },
      { type: 'user/message', data: { id: 'm1', source: { kind: 'agent-instructions' }, content: '以后报进度用数字。' } },
    )
    assert.equal(store.readMemory().entries.length, 0)
  } finally {
    cleanup()
  }
})

test('学习者：别的插件投进来的消息（kind=user 但无 clientTimeZone）不学', () => {
  const { store, learner, cleanup } = setup()
  try {
    // guard-check 的自动自检指令：真机上就是这么被误记进记忆库的。
    learner.handle({ header: {} }, pluginEvent('不要调用任何工具，不要读写文件，不要改动任何东西。'))
    assert.equal(store.readMemory().entries.length, 0)
  } finally {
    cleanup()
  }
})

test('学习者：子智能体不学', () => {
  const { store, learner, cleanup } = setup()
  try {
    learner.handle({ header: { origin: 'subagent' } }, userEvent('以后报进度用数字。'))
    learner.handle({ header: { delegationDepth: 2 } }, userEvent('以后先看结论。', 'msg-2'))
    assert.equal(store.readMemory().entries.length, 0)
  } finally {
    cleanup()
  }
})

test('学习者：同一条消息重复投递只学一次', () => {
  const { store, learner, cleanup } = setup()
  try {
    const event = userEvent('以后报进度用数字。', 'same-id')
    learner.handle({ header: {} }, event)
    learner.handle({ header: {} }, event)
    assert.equal(store.readMemory().entries.length, 1)
  } finally {
    cleanup()
  }
})

test('学习者：说第二遍 → 提权重，不新增条目', () => {
  const { store, learner, cleanup } = setup()
  try {
    learner.handle({ header: {} }, userEvent('以后报进度用数字。', 'm1'))
    const before = store.readMemory().entries[0].weight
    learner.handle({ header: {} }, userEvent('以后报进度用数字。', 'm2'))
    const memory = store.readMemory()
    assert.equal(memory.entries.length, 1)
    assert.ok(memory.entries[0].weight > before)
  } finally {
    cleanup()
  }
})

test('学习者：非 user/message 事件直接忽略', () => {
  const { store, learner, cleanup } = setup()
  try {
    learner.handle({ header: {} }, { type: 'assistant/message', data: { content: '以后报进度用数字。' } })
    learner.handle({ header: {} }, { type: 'turn/start', data: {} })
    assert.equal(store.readMemory().entries.length, 0)
  } finally {
    cleanup()
  }
})

test('学习者：store 抛异常 → 不冒出去（学习失败不许影响会话）', () => {
  const broken = {
    readMemory() {
      throw new Error('boom')
    },
    writeMemory() {
      throw new Error('boom')
    },
  }
  const learner = createLearner({ settings, store: broken })
  assert.doesNotThrow(() => learner.handle({ header: {} }, userEvent('以后报进度用数字。')))
})

test('学习者：autoLearn=false 时什么都不做', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-learn-'))
  try {
    const store = createStore({ dir })
    const off = normalizeSettings({ autoLearn: false }, { DSH_HOME: 'C:\\dsh-home' })
    const learner = createLearner({ settings: off, store })
    learner.handle({ header: {} }, userEvent('以后报进度用数字。'))
    assert.equal(store.readMemory().entries.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 入口接线 ----

function makeCtx() {
  const sections = []
  const tools = new Map()
  const listeners = []
  const base = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      return fn()
    },
    on(event, handler) {
      listeners.push({ event, handler })
      return () => {
        const index = listeners.findIndex((item) => item.handler === handler)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
    },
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
  return { ctx, sections, tools, listeners }
}

test('入口元数据：名字与依赖', () => {
  assert.equal(name, 'engram')
  assert.deepEqual(inject, ['systemPrompt', 'tools'])
})

test('apply：注册系统提示词段（段名 / order / interpolate:false / text 是函数）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-apply-'))
  try {
    const { ctx, sections } = makeCtx()
    apply(ctx, { memoryDir: dir })
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, SECTION_NAME)
    assert.equal(sections[0].order, 5)
    assert.equal(sections[0].interpolate, false)
    assert.equal(typeof sections[0].text, 'function')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('apply：注册 9 个工具 + 订阅 session/event', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-apply-'))
  try {
    const { ctx, tools, listeners } = makeCtx()
    apply(ctx, { memoryDir: dir })
    assert.equal(tools.size, 9)
    assert.equal(listeners.length, 1)
    assert.equal(listeners[0].event, 'session/event')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('apply：enabled=false 时什么都不注册', () => {
  const { ctx, sections, tools, listeners } = makeCtx()
  apply(ctx, { enabled: false })
  assert.equal(sections.length, 0)
  assert.equal(tools.size, 0)
  assert.equal(listeners.length, 0)
})

test('apply：宿主没有 systemPrompt.section → 不崩，工具照常注册', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-apply-'))
  try {
    const tools = new Map()
    const base = {
      logger: { info() {}, warn() {} },
      effect(fn) {
        return fn()
      },
      on() {
        return () => {}
      },
      systemPrompt: {},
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
        throw new Error(`未声明：${String(key)}`)
      },
    })
    assert.doesNotThrow(() => apply(ctx, { memoryDir: dir }))
    assert.equal(tools.size, 9)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('apply：section.text 在真实 store 上端到端出内容', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-apply-'))
  try {
    const { ctx, sections } = makeCtx()
    apply(ctx, { memoryDir: dir })
    const store = createStore({ dir })
    store.writeMemory([{ text: '报数字不报形容词', weight: 1 }])
    const text = sections[0].text({ agent: { session: { header: { delegationDepth: 0 } } } })
    assert.match(text, /报数字不报形容词/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('apply：session/event 监听器把使用者的话学进记忆', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-apply-'))
  try {
    const { ctx, listeners } = makeCtx()
    apply(ctx, { memoryDir: dir })
    listeners[0].handler({ header: {} }, userEvent('以后示例里的称呼统一用「小助手」。'))
    // 监听器是 fire-and-forget，等一个微任务周期。
    await new Promise((resolve) => setTimeout(resolve, 10))
    const store = createStore({ dir })
    assert.equal(store.readMemory().entries.length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
