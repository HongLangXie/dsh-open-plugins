/**
 * 三档（关闭 / 加速 / 加急）的测试。
 *
 * 守五件事（都是"错了会很难查"的那种）：
 *   ① **默认关闭**：文件不存在 / 文件损坏 / 非法 id，一律按关处理，绝不因为读不懂就变全开；
 *   ② **按会话隔离**：开 A 不影响 B，切回关闭就把键删掉（文件里只留非关闭的）；
 *   ③ **关闭就真的什么都不做**：大工程也不拒写、不发解释段；
 *   ④ **加速与加急的口径不同**：加急更早触发、下限更高，文案也各一份（且各自逐字节稳定）；
 *   ⑤ **三档能跨实例读回**：写入是原子的，重启后档次还在；旧的 `{on:true}` 按加速读。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  apply,
  createFileLog,
  createGuard,
  createPolicy,
  createSessionModes,
  isValidSessionId,
  LEVEL_PRESETS,
  modeKeyOf,
  normalizeSettings,
  noticeTextFor,
  registerModeRoutes,
} from '../index.js'

function silentLogger() {
  const lines = []
  return { lines, warn: (l) => lines.push(l), info: (l) => lines.push(l) }
}

/** 临时目录里的档次文件（每个测试一个，互不干扰）。 */
function tempModesFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegate-mode-'))
  return { dir, file: path.join(dir, 'delegate', 'sessions.json') }
}

/** 直接写文件（模拟"外部改动"：手改、别的进程、编辑器）。 */
function writeModes(file, sessions) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions }), 'utf8')
}

/** 假探针：按 cwd 分辨"大活/小活"。 */
const probeByCwd = (cwd) => ({ files: /small/.test(String(cwd)) ? 5 : 800, truncated: false, known: true })

/** 可切换档次的 modes 桩：用于"同一会话里换档"的测试。 */
function stubModes(initial = 'off') {
  let current = initial
  return {
    level: () => current,
    set(next) { current = next },
  }
}

// ───────────────────────── 存储 ─────────────────────────

test('默认关闭：文件不存在时任何会话都是关闭，且不抛', () => {
  const { file } = tempModesFile()
  const modes = createSessionModes({ file, logger: silentLogger() })
  assert.equal(modes.level('session-1'), 'off')
  assert.equal(modes.isOn('session-1'), false)
  assert.deepEqual(modes.list(), [])
  assert.equal(modes.size(), 0)
})

test('切档后写盘、跨实例读回：只记非关闭的会话', () => {
  const { file } = tempModesFile()
  const first = createSessionModes({ file, logger: silentLogger() })
  assert.equal(first.setLevel('session-1', 'speed'), 'speed')
  assert.equal(first.level('session-1'), 'speed')
  assert.equal(first.level('session-2'), 'off')

  // 第二个实例（= 重启宿主）从文件读回。
  const second = createSessionModes({ file, logger: silentLogger() })
  assert.equal(second.level('session-1'), 'speed')
  assert.equal(second.level('session-2'), 'off')

  // 切回关闭：键消失。
  second.setLevel('session-1', 'off')
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(raw.sessions), [])
  assert.equal(createSessionModes({ file }).level('session-1'), 'off')
})

test('A 会话与 B 会话互相独立（按 sessionId 隔离）', () => {
  const { file } = tempModesFile()
  const modes = createSessionModes({ file, logger: silentLogger() })
  modes.setLevel('session-a', 'rush')
  assert.equal(modes.level('session-a'), 'rush')
  assert.equal(modes.level('session-b'), 'off')
  modes.setLevel('session-b', 'speed')
  modes.setLevel('session-a', 'off')
  assert.equal(modes.level('session-a'), 'off', '关 A 不该影响 B')
  assert.equal(modes.level('session-b'), 'speed')
})

test('旧格式兼容：`{ on: true }` 按加速读', () => {
  const { file } = tempModesFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: { 'session-old': { on: true, at: 1 } } }), 'utf8')
  assert.equal(createSessionModes({ file }).level('session-old'), 'speed')
})

test('坏文件 / 非法 id：一律按关闭，且只 warn 一次', () => {
  const { file } = tempModesFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{ 这不是 JSON', 'utf8')
  const logger = silentLogger()
  const modes = createSessionModes({ file, logger })
  assert.equal(modes.level('session-1'), 'off')
  assert.equal(modes.level('session-2'), 'off')
  assert.equal(logger.lines.filter((l) => l.includes('损坏')).length, 1)

  assert.equal(isValidSessionId('../etc/passwd'), false)
  assert.equal(isValidSessionId(''), false)
  assert.equal(modes.level('../etc/passwd'), 'off')
  assert.throws(() => modes.setLevel('../etc/passwd', 'speed'), /不支持的会话 id/)
})

test('有界：超过上限时淘汰最旧的记录（不会无限长）', () => {
  const { file } = tempModesFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const sessions = {}
  for (let index = 0; index < 501; index += 1) sessions[`session-${index}`] = { level: 'speed', at: index }
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions }), 'utf8')

  const modes = createSessionModes({ file, logger: silentLogger() })
  modes.setLevel('session-new', 'rush')
  assert.equal(modes.size(), 500)
  assert.equal(modes.level('session-0'), 'off', '最旧的那条被淘汰')
  assert.equal(modes.level('session-new'), 'rush')
})

// ───────────────────────── 判定 ─────────────────────────

test('关闭：大工程也不拒写、不拒读（等于插件不存在）', () => {
  const { file } = tempModesFile()
  const modes = createSessionModes({ file, logger: silentLogger() })
  const settings = normalizeSettings({ readBudget: 1, longRunMs: 0, longCalls: 0 })
  const policy = createPolicy({ settings, probe: probeByCwd, modes, logger: silentLogger() })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })
  for (let index = 0; index < 20; index += 1) {
    assert.equal(policy.decide('s', { name: 'read' }), undefined, '关闭档连读多少都不该被拒')
  }
  assert.equal(policy.decide('s', { name: 'edit' }), undefined, '关闭档不该禁改文件')
  assert.equal(policy.noticeText('s'), '', '关闭档不发解释段')
})

test('加速：大工程禁改文件；只派 1 个时再拒一次（下限 2）', () => {
  const settings = normalizeSettings()
  const modes = stubModes('speed')
  const policy = createPolicy({ settings, probe: probeByCwd, modes, logger: silentLogger() })
  policy.beginTurn({ sessionId: 's', cwd: 'C:\\big', turn: 1 })
  assert.equal(typeof policy.decide('s', { name: 'edit' }), 'string', '加速档大工程禁改文件')
  assert.equal(policy.noticeText('s'), noticeTextFor(settings, 'speed'))

  // 派 1 个 → 还差 1 个（该档下限 2），读类再拒一次。
  assert.equal(policy.decide('s', { name: 'subagent' }), undefined)
  const batch = policy.decide('s', { name: 'read' })
  assert.equal(typeof batch, 'string')
  assert.match(batch, /已经派了 \*\*1\*\* 个/)
  assert.match(batch, /≥2/)
})

test('加急：阈值更早触发（120 文件在加速档算小、在加急档算大）', () => {
  const settings = normalizeSettings()
  const probe = () => ({ files: 120, truncated: false, known: true })

  const speed = stubModes('speed')
  const speedPolicy = createPolicy({ settings, probe, modes: speed, logger: silentLogger() })
  speedPolicy.beginTurn({ sessionId: 's', cwd: 'C:\\x', turn: 1 })
  assert.equal(speedPolicy.decide('s', { name: 'edit' }), undefined, '120 文件在加速档（阈值 200）算小活')

  const rush = stubModes('rush')
  const rushPolicy = createPolicy({ settings, probe, modes: rush, logger: silentLogger() })
  rushPolicy.beginTurn({ sessionId: 's', cwd: 'C:\\x', turn: 1 })
  assert.equal(typeof rushPolicy.decide('s', { name: 'edit' }), 'string', '120 文件在加急档（阈值 100）算大活')
})

test('加急：12 次调用就算长活（加速档要 24 次）', () => {
  const settings = normalizeSettings()
  const probe = () => ({ files: 3, truncated: false, known: true })

  const speed = createPolicy({ settings, probe, modes: stubModes('speed'), logger: silentLogger() })
  speed.beginTurn({ sessionId: 's', cwd: 'C:\\small', turn: 1 })
  for (let index = 0; index < 30; index += 1) {
    assert.equal(speed.decide('s', { name: 'pwsh' }), undefined, '加速档 24–30 次调用仍不到长活（到 24 才判）')
  }

  const rush = createPolicy({ settings, probe, modes: stubModes('rush'), logger: silentLogger() })
  rush.beginTurn({ sessionId: 't', cwd: 'C:\\small', turn: 1 })
  for (let index = 0; index < 12; index += 1) rush.decide('t', { name: 'pwsh' })
  const denied = rush.decide('t', { name: 'read' })
  assert.equal(typeof denied, 'string', '加急档 12 次调用后第一次读被拒')
  assert.match(denied, /1[23]/, '理由里带实际调用次数（含这次读）')
})

test('三档的文案各不相同且各自稳定（前缀缓存的前提）', () => {
  const settings = normalizeSettings()
  const modes = stubModes('off')
  const policy = createPolicy({ settings, probe: probeByCwd, modes, logger: silentLogger() })

  const off = policy.noticeText('s')
  modes.set('speed')
  const speed = policy.noticeText('s')
  modes.set('rush')
  const rush = policy.noticeText('s')

  assert.equal(off, '')
  assert.match(speed, /加速/)
  assert.match(rush, /加急/)
  assert.notEqual(speed, rush)
  assert.equal(policy.noticeText('s'), rush, '同一档连续两次逐字节相同')
  assert.doesNotMatch(rush, /\{\w+\}/, '不许有占位符')
  // 档位与区间都要写清（数量不固定，但下限要明确）。
  assert.match(rush, new RegExp(`≥${LEVEL_PRESETS.rush.minSubagents}`))
  assert.match(rush, /3–6/)
})

test('modeKeyOf：顶层用自己的 id，子智能体用父会话的 id', () => {
  assert.equal(modeKeyOf({ session: { id: 'top', header: { delegationDepth: 0 } } }), 'top')
  assert.equal(
    modeKeyOf({ session: { id: 'child', header: { origin: 'subagent', delegationDepth: 1, parentSession: 'top' } } }),
    'top',
  )
  assert.equal(modeKeyOf({ session: { id: 'child', header: { origin: 'subagent' } } }), 'child')
})

test('install：关闭为空串；切到加速/加急后文案跟着换', async () => {
  const { file } = tempModesFile()
  const modes = createSessionModes({ file, logger: silentLogger() })
  const settings = normalizeSettings()
  const policy = createPolicy({ settings, probe: probeByCwd, modes, logger: silentLogger() })
  const guard = createGuard({ settings, policy, logger: silentLogger() })

  const sections = []
  const agent = {
    session: { id: 'session-1', header: { delegationDepth: 0 } },
    ctx: {
      inject(deps, cb) {
        cb({ tools: { guard: () => {} }, systemPrompt: { section: (s) => sections.push(s) } })
        return { then: (ok) => Promise.resolve().then(ok), dispose: () => {} }
      },
    },
  }
  await guard.install(agent)
  assert.equal(sections[0].text(), '', '默认关闭：段是空串（宿主会过滤掉）')

  modes.setLevel('session-1', 'speed')
  assert.equal(sections[0].text(), noticeTextFor(settings, 'speed'), '切到加速后文案出现')

  modes.setLevel('session-1', 'rush')
  assert.equal(sections[0].text(), noticeTextFor(settings, 'rush'), '再切到加急，同一段立刻换文案')
})

// ───────────────────────── 路由 ─────────────────────────

test('路由：GET 读档次、POST 切档（含旧 on 兼容）、非法参数 400', async () => {
  const { file } = tempModesFile()
  const modes = createSessionModes({ file, logger: silentLogger() })
  const registered = []
  const ctx = {
    logger: silentLogger(),
    get: (key) => (key === 'connection' ? { fetch: { register: (entry) => { registered.push(entry); return () => {} } } } : undefined),
  }
  const dispose = registerModeRoutes(ctx, modes, { logger: silentLogger() })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].path, '/api/delegate.mode', '宿主侧路径必须带前导斜杠（踩过：少了它点了没反应）')
  assert.deepEqual(registered[0].methods, ['GET', 'POST'])

  const call = (request) => registered[0].fetch(request)

  const empty = await call(new Request('http://x/api/delegate.mode?sessionId=session-1'))
  assert.equal(empty.status, 200)
  assert.equal((await empty.json()).level, 'off')

  const bad = await call(new Request('http://x/api/delegate.mode?sessionId=../x'))
  assert.equal(bad.status, 400)

  const rush = await call(new Request('http://x/api/delegate.mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'session-1', level: 'rush' }),
  }))
  assert.equal(rush.status, 200)
  assert.equal((await rush.json()).level, 'rush')
  assert.equal(modes.level('session-1'), 'rush')
  assert.equal(createSessionModes({ file }).level('session-1'), 'rush', 'POST 之后真的落了盘')

  // 旧客户端发 `{ on: true }`：按加速处理。
  const legacy = await call(new Request('http://x/api/delegate.mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'session-2', on: true }),
  }))
  assert.equal((await legacy.json()).level, 'speed')

  const unknown = await call(new Request('http://x/api/delegate.mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'session-1', level: 'turbo' }),
  }))
  assert.equal(unknown.status, 400)

  dispose()
})

test('文件日志：追加写、超上限清空、写失败不抛', () => {
  const { dir } = tempModesFile()
  const file = path.join(dir, 'delegate.log')
  const log = createFileLog({ file, maxBytes: 80 })
  log('第一条')
  log('第二条')
  const text = fs.readFileSync(file, 'utf8')
  assert.match(text, /第一条/)
  assert.match(text, /第二条/)

  // 超过上限：清空后只留新的一行。
  for (let index = 0; index < 20; index += 1) log(`填充 ${index}`)
  const after = fs.readFileSync(file, 'utf8')
  assert.ok(after.length <= 200, '超上限要清空重来，不会无限长')

  // 目录不可写时不抛（用一个必然失败的路径）。
  const broken = createFileLog({ file: path.join(file, 'nested', 'x.log') })
  assert.doesNotThrow(() => broken('写不进去'))
})

test('外部改文件：下一次 level() 立刻看到（mtime 变了就重读）', () => {
  const { file } = tempModesFile()
  const modes = createSessionModes({ file, logger: silentLogger() })
  assert.equal(modes.level('s'), 'off', '文件不存在 = 关')

  // 外部写入（不是通过 setLevel）：手改文件、另一个进程、编辑器都要能立刻生效。
  writeModes(file, { s: { level: 'rush', at: 1 } })
  assert.equal(modes.level('s'), 'rush', '外部写进去必须马上看到')

  writeModes(file, { s: { level: 'speed', at: 2 } })
  assert.equal(modes.level('s'), 'speed', '外部再改也要看到')

  // 文件被删掉 = 全关（不能残留旧档位）。
  fs.rmSync(file)
  assert.equal(modes.level('s'), 'off', '文件没了必须回到默认档')
})

test('路由：声明式注入要用 ctx.connection 属性（ctx.get 那一刻可能拿不到）', () => {
  const { file } = tempModesFile()
  const modes = createSessionModes({ file, logger: silentLogger() })
  const registered = []
  const ctx = {
    logger: silentLogger(),
    connection: { fetch: { register: (entry) => { registered.push(entry); return () => {} } } },
    // 故意让软取拿不到：连接服务必须从 `ctx.connection` 读，而不是 `ctx.get`。
    get: () => undefined,
  }
  const dispose = registerModeRoutes(ctx, modes, { logger: silentLogger() })
  assert.equal(registered.length, 1, 'ctx.connection 在就必须注册成功')
  assert.equal(registered[0].path, '/api/delegate.mode')
  assert.equal(typeof dispose, 'function')
})

test('路由：没有 connection 时安静跳过并返回 undefined（不抛）', () => {
  const { file } = tempModesFile()
  const modes = createSessionModes({ file, logger: silentLogger() })
  const logger = silentLogger()
  // 假 ctx 取未声明服务会抛（cordis 规则）——这里必须被兜住。
  const ctx = { logger, get: () => { throw new Error('cannot get property "connection" without inject') } }
  const dispose = registerModeRoutes(ctx, modes, { logger })
  assert.equal(dispose, undefined, '注册不成功要返回 undefined，让调用方知道')
  assert.equal(logger.lines.filter((l) => l.includes('connection.fetch')).length, 1)
})

test('apply：connection 就绪时立刻注册路由（软依赖 + 有界重试，不再依赖 ctx.inject 的时机）', () => {
  const { file } = tempModesFile()
  const registered = []
  const connectionStub = {
    fetch: { register: (entry) => { registered.push(entry); return async () => {} } },
  }
  const base = {
    logger: silentLogger(),
    // 与真实宿主一致：apply 时 effect 立即执行。
    effect: (fn) => fn(),
    on: () => () => {},
    get: (key) => (key === 'connection' ? connectionStub : undefined),
    // 明确禁止再用 ctx.inject：它在热重载时可能不触发（2026-11-17 踩到）。
    inject: () => { throw new Error('不该再用 ctx.inject 注册路由') },
  }
  const ctx = new Proxy(base, {
    get(target, key) {
      if (key in target) return target[key]
      throw new Error(`未声明服务：${String(key)}`)
    },
  })

  apply(ctx, { modesFile: file })
  assert.equal(registered.length, 1, 'connection 已就绪就必须当场注册')
  assert.equal(registered[0].path, '/api/delegate.mode')
})
