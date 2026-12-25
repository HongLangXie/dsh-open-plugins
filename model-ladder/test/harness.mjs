/**
 * 接线测试用的假 ctx 与公共夹具（多个 *_wiring/test 文件共用一份，避免抄两遍）。
 *
 * 假 ctx **故意比真宿主严格**（插件规范第五节）：没声明的服务一访问就抛
 * `cannot get property "X" without inject`，而不是安静地返回 undefined。
 * 这样"测试全绿但一上真机就炸"那类问题在这里就会露头。
 *
 * ⚠️ 本插件会读 `<DSH_HOME>/channel-pack/state.json`。为了不让测试结果依赖**跑测试那台机器**
 * 上装没装 `our-free-model`、渠道有没有过期，**本模块在 import 阶段**就把 `DSH_HOME` 指到一个
 * 空的临时目录（= 没有 state.json）；要测候选链的用例用 `withChannelAccounts()` 再造一个。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const CHILD_HEADER = { origin: 'subagent', delegationDepth: 1 }
export const TOP_HEADER = { delegationDepth: 0 }

/** 默认的空 DSH_HOME：没有 channel-pack/state.json → 候选链全不可用 → 回落到兜底 provider。 */
export const EMPTY_HOME = mkdtempSync(path.join(tmpdir(), 'ml-plugin-empty-'))
process.env.DSH_HOME = EMPTY_HOME
export const tempHomes = [EMPTY_HOME]

// 清理临时 home：用 `process.on('exit')` 而不是 node:test 的 `after()`——
// 本模块被多个测试文件共用，钩子注册到哪一次运行的上下文里说不清，退出钩子简单可靠。
process.on('exit', () => {
  for (const dir of tempHomes) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 临时目录删不掉无所谓。
    }
  }
})

export const HOUR = 3600_000
export const DAY = 24 * HOUR
export const NOW = Date.now()

/** 造一个带 channel-pack/state.json 的临时 DSH_HOME，并在 `fn` 期间把 env 指过去。 */
export async function withChannelAccounts(accounts, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ml-plugin-state-'))
  tempHomes.push(dir)
  if (accounts) {
    const file = path.join(dir, 'channel-pack', 'state.json')
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ accounts }), 'utf8')
  }
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return await fn()
  } finally {
    process.env.DSH_HOME = previous
  }
}

export const account = (provider, expiresAt, enabled = true) => ({ id: `${provider}-id`, provider, enabled, expiresAt })
export const CHANNELS = [
  account('codearts', NOW + DAY),
  account('trae', NOW + 13 * DAY),
  account('buddy', NOW + 27 * DAY),
]

export function childAgent(id = 'child-1') {
  return { session: { id, header: { ...CHILD_HEADER } } }
}

export function topAgent(id = 'top-1') {
  return { session: { id, header: { ...TOP_HEADER } } }
}

export const ORIGINAL_CONFIG = Object.freeze({
  provider: 'commandcode',
  model: 'deepseek/deepseek-v4.1-flash',
  reasoningEffort: 'high',
  maxTokens: 2048,
})

export function preStepPayload(agent, text, step = 1) {
  const messages = text === undefined
    ? []
    : [{ role: 'user', content: [{ type: 'text', text }] }]
  return { agent, messages, step, turn: step }
}

export function requestPayload(agent) {
  return { agent, turn: 1, step: 1 }
}

export function createHarness({ systemPromptAvailable = true } = {}) {
  const listeners = new Map()
  const effects = []
  const registeredTools = []
  const registeredSections = []
  const warned = []
  const infos = []

  const tools = {
    register(definition) {
      registeredTools.push(definition)
      return () => {
        const index = registeredTools.indexOf(definition)
        if (index >= 0) registeredTools.splice(index, 1)
      }
    },
  }
  const systemPrompt = {
    section(spec) {
      registeredSections.push(spec)
      return () => {
        const index = registeredSections.indexOf(spec)
        if (index >= 0) registeredSections.splice(index, 1)
      }
    },
  }

  const base = {
    // 插件声明了 inject: ['tools']，所以作用域里能直接摸到它；其余服务一律不许。
    tools,
    logger: {
      info: (line) => infos.push(line),
      warn: (line) => warned.push(line),
      debug: () => {},
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    effect(fn, label) {
      const dispose = fn()
      effects.push({ label, dispose })
      return () => {
        try {
          dispose?.()
        } catch {
          // 卸载失败不重要。
        }
      }
    },
    get(key) {
      if (key === 'tools') return tools
      if (key === 'systemPrompt') return systemPromptAvailable ? systemPrompt : undefined
      return undefined
    },
  }

  // 插件声明了 inject: ['tools']，所以 tools 在作用域内可访问；其余服务一律不许直接摸。
  const allowed = new Set(['on', 'effect', 'get', 'logger', 'tools'])
  const ctx = new Proxy(base, {
    get(target, prop) {
      if (typeof prop === 'symbol') return target[prop]
      if (allowed.has(prop)) return target[prop]
      throw new Error(`cannot get property "${String(prop)}" without inject`)
    },
  })

  /** 按 Cordis 的顺序把监听器串成一条 waterfall（先注册的先跑，各自拿 `next`）。 */
  async function emit(event, payload, fallback = () => Promise.resolve(undefined)) {
    const list = [...(listeners.get(event) ?? [])]
    let chain = fallback
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const handler = list[index]
      const next = chain
      chain = () => handler(payload, next)
    }
    return chain()
  }

  /**
   * 给"多个位置参数"的事件用：宿主里 `session/event` 是 `(session, event)`，
   * 不是 `(payload, next)` —— 用 `emit` 调它会拿不到 event。
   */
  function emitArgs(event, ...args) {
    for (const handler of [...(listeners.get(event) ?? [])]) handler(...args)
  }

  return { ctx, emit, emitArgs, listeners, effects, registeredTools, registeredSections, warned, infos }
}

export async function withTask(harness, agent, text) {
  const decision = { kind: 'enter', messages: [] }
  const result = await harness.emit('agent/pre-step', preStepPayload(agent, text), () => Promise.resolve(decision))
  assert.equal(result, decision, 'pre-step 必须原样把决定交下去（我们不是决策方）')
}

export function request(harness, agent) {
  return harness.emit('agent/request', requestPayload(agent), () => Promise.resolve(ORIGINAL_CONFIG))
}

// ───────────────────────── 断言工具 ─────────────────────────

/** 宿主只接受单个 type 字符串；`type: [...]` 会让工具面整个注册失败（插件规范第六节）。 */
export function assertSingleTypes(schema, path = '$') {
  if (!schema || typeof schema !== 'object') return
  if ('type' in schema) {
    assert.equal(typeof schema.type, 'string', `${path}.type 必须是单个字符串（不许联合类型）`)
  }
  for (const [key, value] of Object.entries(schema.properties ?? {})) {
    assertSingleTypes(value, `${path}.properties.${key}`)
  }
  if (schema.items) assertSingleTypes(schema.items, `${path}.items`)
}

/** 递归检查"无损 JSON"：undefined / NaN / 函数都会让工具调用直接失败。 */
export function assertLossless(value, path = '$') {
  assert.notEqual(value, undefined, `${path} 是 undefined：JSON.stringify 会把这个键整个丢掉`)
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} 不是有限数`)
    return
  }
  if (typeof value === 'function') assert.fail(`${path} 是函数`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertLossless(item, `${path}[${index}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) assertLossless(item, `${path}.${key}`)
    return
  }
  assert.deepEqual(JSON.parse(JSON.stringify({ value })), { value }, `${path} 不能无损往返`)
}
