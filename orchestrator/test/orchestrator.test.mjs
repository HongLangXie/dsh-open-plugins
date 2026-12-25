// Unit tests for the orchestrator plugin: the pure model helpers plus the five tools.
// Everything runs against a fake ctx -- no real host services, no DSH_HOME, no files.
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildUserMessage, isSubagentSession, matchWorkspace, sendMode } from '../src/model.js'
import { ensureSignal, listSessions, listWorkspaces } from '../src/state.js'
import { OUTPUT_SCHEMA, registerTools, render } from '../src/tools.js'

// ---------------------------------------------------------------- test doubles

// Fake agent: records every delivered message.
function makeAgent() {
  const calls = []
  return {
    calls,
    followup(message) {
      calls.push(message)
      return Promise.resolve()
    },
  }
}

// Fake ctx: only the three host services the plugin actually asks for.
function makeCtx({
  workspaces = [],
  sessions = [],
  create,
  resolveAgent: resolveAgentImpl,
  agentsGet,
  agentsResume,
  config = {},
} = {}) {
  const registry = new Map()
  const ctx = {
    tools: {
      register(definition) {
        registry.set(definition.name, definition)
      },
    },
    get(name) {
      if (name === 'workspaceController') {
        return {
          follow: async () =>
            (async function* snapshot() {
              yield { value: { items: workspaces, archivedSessionIds: [] } }
            })(),
        }
      }
      if (name === 'sessionController') {
        return {
          list: async () => ({ items: sessions }),
          create: create ?? (async () => ({ sessionId: 'new-1' })),
          resolveAgent: resolveAgentImpl ?? (async () => ({ agent: makeAgent() })),
        }
      }
      if (name === 'agents') {
        return { get: agentsGet ?? (() => undefined), resume: agentsResume }
      }
      return null
    },
  }
  const definitions = registerTools(ctx, config)
  return { ctx, registry, definitions }
}

// Caller context: the session that invokes the tool.
function callerExec(id = 'caller-1') {
  return { agent: { session: { id } } }
}

// JSON round-trip must be lossless; an undefined anywhere is a host-serialization bug.
function assertLossless(value) {
  const roundTrip = JSON.parse(JSON.stringify(value))
  assert.deepEqual(roundTrip, value)
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (node && typeof node === 'object') {
      for (const [key, child] of Object.entries(node)) {
        assert.notStrictEqual(child, undefined, `field ${key} is undefined`)
        walk(child)
      }
    }
  }
  walk(value)
  return roundTrip
}

// ---------------------------------------------------------------- shared fixtures

const WORKSPACES = [
  { workspaceId: 'w1', title: 'Alpha', path: 'C:\\Work\\Alpha', sessionIds: ['s1', 's2'] },
  { workspaceId: 'w2', title: 'Beta', path: 'D:/work/beta', sessionIds: ['s3'] },
]

const SESSIONS = [
  { sessionId: 's1', running: true, cwd: 'C:\\Work\\Alpha' },
  { sessionId: 's2', running: true, cwd: 'C:\\Work\\Alpha' },
  { sessionId: 's3', running: false, cwd: 'D:/work/beta' },
]

const LIST_WORKSPACES = [{ workspaceId: 'w1', title: 'Alpha', path: 'C:\\work\\alpha' }]

const LIST_SESSIONS = [
  { sessionId: 'a1', running: true, cwd: 'C:\\work\\alpha', projections: { values: { title: '一号' } } },
  { sessionId: 'a2', running: false, cwd: 'C:\\work\\alpha', projections: { values: { title: '二号' } } },
  {
    sessionId: 'a3',
    running: false,
    origin: 'subagent',
    cwd: 'C:\\work\\alpha',
    projections: { values: { title: '子会话' } },
  },
]

// ---------------------------------------------------------------- registration

test('registerTools 注册 5 个工具，参数与输出声明齐全', () => {
  const { definitions, registry } = makeCtx()
  assert.deepEqual(
    definitions.map((definition) => definition.name),
    ['session_workspaces', 'session_list', 'session_create', 'session_send', 'session_continue'],
  )
  assert.equal(registry.size, 5)

  for (const definition of definitions) {
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.description.length > 0)
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.parameters.additionalProperties, false)
    assert.equal(typeof definition.execute, 'function')
    assert.equal(definition.output.schema, OUTPUT_SCHEMA)
    assert.equal(typeof definition.output.render, 'function')
  }
})

test('render 把 summary 与 details 拼成一段文本', () => {
  const parts = render({}, { ok: true, summary: '共 1 个工作区', details: { total: 1 } })
  assert.equal(Array.isArray(parts), true)
  assert.equal(parts.length, 1)
  assert.equal(parts[0].type, 'text')
  assert.ok(parts[0].text.startsWith('共 1 个工作区'))
  assert.ok(parts[0].text.includes('"total": 1'))
})

// ---------------------------------------------------------------- model.js

test('buildUserMessage 生成带唯一 id 的用户消息；空白文本抛错', () => {
  const first = buildUserMessage('  写测试  ')
  const second = buildUserMessage('写测试')

  assert.equal(typeof first.id, 'string')
  assert.ok(first.id.length > 0)
  assert.notEqual(first.id, second.id)
  assert.equal(first.role, 'user')
  assert.equal(first.content[0].type, 'text')
  assert.equal(first.content[0].text, '写测试')

  assert.throws(() => buildUserMessage('   '), /消息文本不能为空/)
  assert.throws(() => buildUserMessage(null), /消息文本不能为空/)
})

test('matchWorkspace 命中 workspaceId', () => {
  const items = [
    { workspaceId: 'w1', title: 'Alpha', path: 'C:\\Work\\Alpha' },
    { workspaceId: 'w2', title: 'Beta', path: 'D:\\Work\\Beta' },
  ]
  const matched = matchWorkspace(items, 'w2')
  assert.equal(matched.ok, true)
  assert.equal(matched.workspace.workspaceId, 'w2')
})

test('matchWorkspace 忽略路径大小写与斜杠差异', () => {
  const items = [
    { workspaceId: 'w1', title: 'Alpha', path: 'C:\\Work\\Alpha' },
    { workspaceId: 'w2', title: 'Beta', path: 'D:\\Work\\Beta' },
  ]
  const matched = matchWorkspace(items, 'c:/work/alpha/')
  assert.equal(matched.ok, true)
  assert.equal(matched.workspace.workspaceId, 'w1')
})

test('matchWorkspace 唯一标题子串命中', () => {
  const items = [
    { workspaceId: 't1', title: '营销活动页', path: 'C:\\proj\\one' },
    { workspaceId: 't2', title: '内部工具', path: 'C:\\proj\\two' },
  ]
  const matched = matchWorkspace(items, '营销')
  assert.equal(matched.ok, true)
  assert.equal(matched.workspace.workspaceId, 't1')
})

test('matchWorkspace 未知查询返回 not-found，空查询也给 not-found', () => {
  const items = [
    { workspaceId: 't1', title: '营销活动页', path: 'C:\\proj\\one' },
    { workspaceId: 't2', title: '内部工具', path: 'C:\\proj\\two' },
  ]

  const missing = matchWorkspace(items, '不存在的名字')
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'not-found')
  assert.equal(missing.candidates.length, 2)
  assert.equal(missing.candidates[0].workspaceId, 't1')

  const empty = matchWorkspace(items, '   ')
  assert.equal(empty.ok, false)
  assert.equal(empty.reason, 'not-found')
  assert.deepEqual(empty.candidates, [])
})

test('matchWorkspace 同标题多条返回 ambiguous，候选最多 5 条', () => {
  const items = Array.from({ length: 7 }, (_, index) => ({
    workspaceId: `d${index}`,
    title: '同名工作区',
    path: `C:\\p\\i${index}`,
  }))

  const matched = matchWorkspace(items, '同名工作区')
  assert.equal(matched.ok, false)
  assert.equal(matched.reason, 'ambiguous')
  assert.ok(matched.candidates.length <= 5)
  assert.equal(matched.candidates.length, 5)
  assert.equal(matched.candidates[0].title, '同名工作区')
})

test('sendMode 与 isSubagentSession 的准入判定', () => {
  assert.equal(sendMode({ running: false }).allowed, true)
  assert.equal(sendMode({}).allowed, true)
  assert.deepEqual(sendMode({ running: true }), { allowed: false, code: 'target-running' })
  assert.equal(sendMode({ running: true, queue: true }).allowed, true)

  assert.equal(isSubagentSession(null), false)
  assert.equal(isSubagentSession({}), false)
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
  assert.equal(isSubagentSession({ header: { delegationDepth: 1 } }), true)
  assert.equal(isSubagentSession({ header: { delegationDepth: 0 } }), false)
})

// ---------------------------------------------------------------- session_workspaces

test('session_workspaces 统计工作区与会话数，输出可 JSON 往返', async () => {
  const { registry } = makeCtx({ workspaces: WORKSPACES, sessions: SESSIONS })

  const result = await registry.get('session_workspaces').execute({}, callerExec())

  assert.equal(result.ok, true)
  assert.equal(result.details.total, 2)
  assert.deepEqual(
    result.details.workspaces.map((workspace) => [
      workspace.workspaceId,
      workspace.sessionCount,
      workspace.runningCount,
    ]),
    [
      ['w1', 2, 2],
      ['w2', 1, 0],
    ],
  )
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

// ---------------------------------------------------------------- session_list

test('session_list 默认不列子智能体会话', async () => {
  const { registry } = makeCtx({ workspaces: LIST_WORKSPACES, sessions: LIST_SESSIONS })

  const result = await registry.get('session_list').execute({}, callerExec())

  assert.equal(result.ok, true)
  assert.equal(result.details.total, 2)
  assert.equal(result.details.shown, 2)
  assert.deepEqual(
    result.details.items.map((item) => item.sessionId),
    ['a1', 'a2'],
  )
  assert.equal(
    result.details.items.every((item) => item.origin !== 'subagent'),
    true,
  )
})

test('session_list includeSubagents:true 放行子会话', async () => {
  const { registry } = makeCtx({ workspaces: LIST_WORKSPACES, sessions: LIST_SESSIONS })

  const result = await registry.get('session_list').execute({ includeSubagents: true }, callerExec())

  assert.equal(result.ok, true)
  assert.equal(result.details.total, 3)
  assert.equal(result.details.shown, 3)
  assert.deepEqual(
    result.details.items.map((item) => item.sessionId).sort(),
    ['a1', 'a2', 'a3'],
  )
})

test('session_list status:"running" 只留运行中的会话', async () => {
  const { registry } = makeCtx({ workspaces: LIST_WORKSPACES, sessions: LIST_SESSIONS })

  const result = await registry.get('session_list').execute({ status: 'running' }, callerExec())

  assert.equal(result.ok, true)
  assert.equal(result.details.total, 1)
  assert.equal(result.details.items[0].running, true)
  assert.deepEqual(
    result.details.items.map((item) => item.sessionId),
    ['a1'],
  )
})

test('session_list limit:1 只收窄 shown，不改 total', async () => {
  const { registry } = makeCtx({ workspaces: LIST_WORKSPACES, sessions: LIST_SESSIONS })

  const result = await registry.get('session_list').execute({ limit: 1 }, callerExec())

  assert.equal(result.ok, true)
  assert.equal(result.details.total, 2)
  assert.equal(result.details.shown, 1)
  assert.equal(result.details.items.length, 1)
})

// ---------------------------------------------------------------- session_create

test('session_create 建会话并投递首条任务（消息带 id）', async () => {
  const agent = makeAgent()
  const createCalls = []
  const { registry } = makeCtx({
    workspaces: LIST_WORKSPACES,
    create: async (params) => {
      createCalls.push(params)
      return { sessionId: 'new-1' }
    },
    resolveAgent: async () => ({ agent }),
  })

  const result = await registry
    .get('session_create')
    .execute({ workspace: 'w1', prompt: '统计一下' }, callerExec('caller-1'))

  assert.equal(result.ok, true)
  assert.equal(createCalls.length, 1)
  assert.deepEqual(createCalls[0], { workspaceId: 'w1' })
  assert.equal(agent.calls.length, 1)
  assert.equal(typeof agent.calls[0].id, 'string')
  assert.ok(agent.calls[0].id.length > 0)
  assert.equal(agent.calls[0].role, 'user')
  assert.equal(agent.calls[0].content[0].text, '统计一下')
  assert.equal(result.details.sessionId, 'new-1')
  assert.equal(result.details.delivered, true)
})

test('session_create 工作区不存在时不开会话', async () => {
  const createCalls = []
  const { registry } = makeCtx({
    workspaces: LIST_WORKSPACES,
    create: async (params) => {
      createCalls.push(params)
      return { sessionId: 'new-1' }
    },
  })

  const result = await registry
    .get('session_create')
    .execute({ workspace: '根本不存在', prompt: 'x' }, callerExec('caller-1'))

  assert.equal(result.ok, false)
  assert.equal(result.details.code, 'workspace-not-found')
  assert.equal(createCalls.length, 0)
})

test('session_create 拒绝子智能体调用方', async () => {
  const createCalls = []
  const { registry } = makeCtx({
    workspaces: LIST_WORKSPACES,
    create: async (params) => {
      createCalls.push(params)
      return { sessionId: 'new-1' }
    },
  })
  const subagentExec = { agent: { session: { id: 'sub-1', header: { delegationDepth: 1 } } } }

  const result = await registry.get('session_create').execute({ workspace: 'w1', prompt: 'x' }, subagentExec)

  assert.equal(result.ok, false)
  assert.equal(result.details.code, 'subagent-caller')
  assert.equal(createCalls.length, 0)
})

// ---------------------------------------------------------------- session_send

test('session_send 目标在跑时默认拒绝，queue:true 才投递', async () => {
  const agent = makeAgent()
  const { registry } = makeCtx({
    workspaces: LIST_WORKSPACES,
    sessions: [{ sessionId: 't1', running: true, cwd: 'C:\\work\\alpha' }],
    resolveAgent: async () => ({ agent }),
  })
  const send = registry.get('session_send')

  const blocked = await send.execute({ sessionId: 't1', prompt: '插队' }, callerExec('caller-1'))
  assert.equal(blocked.ok, false)
  assert.equal(blocked.details.code, 'target-running')
  assert.equal(blocked.details.running, true)
  assert.equal(agent.calls.length, 0)

  const allowed = await send.execute({ sessionId: 't1', prompt: '插队', queue: true }, callerExec('caller-1'))
  assert.equal(allowed.ok, true)
  assert.equal(allowed.details.delivered, true)
  assert.equal(allowed.details.resumed, false)
  assert.equal(agent.calls.length, 1)
  assert.equal(agent.calls[0].content[0].text, '插队')
})

test('session_send 目标离线时经 agents.resume 恢复并送达', async () => {
  const coldAgent = makeAgent()
  const resumeCalls = []
  const { registry } = makeCtx({
    workspaces: LIST_WORKSPACES,
    sessions: [{ sessionId: 'cold-1', running: false, cwd: 'C:\\work\\alpha' }],
    resolveAgent: async () => ({ agent: null }),
    agentsGet: () => undefined,
    agentsResume: async (params) => {
      resumeCalls.push(params)
      return { agent: coldAgent }
    },
  })

  const result = await registry
    .get('session_send')
    .execute({ sessionId: 'cold-1', prompt: '醒醒' }, callerExec('caller-1'))

  assert.equal(result.ok, true)
  assert.equal(result.details.resumed, true)
  assert.equal(result.details.delivered, true)
  assert.equal(coldAgent.calls.length, 1)
  assert.equal(coldAgent.calls[0].content[0].text, '醒醒')
  assert.deepEqual(resumeCalls, [{ resumeSessionId: 'cold-1' }])
})

test('session_send 拒绝给自己投递，也不驱动子智能体会话', async () => {
  const agent = makeAgent()
  const { registry } = makeCtx({
    workspaces: LIST_WORKSPACES,
    sessions: [
      { sessionId: 'caller-1', running: false, cwd: 'C:\\work\\alpha' },
      { sessionId: 'sub-9', running: false, origin: 'subagent', cwd: 'C:\\work\\alpha' },
    ],
    resolveAgent: async () => ({ agent }),
  })
  const send = registry.get('session_send')

  const selfTarget = await send.execute({ sessionId: 'caller-1', prompt: '喂' }, callerExec('caller-1'))
  assert.equal(selfTarget.ok, false)
  assert.equal(selfTarget.details.code, 'self-target')

  const subTarget = await send.execute({ sessionId: 'sub-9', prompt: '喂' }, callerExec('caller-1'))
  assert.equal(subTarget.ok, false)
  assert.equal(subTarget.details.code, 'target-subagent')

  assert.equal(agent.calls.length, 0)
})

// ---------------------------------------------------------------- session_continue

test('session_continue 不给 text 时发送「继续」', async () => {
  const agent = makeAgent()
  const { registry } = makeCtx({
    workspaces: LIST_WORKSPACES,
    sessions: [{ sessionId: 'idle-1', running: false, cwd: 'C:\\work\\alpha' }],
    resolveAgent: async () => ({ agent }),
  })

  const result = await registry.get('session_continue').execute({ sessionId: 'idle-1' }, callerExec('caller-1'))

  assert.equal(result.ok, true)
  assert.equal(agent.calls.length, 1)
  assert.equal(agent.calls[0].content[0].text, '继续')
  assert.equal(result.details.text, '继续')
  assert.equal(result.details.delivered, true)
})

// ---------------------------------------------------------------- serialization safety

test('任取三个工具的输出都能无损 JSON 往返', async () => {
  const agent = makeAgent()
  const { registry } = makeCtx({
    workspaces: WORKSPACES,
    sessions: LIST_SESSIONS,
    resolveAgent: async () => ({ agent }),
  })

  const workspacesOut = await registry.get('session_workspaces').execute({}, callerExec())
  const listOut = await registry.get('session_list').execute({}, callerExec())
  const sendOut = await registry.get('session_send').execute({ sessionId: 'a2', prompt: '继续干' }, callerExec('caller-1'))

  assertLossless(workspacesOut)
  assertLossless(listOut)
  assertLossless(sendOut)
})

// ---------------------------------------------------------------- signal plumbing

test('ensureSignal 保留合法 signal，缺省/非法时补一个可用的', () => {
  // 已经是合法 signal：原样返回同一个对象，不包一层。
  const own = new AbortController().signal
  assert.equal(ensureSignal(own), own)

  // 没传：必须给出带 throwIfAborted 的未中止 signal（宿主会直接调它）。
  const fallback = ensureSignal()
  assert.equal(typeof fallback.throwIfAborted, 'function')
  assert.equal(fallback.aborted, false)

  // 传了个不像 signal 的东西：照样换成合法 signal，而不是把 {} 交给宿主。
  const replaced = ensureSignal({})
  assert.equal(typeof replaced.throwIfAborted, 'function')
  assert.equal(replaced.aborted, false)
})

test('listWorkspaces / listSessions 不再把 undefined 传给宿主', async () => {
  // 独立 fake：只记录宿主实际收到的 signal 实参，不动别处的 makeCtx。
  const seen = {}
  const ctx = {
    get(name) {
      if (name === 'workspaceController') {
        return {
          follow: async (signal) => {
            seen.follow = signal
            return (async function* snapshot() {
              yield { value: { items: [], archivedSessionIds: [] } }
            })()
          },
        }
      }
      if (name === 'sessionController') {
        return {
          list: async (query, signal) => {
            seen.listQuery = query
            seen.list = signal
            return { items: [] }
          },
        }
      }
      return null
    },
  }

  await listWorkspaces(ctx)
  await listSessions(ctx)

  for (const signal of [seen.follow, seen.list]) {
    assert.equal(typeof signal.throwIfAborted, 'function')
    assert.equal(signal.aborted, false)
    // 宿主真的会调它：传 undefined 时这里会 TypeError（原来的报错）。
    assert.doesNotThrow(() => signal.throwIfAborted())
  }
  assert.deepEqual(seen.listQuery, {})
})
