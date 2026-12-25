/**
 * Tests for the IM hard gate (`src/gate.js`) and its wiring in `index.js`.
 *
 * Run from this directory:  node --test test/*.test.mjs
 *
 * The gate can wedge a session, so the tests pin the three promises: the first
 * two tool calls of a turn are refused and the third is allowed, the gate opens
 * for good once the model says something, and every malformed input degrades to
 * "allow" instead of throwing.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../index.js'
import { DENY_REASON, MAX_DENIALS_PER_TURN, createGate } from '../src/gate.js'

const IM_ID = 'im:feishu:chat-1'
const IM_ID_2 = 'im:wecom:chat-2'

/** A logger that keeps every line, so "only warn, never throw" is assertable. */
function makeLogger() {
  const lines = []
  return {
    lines,
    info: (message) => lines.push(['info', String(message)]),
    warn: (message) => lines.push(['warn', String(message)]),
    debug: () => {},
    warns: () => lines.filter(([level]) => level === 'warn').map(([, message]) => message),
  }
}

/**
 * An agent shaped like the host's: `session` carries the id, and the tools
 * service is reached through the agent-scoped `ctx.inject(['tools'], …)`.
 *
 * Every call site the gate registers is collected in `guards`, which is how the
 * tests drive a "tool call".
 */
function makeAgent({ id = IM_ID, header = {}, withGuard = true, withCtx = true } = {}) {
  const guards = []
  const disposals = []
  const scoped = { tools: withGuard ? { guard: (fn) => guards.push(fn) } : {} }
  const agent = { session: { id, header: { id, ...header } } }
  if (withCtx) {
    agent.ctx = {
      inject(services, factory) {
        factory(scoped)
        return {
          dispose() {
            disposals.push('fiber')
          },
        }
      },
    }
  }
  return { agent, guards, disposals }
}

/** Call the registered guard the way the host would. */
function callGuard(guards, agent, index = 0) {
  return guards[index]({ agent })
}

/** A fake Cordis plugin context with the three services `apply` touches. */
function makeHost() {
  const handlers = new Map()
  const offs = []
  const disposables = []
  const ctx = {
    logger: makeLogger(),
    systemPrompt: {
      section: () => ({
        dispose() {
          disposables.push('section')
        },
      }),
    },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        offs.push(event)
        const current = handlers.get(event) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    effect(factory) {
      disposables.push(factory())
      return { dispose() {} }
    },
    emit(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    },
    async emitAsync(event, ...args) {
      for (const handler of [...(handlers.get(event) ?? [])]) await handler(...args)
    },
    /** Run every `ctx.effect` dispose callback, as plugin teardown would. */
    teardown() {
      for (const item of disposables) if (typeof item === 'function') item()
    },
    handlersOf: (event) => handlers.get(event) ?? [],
    offs,
    disposables,
  }
  return ctx
}

/** A `session/event` payload for the three types the gate cares about. */
const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
const userMessage = () => ({ type: 'user/message', data: { message: { content: [{ type: 'text', text: '你好' }] } } })
const assistantText = (text = '收到，我先看一下。') => ({
  type: 'assistant/message',
  data: { message: { content: [{ type: 'text', text }] } },
})
const assistantToolCall = () => ({
  type: 'assistant/message',
  data: { message: { content: [{ type: 'tool-call', name: 'read' }] } },
})

test('常量：每轮最多拒 2 次，理由是给模型看的中文一句', () => {
  assert.equal(MAX_DENIALS_PER_TURN, 2)
  assert.match(DENY_REASON, /先给用户回一句/)
  assert.match(DENY_REASON, /IM 渠道/)
})

test('IM 顶层：第 1、2 次工具调用被拒，第 3 次放行，之后一直放行', async () => {
  const { agent, guards } = makeAgent()
  const gate = createGate({ logger: makeLogger() })
  await gate.install(agent)

  assert.equal(guards.length, 1, '装好之后应当注册了恰好一个 guard')
  const first = callGuard(guards, agent)
  const second = callGuard(guards, agent)
  assert.equal(typeof first, 'string')
  assert.equal(typeof second, 'string')
  assert.equal(callGuard(guards, agent), undefined)
  assert.equal(callGuard(guards, agent), undefined, '到顶就放行，不许锁死')
  assert.equal(gate.stateOf(IM_ID).denied, MAX_DENIALS_PER_TURN)
})

test('拒绝理由：包含“先给用户回一句”，且与 DENY_REASON 一致', async () => {
  const { agent, guards } = makeAgent()
  const gate = createGate({ logger: makeLogger() })
  await gate.install(agent)

  const reason = callGuard(guards, agent)
  assert.equal(reason, DENY_REASON)
  assert.match(reason, /先给用户回一句/)
  assert.match(reason, /再调用工具/)
})

test('出现带 text 的 assistant/message 后立即放行', async () => {
  const { agent, guards } = makeAgent()
  const gate = createGate({ logger: makeLogger() })

  gate.onEvent(agent.session, turnStart(1))
  await gate.install(agent)
  assert.equal(typeof callGuard(guards, agent), 'string', '第一次调用被拒')

  gate.onEvent(agent.session, assistantText('我先回一句'))
  assert.equal(callGuard(guards, agent), undefined, '说过话就放行')
  assert.equal(callGuard(guards, agent), undefined)
})

test('只有工具调用的 assistant/message 不算“说话”', async () => {
  const { agent, guards } = makeAgent()
  const gate = createGate({ logger: makeLogger() })
  await gate.install(agent)

  gate.onEvent(agent.session, assistantToolCall())
  assert.equal(gate.stateOf(IM_ID).spoken, false)
  assert.equal(typeof callGuard(guards, agent), 'string')

  gate.onEvent(agent.session, assistantText('   '))
  assert.equal(gate.stateOf(IM_ID).spoken, false, '空白 text 不算说话')
  assert.equal(typeof callGuard(guards, agent), 'string')
})

test('content 是字符串时也算说话（宿主不只有分片一种形态）', async () => {
  const { agent, guards } = makeAgent()
  const gate = createGate({ logger: makeLogger() })
  await gate.install(agent)

  gate.onEvent(agent.session, { type: 'assistant/message', data: { message: { content: '好的，收到' } } })
  assert.equal(gate.stateOf(IM_ID).spoken, true)
  assert.equal(callGuard(guards, agent), undefined)
})

test('turn/start 重置后再次拒绝（新一轮重新计数）', async () => {
  const { agent, guards } = makeAgent()
  const gate = createGate({ logger: makeLogger() })
  await gate.install(agent)

  gate.onEvent(agent.session, turnStart(1))
  assert.equal(typeof callGuard(guards, agent), 'string')
  assert.equal(typeof callGuard(guards, agent), 'string')
  assert.equal(callGuard(guards, agent), undefined)
  gate.onEvent(agent.session, assistantText())
  assert.equal(callGuard(guards, agent), undefined)

  gate.onEvent(agent.session, turnStart(2))
  const state = gate.stateOf(IM_ID)
  assert.equal(state.denied, 0)
  assert.equal(state.spoken, false)
  assert.equal(state.turnKey, 2)
  assert.equal(typeof callGuard(guards, agent), 'string', '新一轮的第 1 次又被拒')
  assert.equal(typeof callGuard(guards, agent), 'string')
  assert.equal(callGuard(guards, agent), undefined)
})

test('turnKey：有 data.turn 用它，没有就自增计数', async () => {
  const { agent } = makeAgent()
  const gate = createGate({ logger: makeLogger() })
  await gate.install(agent)

  gate.onEvent(agent.session, { type: 'turn/start', data: {} })
  assert.equal(gate.stateOf(IM_ID).turnKey, 1)
  gate.onEvent(agent.session, { type: 'turn/start' })
  assert.equal(gate.stateOf(IM_ID).turnKey, 2)
  gate.onEvent(agent.session, turnStart(7))
  assert.equal(gate.stateOf(IM_ID).turnKey, 7)
  gate.onEvent(agent.session, { type: 'turn/start', data: { turn: 'not-a-number' } })
  assert.equal(gate.stateOf(IM_ID).turnKey, 4, '非法 turn 回退到自增计数')
})

test('user/message：没有 turn/start 的冷恢复会话也重置；同一轮内不重置', async () => {
  const { agent, guards } = makeAgent()
  const gate = createGate({ logger: makeLogger() })
  await gate.install(agent)

  // 冷恢复：IM 会话没有 turn/start，用户消息就是这一轮的开头。
  gate.onEvent(agent.session, userMessage())
  assert.equal(gate.stateOf(IM_ID).denied, 0)
  assert.equal(typeof callGuard(guards, agent), 'string')
  assert.equal(typeof callGuard(guards, agent), 'string')

  // 已经是 turn/start 标记过的一轮：再来 user/message 不清零，否则额度会被刷。
  gate.onEvent(agent.session, turnStart(3))
  assert.equal(typeof callGuard(guards, agent), 'string')
  assert.equal(typeof callGuard(guards, agent), 'string')
  gate.onEvent(agent.session, userMessage())
  assert.equal(gate.stateOf(IM_ID).denied, MAX_DENIALS_PER_TURN, '同一轮内 user/message 不重置')
  assert.equal(callGuard(guards, agent), undefined)
})

test('非 IM 会话：不装、不拒', async () => {
  const { agent, guards } = makeAgent({ id: 'web:local:abc' })
  const gate = createGate({ logger: makeLogger() })

  assert.equal(await gate.install(agent), undefined)
  assert.equal(guards.length, 0)
  assert.equal(gate.installedCount(), 0)
  assert.equal(gate.size(), 0)
  assert.equal(gate.decide({ agent }), undefined)
})

test('子智能体：即使会话 id 是 im: 也不装（origin=subagent）', async () => {
  const { agent, guards } = makeAgent({ header: { origin: 'subagent' } })
  const gate = createGate({ logger: makeLogger() })

  assert.equal(await gate.install(agent), undefined)
  assert.equal(guards.length, 0)
  assert.equal(gate.installedCount(), 0)
})

test('子智能体：delegationDepth>0 不装；已装会话里的子智能体调用也放行', async () => {
  const delegated = makeAgent({ header: { delegationDepth: 2 } })
  const gate = createGate({ logger: makeLogger() })
  assert.equal(await gate.install(delegated.agent), undefined)
  assert.equal(delegated.guards.length, 0)

  const { agent, guards } = makeAgent()
  await gate.install(agent)
  const child = { session: { id: 'im:feishu:chat-1', header: { id: 'im:feishu:chat-1', origin: 'subagent' } } }
  assert.equal(guards[0]({ agent: child }), undefined, '子智能体的调用一律放行')
  assert.equal(callGuard(guards, agent), DENY_REASON, '同一个会话的顶层调用仍被拒')
})

test('拿不到 tools.guard：只 warn，不抛、不装', async () => {
  const logger = makeLogger()
  const { agent, guards } = makeAgent({ withGuard: false })
  const gate = createGate({ logger })

  const fiber = await gate.install(agent)
  assert.ok(fiber, '注入本身成功，返回的是 Fiber')
  assert.equal(guards.length, 0)
  assert.equal(gate.installedCount(), 1)
  assert.ok(logger.warns().some((line) => line.includes('tools.guard')), '应当有一行 warn 说明原因')
})

test('注入回调给空 scoped：不抛，只 warn', async () => {
  const logger = makeLogger()
  const agent = { session: { id: IM_ID, header: { id: IM_ID } } }
  agent.ctx = {
    inject(services, factory) {
      factory(undefined)
      return { dispose() {} }
    },
  }
  const gate = createGate({ logger })
  assert.doesNotThrow(() => gate.install(agent))
  assert.ok(logger.warns().length >= 1)
})

test('拿不到 agent.ctx：只 warn，不抛', async () => {
  const logger = makeLogger()
  const { agent } = makeAgent({ withCtx: false })
  const gate = createGate({ logger })

  assert.doesNotThrow(() => gate.install(agent))
  assert.equal(gate.installedCount(), 0)
  assert.ok(logger.warns().some((line) => line.includes('作用域上下文')))
})

test('ctx.inject 抛错：只 warn，不抛', async () => {
  const logger = makeLogger()
  const { agent } = makeAgent()
  agent.ctx.inject = () => {
    throw new Error('boom')
  }
  const gate = createGate({ logger })

  assert.doesNotThrow(() => gate.install(agent))
  assert.equal(gate.installedCount(), 0)
  assert.ok(logger.warns().some((line) => line.includes('boom')))
})

test('状态按会话隔离：一个会话被拒满不影响另一个', async () => {
  const a = makeAgent()
  const b = makeAgent({ id: IM_ID_2 })
  const gate = createGate({ logger: makeLogger() })
  await gate.install(a.agent)
  await gate.install(b.agent)

  assert.equal(callGuard(a.guards, a.agent), DENY_REASON)
  assert.equal(callGuard(a.guards, a.agent), DENY_REASON)
  assert.equal(callGuard(a.guards, a.agent), undefined, 'A 到顶放行')

  assert.equal(gate.stateOf(IM_ID).denied, 2)
  assert.equal(gate.stateOf(IM_ID_2).denied, 0)
  assert.equal(callGuard(b.guards, b.agent), DENY_REASON, 'B 自己的第 1 次仍被拒')
  assert.equal(callGuard(b.guards, b.agent), DENY_REASON)
  assert.equal(callGuard(b.guards, b.agent), undefined)
})

test('同一个 agent 重复 install：只注册一个 guard', async () => {
  const { agent, guards } = makeAgent()
  const gate = createGate({ logger: makeLogger() })

  const first = await gate.install(agent)
  const second = await gate.install(agent)
  assert.equal(first, second)
  assert.equal(guards.length, 1)
  assert.equal(gate.installedCount(), 1)
})

test('exec 畸形 / 没有 agent：不抛；有兜底会话 id 时仍能拒', async () => {
  const { agent, guards } = makeAgent()
  const gate = createGate({ logger: makeLogger() })
  await gate.install(agent)

  for (const junk of [undefined, null, 0, 'x', {}, { agent: 5 }, { session: null }]) {
    assert.equal(gate.decide(junk), undefined, `decide(${String(junk)}) 应当放行`)
  }
  // 宿主没给 exec.agent 时靠安装时的会话 id：它本身就是 IM 会话。
  assert.equal(gate.decide({}, IM_ID), DENY_REASON)
  assert.equal(gate.stateOf(IM_ID).denied, 1, '兜底路径与 agent 路径共用同一份状态')
  assert.equal(callGuard(guards, agent), DENY_REASON, '这份状态就是该会话的额度')
})

test('事件畸形 / 非 IM 会话：onEvent 不抛、不建状态', async () => {
  const gate = createGate({ logger: makeLogger() })
  const { agent } = makeAgent()
  await gate.install(agent)

  for (const event of [undefined, null, {}, { type: 'turn/end', data: {} }, { type: 'assistant/message' }]) {
    assert.doesNotThrow(() => gate.onEvent(agent.session, event))
  }
  assert.doesNotThrow(() => gate.onEvent(undefined, turnStart(1)))
  assert.doesNotThrow(() => gate.onEvent({ id: 'web:local:abc' }, turnStart(1)))
  assert.equal(gate.size(), 1, '只有事件里的那个 IM 会话建了状态，非 IM 不建')

  gate.onEvent(agent.session, { type: 'assistant/message', data: { message: null } })
  assert.equal(gate.stateOf(IM_ID).spoken, false)
})

test('apply 接线：agent/created 装闸门，session/event 驱动，agent/disposed 清理', async () => {
  const ctx = makeHost()
  apply(ctx, {})

  const { agent, guards, disposals } = makeAgent()
  await ctx.emitAsync('agent/created', { agent })
  assert.equal(guards.length, 1, 'agent/created 里应当装好闸门')

  ctx.emit('session/event', agent.session, turnStart(1))
  assert.equal(typeof callGuard(guards, agent), 'string')
  assert.equal(typeof callGuard(guards, agent), 'string')
  assert.equal(callGuard(guards, agent), undefined)

  // 新一轮：session/event 的 turn/start 让计数归零。
  ctx.emit('session/event', agent.session, turnStart(2))
  assert.equal(typeof callGuard(guards, agent), 'string', 'turn/start 之后重新计数')

  // 说话之后放行：assistant/message 由 session/event 喂进来。
  ctx.emit('session/event', agent.session, assistantText())
  assert.equal(callGuard(guards, agent), undefined, '说过话就整轮放行')

  await ctx.emitAsync('agent/disposed', { agent })
  assert.deepEqual(disposals, ['fiber'], 'agent/disposed 要释放注入的 Fiber')
})

test('apply 接线：非 IM 的 agent 不装', async () => {
  const ctx = makeHost()
  apply(ctx, {})

  const web = makeAgent({ id: 'web:local:abc' })
  await ctx.emitAsync('agent/created', { agent: web.agent })
  const sub = makeAgent({ header: { origin: 'subagent' } })
  await ctx.emitAsync('agent/created', { agent: sub.agent })

  assert.equal(web.guards.length, 0)
  assert.equal(sub.guards.length, 0)
})

test('apply 接线：ctx.effect 的 dispose 取消订阅并释放段落', () => {
  const ctx = makeHost()
  apply(ctx, {})

  assert.deepEqual(
    [...ctx.handlersOf('agent/created'), ...ctx.handlersOf('agent/disposed'), ...ctx.handlersOf('session/event')].length,
    3,
    '三个事件各订阅一次',
  )

  ctx.teardown()
  assert.equal(ctx.handlersOf('agent/created').length, 0)
  assert.equal(ctx.handlersOf('agent/disposed').length, 0)
  assert.equal(ctx.handlersOf('session/event').length, 0)
  assert.ok(ctx.disposables.includes('section'), '系统提示词段也要释放')
  assert.deepEqual([...ctx.offs].sort(), ['agent/created', 'agent/disposed', 'session/event'])
})

test('apply 接线：宿主没有 ctx.on 时只 warn，系统提示词段照常注册', () => {
  const sections = []
  const logger = makeLogger()
  const ctx = {
    logger,
    systemPrompt: {
      section(options) {
        sections.push(options)
        return { dispose() {} }
      },
    },
    effect(factory) {
      return factory()
    },
  }

  assert.doesNotThrow(() => apply(ctx, {}))
  assert.equal(sections.length, 1)
  assert.ok(logger.warns().some((line) => line.includes('ctx.on()')))
})
