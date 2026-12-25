/**
 * 委派死锁的逃生舱测试（2026-10-30 真机事故的回归）。
 *
 * 事故形态：重启后主智能体手里**没有任何宿主工具**（read/write/subagent 全是
 * `unknown tool`），既不能自己改文件也不能派子智能体，会话彻底空转。
 * 本插件能守的不是"宿主为什么丢了工具面"（那是宿主/预设组装的事），
 * 而是两件必须永远成立的事：
 *   ① 凡是被 delegate 收紧的这一轮，`subagent` / `subagent_fork` / `workflow`
 *      与只读的 `subagent_status_*` **永远放行**；
 *   ② delegate **绝不调用 `tools.restrict()`**——它是唯一能把工具从模型视图里
 *      隐藏的入口，一旦用错就是把逃生舱一起藏掉。
 *
 * 测试文件之间不共享 helper（仓库约定），这里各自复制一份。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  ALWAYS_ALLOW_TOOLS,
  DELEGATE_TOOLS,
  ESCAPE_TOOLS,
  OBSERVE_TOOLS,
  apply,
  createGuard,
  createPolicy,
  normalizeSettings,
} from '../index.js'

const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

function silentLogger() {
  const lines = []
  return { lines, warn: (l) => lines.push(l), info: (l) => lines.push(l) }
}

function policyWith({ files = 10, settings = normalizeSettings(), now, level = 'speed' } = {}) {
  const probe = () => ({ files, truncated: false, known: true })
  const policy = createPolicy({ settings, probe, logger: silentLogger(), now, modes: { level: () => level } })
  return { policy, settings }
}

/** 与 delegate.test.mjs 同款假 agent：记录注入、guard、段，不碰真实宿主。 */
function makeAgent({ header = { delegationDepth: 0 }, id = 'session-1' } = {}) {
  const calls = { inject: [], guard: [], section: [], disposed: 0 }
  const scoped = {
    tools: { guard: (fn) => { calls.guard.push(fn) } },
    systemPrompt: { section: (s) => { calls.section.push(s) } },
  }
  const agent = {
    id,
    session: { id, header },
    ctx: {
      inject(deps, cb) {
        calls.inject.push(deps)
        cb(scoped)
        return { then: (ok) => Promise.resolve().then(ok), dispose: () => { calls.disposed += 1 } }
      },
    },
  }
  return { agent, calls }
}

// ───────────────────────── 清单：逃生舱必须显式存在 ─────────────────────────

test('逃生舱清单：subagent / subagent_fork 在“永远放行”清单里，状态工具只读不计派活', () => {
  assert.deepEqual([...ESCAPE_TOOLS], ['subagent', 'subagent_fork'])
  assert.deepEqual([...OBSERVE_TOOLS], ['subagent_status_list', 'subagent_status_ledger'])
  assert.deepEqual([...DELEGATE_TOOLS], ['subagent', 'subagent_fork', 'workflow'])
  for (const name of [...DELEGATE_TOOLS, ...OBSERVE_TOOLS]) {
    assert.ok(ALWAYS_ALLOW_TOOLS.includes(name), `${name} 必须在永远放行清单里`)
  }
})

// ───────────────────────── 策略：收紧时逃生舱仍全部可用 ─────────────────────────

test('always + 大工程：拒绝额度用光前后，subagent / subagent_fork 30 次调用全放行', () => {
  const settings = normalizeSettings({
    mode: 'always',
    bigFileCount: 1,
    readBudget: 1,
    maxDenials: 1,
    maxWriteDenials: 1,
    minSubagents: 3,
    longRunMs: 0,
    longCalls: 0,
  })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })

  // 先把读/写的拒绝额度用光（模拟"最紧"的状态）。
  for (let i = 0; i < 5; i += 1) policy.decide('s', { name: 'read' })
  for (let i = 0; i < 5; i += 1) policy.decide('s', { name: 'write' })
  assert.equal(policy.stateOf('s').denials, 1, '读额度已用光')
  assert.equal(policy.stateOf('s').writeDenials, 1, '写额度已用光')

  for (let i = 0; i < 30; i += 1) {
    assert.equal(policy.decide('s', { name: 'subagent' }), undefined, 'subagent 永远不能被拒')
    assert.equal(policy.decide('s', { name: 'subagent_fork' }), undefined, 'subagent_fork 永远不能被拒')
  }
  // 也覆盖 worklow 与状态工具。
  assert.equal(policy.decide('s', { name: 'workflow' }), undefined)
  assert.equal(policy.decide('s', { name: 'subagent_status_list' }), undefined)
  assert.equal(policy.decide('s', { name: 'subagent_status_ledger' }), undefined)
})

test('状态工具只读：放行但不计入 dispatched（不能拿“看一眼”凑并行度）', () => {
  const settings = normalizeSettings({ mode: 'always', minSubagents: 3 })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })

  const before = policy.stateOf('s').dispatched
  assert.equal(policy.decide('s', { name: 'subagent_status_list' }), undefined)
  assert.equal(policy.decide('s', { name: 'subagent_status_ledger' }), undefined)
  assert.equal(policy.stateOf('s').dispatched, before, '看状态不算派活')
})

// ───────────────────────── 作用域：子智能体不受限制 ─────────────────────────

test('子智能体作用域：origin=subagent 与 delegationDepth>0 都不装闸门（只装解释段）', async () => {
  const { policy } = policyWith()
  const guard = createGuard({ settings: normalizeSettings(), policy, logger: silentLogger() })

  const byOrigin = makeAgent({ header: { origin: 'subagent' }, id: 'child-origin' })
  const byDepth = makeAgent({ header: { delegationDepth: 1 }, id: 'child-depth' })
  await guard.install(byOrigin.agent)
  await guard.install(byDepth.agent)

  assert.equal(byOrigin.calls.guard.length, 0, '子智能体绝不能被 delegate 拦')
  assert.equal(byDepth.calls.guard.length, 0, '深 >0 的子智能体绝不能被 delegate 拦')
  // 解释段仍要装（父子 system prompt 逐字节相同，缓存前缀才命中）。
  assert.equal(byOrigin.calls.section.length, 1)
  assert.equal(byDepth.calls.section.length, 1)
})

// ───────────────────────── 计数差：事故那 15 个工具 ─────────────────────────

test('工具计数差：事故里的 15 个宿主工具，always 模式下只有 write/edit 被拒，移除数 = 0', () => {
  // 2026-10-30 事故里模型实际调过、并报 `unknown tool` 的那批工具。
  const incidentTools = [
    'read', 'write', 'edit', 'pwsh', 'grep', 'glob', 'todo_write', 'skill',
    'present', 'plugin_manager', 'cordis_inspect_list', 'cordis_inspect_query',
    'subagent', 'subagent_fork', 'workflow',
  ]
  const settings = normalizeSettings({
    mode: 'always',
    maxWriteDenials: 99,
    longRunMs: 0,
    longCalls: 0,
  })
  const { policy } = policyWith({ files: 1, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\tiny', turn: 1 })

  const denied = []
  for (const name of incidentTools) {
    if (typeof policy.decide('s', { name }) === 'string') denied.push(name)
  }

  // 本插件的口径：工具**一个都不移除**（denied 是“调用时拒绝”，工具仍在清单里）。
  assert.deepEqual(denied, ['write', 'edit'], '只有写类在调用点被拒；读/执行/派活都不拒')
  assert.equal(incidentTools.length - denied.length, 15 - 2, '可用数 = 15 - 2，移除数 = 0')
  for (const escape of ESCAPE_TOOLS) {
    assert.ok(!denied.includes(escape), `${escape} 绝不能被拒`)
  }
})

// ───────────────────────── 源码审计：禁止重新引入 restrict ─────────────────────────

test('源码审计：delegate 不调用 tools.restrict（工具移除的唯一入口）', () => {
  const files = ['index.js', 'src/settings.js', 'src/policy.js', 'src/guard.js', 'src/scope.js', 'src/scale.js']
  for (const file of files) {
    const raw = readFileSync(join(PLUGIN_DIR, file), 'utf8')
    // 去掉注释（restrict 在注释里是允许的解释；在代码里出现才是回归）。
    const code = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    assert.doesNotMatch(code, /\.restrict\s*\(/, `${file} 里出现了 tools.restrict()：这会把工具从模型视图隐藏，可能一起藏掉 subagent`)
  }
})

// ───────────────────────── 接线：apply 不改变上述口径 ─────────────────────────

test('apply：启动日志点名逃生舱；enabled:false 时完全不订阅', () => {
  function fakeCtx(lines, handlers) {
    return new Proxy(
      {
        logger: { warn: (l) => lines.push(l), info: (l) => lines.push(l) },
        effect: (fn) => fn(),
        on: (event, handler) => { handlers.set(event, handler); return () => {} },
      },
      { get: (target, key) => { if (key in target) return target[key]; throw new Error(`未声明服务：${String(key)}`) } },
    )
  }

  const lines = []
  const handlers = new Map()
  apply(fakeCtx(lines, handlers), {})
  assert.ok(lines.some((line) => line.includes('逃生舱永远放行 subagent / subagent_fork')), '启动日志必须点名逃生舱')
  assert.deepEqual([...handlers.keys()].sort(), ['agent/created', 'agent/disposed', 'session/event'])

  const offHandlers = new Map()
  apply(fakeCtx([], offHandlers), { enabled: false })
  assert.equal(offHandlers.size, 0, 'enabled:false 时不该订阅任何事件')
})
