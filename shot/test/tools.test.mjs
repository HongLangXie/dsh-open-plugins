/**
 * shot 的编排测试：**不连真宿主、不起真浏览器、不出网**。
 *
 * 三条纪律（插件规范 + 2026-11-20 服务名事故的教训）：
 *  1. 假 `ctx` 要**严于**真宿主：访问未 inject 的服务必须抛 `cannot get property "X" without inject`，
 *     只有 `ctx.get(key)` 才返回服务（真宿主就是这么分的）。普通对象当假 ctx 会让测试比真机宽松。
 *  2. 引擎整个注入（`deps.engine`），断言的是"传了什么参数、怎么解释结果"，不是真截图。
 *  3. 返回值必须**无损 JSON**：对象里一个 `undefined` 就让真机整次调用失败 `value is not lossless JSON`，
 *     所以每个用例末尾都过一遍 `assertLossless`。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { TOOL_NAMES, registerTools } from '../index.js'
import { assertLossless } from './helpers-live.mjs'

// ---------------------------------------------------------------------------
// 假件
// ---------------------------------------------------------------------------

/**
 * 会抛错的假 ctx：`ctx.<服务>` 一律抛（真宿主没 inject 就这行为），服务只从 `get(键)` 取。
 * `tools` 是白名单里的真实用到的那个键，挂一个记录器。
 */
function fakeCtx({ services = {}, tools = true } = {}) {
  const allowed = new Set(['get', 'tools', 'logger', 'inject', 'on', 'effect', 'reflect'])
  const registry = recorder()
  const target = {
    get: (key) => services[key],
    ...(tools ? { tools: registry.service } : {}),
  }
  const proxy = new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(object, prop, receiver)
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      return Reflect.get(object, prop, receiver)
    },
  })
  return { ctx: proxy, registry }
}

function recorder() {
  const tools = new Map()
  return {
    tools,
    service: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
  }
}

/** 宿主服务的标准配置：GUI 地址 + 鉴权 URL + 发起会话。 */
function hostServices({ sessionId = 'sess-abc', origin = 'http://127.0.0.1:62819', token = 'tok-123' } = {}) {
  return {
    webServer: { getOrigin: () => origin },
    connection: { authenticatedUrl: (base) => `${base}/?token=${token}` },
    agents: { currentInitiator: () => (sessionId ? { id: sessionId } : undefined) },
  }
}

/** 假引擎：记录 captureSession 的入参，按测试给的脚本返回。 */
function fakeEngine({ shots, failures, throws, browser } = {}) {
  const calls = []
  return {
    calls,
    engine: {
      findBrowser() {
        if (browser !== undefined) return browser
        return { path: 'C:\\fake\\chrome.exe', name: 'Chrome' }
      },
      async captureSession(input) {
        calls.push(input)
        if (throws) throw new Error(throws)
        return {
          ok: (failures ?? []).length === 0,
          shots: shots ?? [],
          failures: failures ?? [],
        }
      },
    },
  }
}

function shot(scheme, overrides = {}) {
  return {
    scheme,
    file: path.join('D:\\fake\\shots', `shot-sess-abc-${scheme}.png`),
    bytes: 123456,
    width: 1440,
    height: 1000,
    ready: true,
    elapsedMs: 3456,
    state: { rounds: 3, title: '会话' },
    ...overrides,
  }
}

/** 固定时钟：摘要里的"用时 X 秒"才能断言，不用 sleep。 */
function clock(start = 1_000_000, step = 1000) {
  let value = start - step
  return () => {
    value += step
    return value
  }
}

/** 装好插件、拿到工具定义。 */
async function harness({ services, engine, dshHome, now } = {}) {
  const { ctx, registry } = fakeCtx({ services: services ?? hostServices() })
  registerTools(ctx, {
    env: { DSH_HOME: dshHome ?? path.join(os.tmpdir(), 'shot-test-home') },
    engine: engine?.engine,
    now: now ?? clock(),
  })
  return {
    ctx,
    registry,
    tool(name) {
      const definition = registry.tools.get(name)
      if (!definition) throw new Error(`没有注册工具 ${name}（已注册：${[...registry.tools.keys()].join(',')}）`)
      return definition
    },
    names: () => [...registry.tools.keys()],
    async call(name, args) {
      return this.tool(name).execute(args ?? {})
    },
  }
}

/** 序列化往返必须与原值等价（`undefined` 的键在往返里会消失，于是这里也会失败）。 */
function assertRoundTrips(value) {
  assertLossless(value)
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
}

// ---------------------------------------------------------------------------
// shot_session
// ---------------------------------------------------------------------------

test('注册了五个工具，且都没有 client 半边相关的东西', async () => {
  const h = await harness({ engine: fakeEngine({ shots: [shot('light')] }) })
  assert.deepEqual(h.names().sort(), ['shot_act', 'shot_live', 'shot_open', 'shot_session', 'shot_status'])
  assert.equal(h.names().length, 5, '工具数量钉死五个（别放宽成 >= 4）')
  for (const definition of h.registry.tools.values()) {
    assert.equal(definition.parameters.additionalProperties, false, `${definition.name} 的参数必须 additionalProperties:false`)
    assert.equal(typeof definition.output.render, 'function')
  }
})

test('TOOL_NAMES 与真正注册的工具名一致（catalog 靠它，漂了插件目录就会多出 width/height）', async () => {
  const h = await harness({ engine: fakeEngine({ shots: [shot('light')] }) })
  assert.deepEqual([...TOOL_NAMES].sort(), h.names().sort())
  assert.ok(Object.isFrozen(TOOL_NAMES), 'TOOL_NAMES 必须是冻结的常量')
  for (const name of TOOL_NAMES) assert.match(name, /^[a-z][a-z0-9_]{2,}$/)
})

test('① 不给 sessionId 时，拍"发起这次调用的会话"', async () => {
  const engine = fakeEngine({ shots: [shot('light'), shot('dark')] })
  const h = await harness({ engine, services: hostServices({ sessionId: 'sess-initiated' }) })

  const result = await h.call('shot_session', {})

  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'sess-initiated')
  assert.equal(engine.calls.length, 1)
  assert.equal(engine.calls[0].sessionId, 'sess-initiated')
  assert.deepEqual(engine.calls[0].schemes, ['light', 'dark'], 'theme 默认 both = 日夜各一张')
  assert.equal(engine.calls[0].origin, 'http://127.0.0.1:62819/?token=tok-123', '必须用带令牌的鉴权 URL')
  assert.equal(engine.calls[0].browser.path, 'C:\\fake\\chrome.exe')
  assert.equal(engine.calls[0].width, 1440)
  assert.equal(engine.calls[0].height, 1000)
  assert.equal(engine.calls[0].waitMs, 20000)
  assert.equal(engine.calls[0].fullPage, false)
  // 真机结论：宿主进程里拿不到 HttpOnly cookie，token URL 只对 `GET /` 生效、由浏览器跟 303 自己收下。
  // 所以传给引擎的入参里**不许有 cookies**，也不许因为"取不到 cookie"而失败。
  assert.equal('cookies' in engine.calls[0], false, '不许往引擎传 cookies')
  assertRoundTrips(result)
})

test('① 显式 sessionId 优先于发起会话；theme=dark 只拍一张', async () => {
  const engine = fakeEngine({ shots: [shot('dark')] })
  const h = await harness({ engine })

  const result = await h.call('shot_session', { sessionId: 'sess-explicit', theme: 'dark' })

  assert.equal(result.ok, true)
  assert.equal(engine.calls[0].sessionId, 'sess-explicit')
  assert.deepEqual(engine.calls[0].schemes, ['dark'])
  assert.equal(engine.calls[0].prefix, 'shot-sess-explicit')
  assertRoundTrips(result)
})

test('② 取不到发起会话时返回 ok:false，摘要里有"显式传 sessionId"', async () => {
  const engine = fakeEngine({ shots: [shot('light')] })
  const h = await harness({ engine, services: hostServices({ sessionId: null }) })

  const result = await h.call('shot_session', {})

  assert.equal(result.ok, false)
  assert.match(result.summary, /显式传 sessionId/)
  assert.match(result.summary, /agents\.currentInitiator\(\)/)
  assert.equal(result.sessionId, null, '可选值一律 null，不要 undefined')
  assert.deepEqual(result.shots, [])
  assert.equal(engine.calls.length, 0, '拿不到会话就不能起浏览器')
  assertRoundTrips(result)
})

test('② agents 服务整个缺失时同样报"显式传 sessionId"（软依赖要判空，不能抛）', async () => {
  const engine = fakeEngine({ shots: [shot('light')] })
  const h = await harness({ engine, services: { webServer: { getOrigin: () => 'http://x' }, connection: { authenticatedUrl: (b) => b } } })

  const result = await h.call('shot_session', {})

  assert.equal(result.ok, false)
  assert.match(result.summary, /显式传 sessionId/)
  assertRoundTrips(result)
})

test('③ 缺 connection 时 ok:false，且原因点名 connection', async () => {
  const engine = fakeEngine({ shots: [shot('light')] })
  const h = await harness({
    engine,
    services: { webServer: { getOrigin: () => 'http://127.0.0.1:1' }, agents: { currentInitiator: () => ({ id: 'sess-abc' }) } },
  })

  const result = await h.call('shot_session', {})

  assert.equal(result.ok, false)
  assert.match(result.summary, /connection/)
  assert.match(result.summary, /GUI/)
  assert.equal(result.origin, null)
  assert.equal(engine.calls.length, 0)
  assertRoundTrips(result)
})

test('③ 缺 webServer 时 ok:false，原因为 webServer', async () => {
  const engine = fakeEngine({ shots: [shot('light')] })
  const h = await harness({
    engine,
    services: { connection: { authenticatedUrl: (b) => b }, agents: { currentInitiator: () => ({ id: 'sess-abc' }) } },
  })

  const result = await h.call('shot_session', {})
  assert.equal(result.ok, false)
  assert.match(result.summary, /webServer/)
  assertRoundTrips(result)
})

test('③ getOrigin 抛错（还没 listen）时 ok:false，原因是抛错而不是"空地址"', async () => {
  const engine = fakeEngine({ shots: [shot('light')] })
  const h = await harness({
    engine,
    services: {
      webServer: { getOrigin: () => { throw new Error('not listening') } },
      connection: { authenticatedUrl: (b) => b },
      agents: { currentInitiator: () => ({ id: 'sess-abc' }) },
    },
  })

  const result = await h.call('shot_session', {})
  assert.equal(result.ok, false)
  assert.match(result.summary, /getOrigin\(\) 抛错/)
  assert.match(result.summary, /not listening/)
  assertRoundTrips(result)
})

test('④ 引擎报 failures 时摘要如实列出哪张、为什么；已拍的图照样返回', async () => {
  const engine = fakeEngine({
    shots: [shot('light')],
    failures: [{ scheme: 'dark', error: '切夜间主题超时（20 秒内没看到 data-theme=dark）' }],
  })
  const h = await harness({ engine, now: clock(0, 5000) })

  const result = await h.call('shot_session', {})

  assert.equal(result.ok, false, '部分失败也算失败')
  assert.equal(result.shots.length, 1)
  assert.equal(result.failures.length, 1)
  assert.match(result.summary, /拍好 1 张/)
  assert.match(result.summary, /失败 1 张/)
  assert.match(result.summary, /dark/)
  assert.match(result.summary, /切夜间主题超时/)
  assertRoundTrips(result)
})

test('④ 引擎抛错时不吞掉：ok:false 且把异常原文写进摘要', async () => {
  const engine = fakeEngine({ throws: 'CDP 连接被对端关闭' })
  const h = await harness({ engine })

  const result = await h.call('shot_session', {})

  assert.equal(result.ok, false)
  assert.match(result.summary, /截图过程出错/)
  assert.match(result.summary, /CDP 连接被对端关闭/)
  assert.deepEqual(result.shots, [])
  assertRoundTrips(result)
})

test('④ 引擎返回空壳（既无图也无失败）时，补一条失败原因而不是假装成功', async () => {
  const engine = fakeEngine({ shots: [], failures: [] })
  const h = await harness({ engine })

  const result = await h.call('shot_session', {})

  assert.equal(result.ok, false)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].error, /既没返回图/)
  assert.match(result.summary, /一张都没拍成/)
  assertRoundTrips(result)
})

test('⑤ 成功时摘要含张数与文件路径，并带上轮数与用时', async () => {
  const files = [shot('light').file, shot('dark').file]
  const engine = fakeEngine({ shots: [shot('light'), shot('dark')] })
  const h = await harness({ engine, now: clock(0, 4200) })

  const result = await h.call('shot_session', {})

  assert.equal(result.ok, true)
  assert.match(result.summary, /拍好 2 张/)
  assert.ok(result.summary.includes(files[0]), '摘要必须带第一张的路径')
  assert.ok(result.summary.includes(files[1]), '摘要必须带第二张的路径')
  assert.match(result.summary, /日夜各一/)
  assert.match(result.summary, /含 3 轮对话/)
  assert.match(result.summary, /用时 4\.2 秒/)
  assert.equal(result.file, files[0])
  assert.equal(result.shots[0].rounds, 3)
  assertRoundTrips(result)
})

test('⑤ 只拍夜间时摘要写"夜间"，不谎称日夜各一', async () => {
  const engine = fakeEngine({ shots: [shot('dark')] })
  const h = await harness({ engine })

  const result = await h.call('shot_session', { theme: 'dark' })

  assert.equal(result.ok, true)
  assert.match(result.summary, /夜间/)
  assert.equal(result.theme, 'dark')
  assertRoundTrips(result)
})

test('⑥ 引擎状态里读不到轮数就不提轮数（不编数字）', async () => {
  const engine = fakeEngine({ shots: [shot('light', { state: {} })] })
  const h = await harness({ engine })

  const result = await h.call('shot_session', { theme: 'light' })

  assert.equal(result.shots[0].rounds, null)
  assert.doesNotMatch(result.summary, /轮对话/)
  assertRoundTrips(result)
})

test('⑥ 引擎给的字段乱七八糟也不产出 undefined（无损 JSON）', async () => {
  const engine = fakeEngine({
    shots: [{ scheme: undefined, file: undefined, bytes: Number.NaN, width: '1440', height: undefined, ready: 1, elapsedMs: Infinity, state: undefined }],
    failures: [{ scheme: undefined, error: undefined }],
  })
  const h = await harness({ engine })

  const result = await h.call('shot_session', {})

  // 引擎的 captureOne 结果里没有 scheme：按请求顺序（both = light 先）回落，不瞎猜也不留 undefined。
  assert.equal(result.shots[0].scheme, 'light')
  assert.equal(result.shots[0].file, null)
  assert.equal(result.shots[0].bytes, null)
  assert.equal(result.shots[0].width, null)
  assert.equal(result.shots[0].ready, false, '只有严格的 true 才算 ready')
  assert.equal(result.shots[0].elapsedMs, null)
  assert.equal(result.failures[0].error, '引擎没有给出原因')
  assertRoundTrips(result)
})

test('浏览器找不到时 ok:false，摘要带引擎给的原因', async () => {
  const engine = fakeEngine({ shots: [shot('light')], browser: { path: null, reason: 'Chrome/Edge/Chromium 都没找到' } })
  const h = await harness({ engine })

  const result = await h.call('shot_session', {})

  assert.equal(result.ok, false)
  assert.match(result.summary, /没找到可用的 Chromium 内核浏览器/)
  assert.match(result.summary, /都没找到/)
  assert.equal(engine.calls.length, 0)
  assertRoundTrips(result)
})

test('引擎加载失败（src/ 还没落地）时给出可操作的一句话', async () => {
  const { ctx, registry } = fakeCtx({ services: hostServices() })
  registerTools(ctx, {
    env: { DSH_HOME: path.join(os.tmpdir(), 'shot-test-home') },
    loadEngine: async () => { throw new Error("Cannot find module './src/capture.mjs'") },
    now: clock(),
  })
  const result = await registry.tools.get('shot_session').execute({})

  assert.equal(result.ok, false)
  assert.match(result.summary, /截图引擎没加载起来/)
  assert.match(result.summary, /src\/capture\.mjs/)
  assertRoundTrips(result)
})

test('参数越界要说清哪个参数、收到什么（转成 ok:false，不抛给模型）', async () => {
  const engine = fakeEngine({ shots: [shot('light')] })
  const h = await harness({ engine })

  const result = await h.call('shot_session', { width: 10 })

  assert.equal(result.ok, false)
  assert.match(result.summary, /width/)
  assert.equal(engine.calls.length, 0)
  assertRoundTrips(result)
})

// ---------------------------------------------------------------------------
// shot_open
// ---------------------------------------------------------------------------

test('shot_open 默认只拍一张、默认夜间，且复用同一个 captureSession', async () => {
  const engine = fakeEngine({ shots: [shot('dark')] })
  const h = await harness({ engine })

  const result = await h.call('shot_open', {})

  assert.equal(result.ok, true)
  assert.equal(engine.calls.length, 1)
  assert.deepEqual(engine.calls[0].schemes, ['dark'], '默认只拍夜间一张')
  assert.equal(result.theme, 'dark')
  assert.match(result.summary, /夜间/)
  assertRoundTrips(result)
})

test('shot_open 也能显式要日间一张', async () => {
  const engine = fakeEngine({ shots: [shot('light')] })
  const h = await harness({ engine })

  const result = await h.call('shot_open', { theme: 'light' })

  assert.deepEqual(engine.calls[0].schemes, ['light'])
  assert.equal(result.ok, true)
  assertRoundTrips(result)
})

// ---------------------------------------------------------------------------
// shot_status
// ---------------------------------------------------------------------------

test('shot_status：只读，不起进程，并报出浏览器/GUI/目录/现有图', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'shot-status-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await writeFile(path.join(home, 'shots-keep.txt'), 'not a shot', 'utf8')

  const engine = fakeEngine({ shots: [shot('light')] })
  const h = await harness({ engine, dshHome: home })

  const result = await h.call('shot_status')

  assert.equal(result.ok, true)
  assert.equal(engine.calls.length, 0, '排障工具不许起进程')
  assert.match(result.summary, /浏览器：Chrome/)
  assert.match(result.summary, /鉴权 URL 可以生成/)
  assert.equal(result.shotsDir, path.join(home, 'shots'))
  assert.equal(result.shotCount, 0)
  assert.equal(result.latestShot, null)
  assert.equal(result.sessionId, 'sess-abc')
  assert.equal(result.engineError, null)
  assertRoundTrips(result)
})

test('shot_status：有图时报张数与最新那张的路径/时间', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'shot-status-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = path.join(home, 'shots')
  await mkdirp(dir)
  await writeFile(path.join(dir, 'shot-a.png'), 'a', 'utf8')
  await writeFile(path.join(dir, 'shot-b.png'), 'b', 'utf8')
  await writeFile(path.join(dir, 'notes.txt'), 'ignore me', 'utf8')

  const h = await harness({ engine: fakeEngine({}), dshHome: home })
  const result = await h.call('shot_status')

  assert.equal(result.shotCount, 2)
  assert.ok(result.latestShot.file.endsWith('.png'))
  assert.equal(typeof result.latestShot.time, 'string')
  assertRoundTrips(result)
})

test('shot_status：拿不到 GUI 时 ok:false，但其余事实照样返回', async () => {
  const h = await harness({
    engine: fakeEngine({}),
    services: { agents: { currentInitiator: () => ({ id: 'sess-abc' }) } },
  })

  const result = await h.call('shot_status')

  assert.equal(result.ok, false)
  assert.equal(result.origin, null)
  assert.match(result.guiProblem, /connection/)
  assert.match(result.summary, /GUI 地址：拿不到/)
  assertRoundTrips(result)
})

test('shot_status：引擎不可用时把原因带出来，而不是整台工具挂掉', async () => {
  const { ctx, registry } = fakeCtx({ services: hostServices() })
  registerTools(ctx, {
    env: { DSH_HOME: path.join(os.tmpdir(), 'shot-test-home') },
    loadEngine: async () => { throw new Error('boom') },
  })

  const result = await registry.tools.get('shot_status').execute({})

  assert.equal(result.ok, false)
  assert.match(result.engineError, /截图引擎没加载起来/)
  assert.equal(result.browser.path, null)
  assertRoundTrips(result)
})

// ---------------------------------------------------------------------------
// 假 ctx 自己的纪律
// ---------------------------------------------------------------------------

test('假 ctx 必须比真宿主严：未 inject 的服务访问要抛错', async () => {
  const { ctx } = fakeCtx({ services: {} })
  assert.throws(() => ctx.credentials, /cannot get property "credentials" without inject/)
  assert.throws(() => ctx?.credentials, /without inject/)
  assert.equal(ctx.get('credentials'), undefined, '只有 get() 才安静返回 undefined')
})

/** 小工具：递归建目录（不引 fs/promises 的 mkdir 名字与上面冲突，单列一个）。 */
async function mkdirp(dir) {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dir, { recursive: true })
}
