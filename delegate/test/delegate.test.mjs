/**
 * delegate 的行为测试。
 *
 * 重点不是"有没有装"，而是三条口径：
 *   ① 小工程**一点都不碰**（不能把"读一个文件"也搞残）；
 *   ② 大工程才禁改文件、才卡连读；
 *   ③ 一旦派了人，读预算立即放开。
 */
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply, createGuard, createPolicy, createScaleProbe, cwdOf, isTopLevel, normalizeMode, normalizeSettings, noticeTextFor, sessionIdOf, NOTICE_SECTION } from '../index.js'

function silentLogger() {
  const lines = []
  return { lines, warn: (l) => lines.push(l), info: (l) => lines.push(l) }
}

/** 假文件系统：根目录 3 个文件 + 一个 node_modules（必须被跳过）。 */
function fakeIo(tree) {
  const calls = []
  return {
    calls,
    readdirSync(dir) {
      calls.push(dir)
      const entries = tree[dir] ?? []
      return entries.map((entry) =>
        typeof entry === 'string'
          ? { name: entry, isFile: () => true, isDirectory: () => false }
          : { name: entry.name, isFile: () => entry.dir !== true, isDirectory: () => entry.dir === true },
      )
    },
  }
}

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

// ───────────────────────── 配置 ─────────────────────────

test('默认配置：adaptive、加速档阈值 200/8、拒绝上限 3', () => {
  const s = normalizeSettings()
  assert.equal(s.enabled, true)
  assert.equal(s.mode, 'adaptive')
  assert.equal(s.presets.speed.bigFileCount, 200)
  assert.equal(s.presets.speed.readBudget, 8)
  assert.equal(s.presets.speed.minSubagents, 2, '加速档下限 2（一般 2–3 片）')
  assert.equal(s.presets.rush.bigFileCount, 100, '加急档阈值更早')
  assert.equal(s.presets.rush.minSubagents, 3, '加急档下限 3（一般 3–6 片）')
  assert.equal(s.maxDenials, 3)
  assert.equal(s.maxWriteDenials, 8, '写锁有独立上限（缺陷 1）')
  assert.equal(s.lazyTurnGapMs, 600000, '懒建空闲 10 分钟即开新轮（缺陷 3）')
  assert.equal(s.skipSubagents, true)
  assert.equal(s.notice, true)
  assert.equal(s.probeMaxEntries, 20000)
  assert.match(s.denyToolsHint, /edit/)
})

test('normalizeMode：只认 adaptive / always，其余回落 adaptive', () => {
  assert.equal(normalizeMode('always'), 'always')
  assert.equal(normalizeMode('adaptive'), 'adaptive')
  assert.equal(normalizeMode('off'), 'adaptive')
  assert.equal(normalizeMode(undefined), 'adaptive')
})

// ───────────────────────── 作用域 ─────────────────────────

test('isTopLevel：depth 0 是顶层；subagent/深度>0 不是；拿不到头部不动', () => {
  assert.equal(isTopLevel({ session: { header: { delegationDepth: 0 } } }), true)
  assert.equal(isTopLevel({ session: { header: { delegationDepth: 1 } } }), false)
  assert.equal(isTopLevel({ session: { header: { origin: 'subagent' } } }), false)
  assert.equal(isTopLevel(undefined), false)
  // 反例：fork 出来的顶层会话带 parentSession，但 origin 不是 subagent → 仍是顶层
  assert.equal(isTopLevel({ session: { header: { delegationDepth: 0, parentSession: 'x' } } }), true)
})

test('sessionIdOf / cwdOf 兼容两种字段位置', () => {
  assert.equal(sessionIdOf({ session: { id: 'a' } }), 'a')
  assert.equal(sessionIdOf({ session: { header: { id: 'b' } } }), 'b')
  assert.equal(sessionIdOf({}), undefined)
  assert.equal(cwdOf({ header: { cwd: 'D:\\x' } }), 'D:\\x')
  assert.equal(cwdOf({ cwd: 'D:\\y' }), 'D:\\y')
  assert.equal(cwdOf({}), undefined)
})

// ───────────────────────── 规模探针 ─────────────────────────

test('探针：数文件、跳过 node_modules、同 cwd 走缓存', () => {
  const io = fakeIo({
    'C:\\repo': ['a.js', 'b.js', { name: 'node_modules', dir: true }],
  })
  const probe = createScaleProbe({ io, ttlMs: 60000, now: () => 1000 })
  const first = probe('C:\\repo')
  assert.equal(first.files, 2)
  assert.equal(first.known, true)
  assert.equal(io.calls.length, 1, 'node_modules 不该被递归')
  probe('C:\\repo')
  assert.equal(io.calls.length, 1, '缓存内不重读')
  assert.equal(probe(undefined).known, false)
})

test('探针：超过 maxEntries 记 truncated，且不抛', () => {
  const io = {
    readdirSync: () => Array.from({ length: 10 }, (_, i) => ({ name: `f${i}`, isFile: () => true, isDirectory: () => false })),
  }
  const probe = createScaleProbe({ io, maxEntries: 3 })
  const out = probe('C:\\big')
  assert.equal(out.truncated, true)
})

test('探针：读不动的目录直接跳过，不抛', () => {
  const probe = createScaleProbe({ io: { readdirSync: () => { throw new Error('EACCES') } } })
  const out = probe('C:\\locked')
  assert.equal(out.files, 0)
  assert.equal(out.known, true)
})

// ───────────────────────── 决策 ─────────────────────────

function policyWith({ files = 10, settings = normalizeSettings(), now, level = 'speed' } = {}) {
  const probe = () => ({ files, truncated: false, known: true })
  const policy = createPolicy({ settings, probe, logger: silentLogger(), now, modes: { level: () => level } })
  return { policy, settings }
}

test('小工程：改文件、连读，一律放行（不能把小事也搞残）', () => {
  const { policy, settings } = policyWith({ files: 5 })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })
  assert.equal(policy.decide('s', { name: 'edit' }), undefined)
  for (let i = 0; i < 18; i += 1) assert.equal(policy.decide('s', { name: 'read' }), undefined)
  assert.equal(policy.noticeText('s'), noticeTextFor(settings, 'speed'), '小活也是同一段静态文案')
})

test('大工程：edit/write 被拒，理由里带具体文件数', () => {
  const { policy } = policyWith({ files: 800 })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })
  const reason = policy.decide('s', { name: 'edit' })
  assert.equal(typeof reason, 'string')
  assert.match(reason, /800/)
  assert.match(reason, /subagent/)
  assert.equal(policy.decide('s', { name: 'grep' }), undefined, '读类不该被改文件那条拦')
})

test('大工程：连读超过预算被硬拒一次，且理由带数字', () => {
  const settings = normalizeSettings({ readBudget: 2, maxDenials: 5 })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })

  assert.equal(policy.decide('s', { name: 'read' }), undefined)
  assert.equal(policy.decide('s', { name: 'read' }), undefined)
  const denied = policy.decide('s', { name: 'read' })
  assert.equal(typeof denied, 'string')
  assert.match(denied, /800/)
  assert.match(denied, /subagent/)
})

test('大工程：派 1 个还不够（会拒一次），派够 3 个之后读才彻底放开', () => {
  const settings = normalizeSettings({ readBudget: 99, maxDenials: 5, minSubagents: 3, minBatchDenials: 1 })
  const { policy } = policyWith({ files: 800, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })

  assert.equal(policy.decide('s', { name: 'subagent' }), undefined, '派活本身永远放行')
  const denied = policy.decide('s', { name: 'read' })
  assert.equal(typeof denied, 'string', '只派 1 个时，读要被拒一次（缺并发度）')
  assert.match(denied, /1/)
  assert.match(denied, /3/)

  policy.decide('s', { name: 'subagent' })
  policy.decide('s', { name: 'subagent' })
  for (let i = 0; i < 20; i += 1) assert.equal(policy.decide('s', { name: 'read' }), undefined, '派够 3 个之后随便读')
  assert.equal(typeof policy.decide('s', { name: 'edit' }), 'string', '改文件仍禁，防止它边派人边自己动手')
})

test('拒绝次数有上限：到顶后放行，绝不把会话锁死', () => {
  // 读预算改成"只拒一次"（0.2.1 缺陷 2 的修法）之后，要凑满 maxDenials 得靠两条不同的理由：
  // ① 长活拒一次、③ 并行度不足再拒一次；两次用光之后必须放行。
  const settings = normalizeSettings({ longRunMs: 0, longCalls: 1, maxDenials: 2, minSubagents: 3, minBatchDenials: 1 })
  const { policy } = policyWith({ files: 5, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })

  assert.equal(policy.decide('s', { name: 'pwsh' }), undefined)
  assert.equal(typeof policy.decide('s', { name: 'read' }), 'string', '① 长活拒一次')
  assert.equal(policy.decide('s', { name: 'subagent' }), undefined)
  assert.equal(typeof policy.decide('s', { name: 'read' }), 'string', '③ 并行度不足再拒一次')
  for (let i = 0; i < 10; i += 1) assert.equal(policy.decide('s', { name: 'read' }), undefined, '到顶必须放行')
})

test('新的一轮清零计数并重算规模', () => {
  const settings = normalizeSettings({ readBudget: 1 })
  let files = 900
  const policy = createPolicy({ settings, probe: () => ({ files, truncated: false, known: true }), logger: silentLogger(), modes: { level: () => 'speed' } })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })
  policy.decide('s', { name: 'read' })
  assert.equal(typeof policy.decide('s', { name: 'read' }), 'string')

  files = 5
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 2 })
  assert.equal(policy.noticeText('s'), noticeTextFor(settings, 'speed'), '工程变小了，解释段仍是同一段静态文案')
  assert.equal(policy.decide('s', { name: 'edit' }), undefined, '工程变小了就不该再拦')
})

test('mode=always：每轮禁改文件，但不限制读', () => {
  const settings = normalizeSettings({ mode: 'always' })
  const { policy } = policyWith({ files: 3, settings })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })
  assert.equal(typeof policy.decide('s', { name: 'write' }), 'string')
  for (let i = 0; i < 20; i += 1) assert.equal(policy.decide('s', { name: 'read' }), undefined)
})

test('解释段：任意会话都是同一段静态文案（不许再塞动态数字）', () => {
  const settings = normalizeSettings()
  // 探针按 cwd 分辨大小活：small 5 个文件，其余 800 个。
  const policy = createPolicy({ settings, probe: (cwd) => ({ files: /small/.test(String(cwd)) ? 5 : 800, truncated: false, known: true }), logger: silentLogger(), modes: { level: () => 'speed' } })

  // 不存在的会话 / 小活 / 大活：拿到的必须是**同一个**字符串。
  const unknown = policy.noticeText('never-seen')
  policy.beginTurn({ sessionId: 'small', cwd: 'C:\\small', turn: 1 })
  assert.equal(policy.noticeText('small'), unknown, '小活也要有同一段（段是否出现必须稳定）')
  policy.beginTurn({ sessionId: 'big', cwd: 'C:\\big', turn: 1 })
  policy.decide('big', { name: 'read' })
  assert.equal(policy.noticeText('big'), unknown, '大活也是同一段')
  assert.equal(unknown, noticeTextFor(settings, 'speed'), '就是这一档的静态文案')

  // 连续两次逐字节相同（前缀缓存的前提）；不许再有占位符，且仍要说清"派几个"。
  assert.equal(policy.noticeText('big'), unknown)
  assert.doesNotMatch(unknown, /\{\w+\}/)
  assert.match(unknown, /≥2/)
  assert.match(unknown, /subagent/)
})

test('解释段长度固定：轮次推进、判为长活、派活之后长度都不变', () => {
  let clock = 0
  const settings = normalizeSettings({ longRunMs: 0, longCalls: 1 })
  const { policy } = policyWith({ files: 800, settings, now: () => clock })
  const before = policy.noticeText('s')
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })
  clock = 61000
  policy.decide('s', { name: 'pwsh' }) // 第 1 次调用 → 判为长活
  const afterLong = policy.noticeText('s')
  policy.decide('s', { name: 'subagent' }) // 派了 1 个
  const afterDispatch = policy.noticeText('s')
  assert.equal(afterLong.length, before.length, '不许因为"判为长活"就变长/变短')
  assert.equal(afterDispatch.length, before.length, '不许因为"已派几个"就变长/变短')
  assert.equal(afterLong, before)
  assert.equal(afterDispatch, before)
})

// ───────────────────────── 安装 ─────────────────────────

test('install：顶层 agent 装 guard + 恒定解释段，且返回可 await 的 Fiber', async () => {
  const settings = normalizeSettings()
  // 探针按 cwd 返回不同规模：big 目录 800 个文件、small 目录 5 个。
  const policy = createPolicy({
    settings,
    probe: (cwd) => ({ files: /small/.test(String(cwd)) ? 5 : 800, truncated: false, known: true }),
    logger: silentLogger(),
    modes: { level: () => 'speed' },
  })
  const guard = createGuard({ settings, policy, logger: silentLogger() })
  const { agent, calls } = makeAgent()

  const fiber = guard.install(agent)
  await fiber
  assert.deepEqual(calls.inject[0], ['tools', 'systemPrompt'], '必须走 agent 作用域')
  assert.equal(calls.guard.length, 1)
  assert.equal(calls.section.length, 1)
  assert.equal(calls.section[0].name, NOTICE_SECTION)
  assert.equal(calls.section[0].interpolate, false)

  // 解释段正文**恒定**：大小活、不同轮次都必须逐字节相同（system prompt 前缀缓存）。
  policy.beginTurn({ sessionId: 'session-1', cwd: 'C:\\big', turn: 1 })
  const big = calls.section[0].text({ agent })
  policy.beginTurn({ sessionId: 'session-1', cwd: 'C:\\small', turn: 2 })
  const small = calls.section[0].text({ agent })
  assert.equal(big, noticeTextFor(settings, 'speed'))
  assert.equal(small, big, '换成小活也不许变（段是否出现必须稳定）')
  assert.equal(calls.section[0].text(), big, '不读 context 也要给出同一段')
})

test('install：子智能体只装段、不装闸门（段必须与父级一致）', async () => {
  const { policy } = policyWith()
  const guard = createGuard({ settings: normalizeSettings(), policy, logger: silentLogger() })
  const { agent, calls } = makeAgent({ header: { delegationDepth: 1 } })
  await guard.install(agent)
  // 作用域注入发生了 1 次：段要装（父子 system prompt 必须逐字节相同）。
  assert.equal(calls.inject.length, 1)
  assert.deepEqual(calls.inject[0], ['tools', 'systemPrompt'])
  // 闸门 0 个：子智能体必须能自由读写，绝不能被 delegate 拦。
  assert.equal(calls.guard.length, 0)
  // 段 1 个：与顶层同名同位、同样不插值。
  assert.equal(calls.section.length, 1)
  assert.equal(calls.section[0].name, NOTICE_SECTION)
})

test('install：顶层与子智能体注册的段文本逐字节相同', async () => {
  const settings = normalizeSettings()
  const { policy } = policyWith()
  const guard = createGuard({ settings, policy, logger: silentLogger() })

  const top = makeAgent()
  const child = makeAgent({ header: { delegationDepth: 1 }, id: 'session-child' })
  await guard.install(top.agent)
  await guard.install(child.agent)

  // 先把"闸门只给顶层"钉死，再比段：否则这条测试会因为子级压根没装而假通过。
  assert.equal(top.calls.guard.length, 1)
  assert.equal(child.calls.guard.length, 0)
  assert.equal(top.calls.section.length, 1)
  assert.equal(child.calls.section.length, 1)

  const topText = top.calls.section[0].text({ agent: top.agent })
  const childText = child.calls.section[0].text({ agent: child.agent })
  // 缓存前缀的守点：父子这一段必须**同一个字符串**（字节相同 → 长度必然相同）。
  assert.equal(topText, childText)
  assert.equal(topText.length, childText.length)
  assert.equal(topText, noticeTextFor(settings, 'speed'))

  // 段名/段位/插值开关不一致，宿主拼出来的前缀仍然不同——一并钉住。
  assert.equal(child.calls.section[0].name, top.calls.section[0].name)
  assert.equal(child.calls.section[0].order, top.calls.section[0].order)
  assert.equal(child.calls.section[0].interpolate, top.calls.section[0].interpolate)
})

test('install：同一 agent 幂等；uninstall 释放', async () => {
  const { policy } = policyWith()
  const guard = createGuard({ settings: normalizeSettings(), policy, logger: silentLogger() })
  const { agent, calls } = makeAgent()

  const first = guard.install(agent)
  const again = guard.install(agent)
  assert.equal(first, again)
  assert.equal(calls.inject.length, 1)
  guard.uninstall(agent)
  assert.equal(calls.disposed, 1)
  assert.equal(guard.installedCount(), 0)
})

test('install：拿不到作用域时只 warn 一次、不抛', () => {
  const logger = silentLogger()
  const { policy } = policyWith()
  const guard = createGuard({ settings: normalizeSettings(), policy, logger })
  const agent = { session: { id: 'x', header: {} } }

  assert.equal(guard.install(agent), undefined)
  assert.equal(guard.install(agent), undefined)
  assert.equal(logger.lines.filter((l) => l.includes('拿不到 agent 作用域')).length, 1)
})

// ───────────────────────── 接线 ─────────────────────────

test('apply：订阅 agent/created、agent/disposed、session/event；可关闭', () => {
  const handlers = new Map()
  const ctx = new Proxy(
    {
      logger: silentLogger(),
      effect: (fn) => fn(),
      on: (event, handler) => {
        handlers.set(event, handler)
        return () => {}
      },
      // 硬依赖 connection：给一个能注册路由的桩，避免 apply 里走重试分支（测试不该留悬挂定时器）。
      get: (key) => (key === 'connection' ? { fetch: { register: () => () => {} } } : undefined),
    },
    { get: (target, key) => { if (key in target) return target[key]; throw new Error(`未声明服务：${String(key)}`) } },
  )

  apply(ctx, { modesFile: path.join(os.tmpdir(), `delegate-apply-${Date.now()}.json`) })
  assert.deepEqual([...handlers.keys()].sort(), ['agent/created', 'agent/disposed', 'session/event'])

  const off = new Map();
  const closed = new Proxy(
    {
      logger: silentLogger(),
      effect: (fn) => fn(),
      on: (event, handler) => {
        off.set(event, handler)
        return () => {}
      },
    },
    { get: (target, key) => { if (key in target) return target[key]; throw new Error(`未声明服务：${String(key)}`) } },
  )
  assert.doesNotThrow(() => apply(closed, { enabled: false }))
  assert.equal(off.size, 0, 'enabled:false 时不该订阅任何事件')
})

