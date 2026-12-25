/**
 * 串行队列与并发池的测试（`src/ui-lock.mjs` + 工具层怎么用它）。
 *
 * 为什么单独一个文件：`test/live.test.mjs` 已顶到仓库的 600 行上限（`README.md` 1.3 第 3 条），
 * 而"互斥"与"真渲染器怎么拍"是两件事，拆开更好读。
 * **四条一起跑**：`node --test test/live.test.mjs test/live-queue.test.mjs test/tools.test.mjs test/args.test.mjs`。
 *
 * 纪律：不连宿主、不起进程、不出网、不碰模块级默认实例
 * （需要锁就 `createUiLock({ limitMs })` 自己造一个传进 `deps.uiLock`）。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { registerTools } from '../index.js'
import { QUEUE_TIMEOUT_CODE, __resetForTests, createPool, createUiLock } from '../src/ui-lock.mjs'

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 手动放行的 Promise（用来把"任务什么时候结束"从测试这边控制住）。 */
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 让出几个事件循环：队列的 pump 是微任务，等一轮宏任务就够。 */
async function tick(times = 2) {
  for (let index = 0; index < times; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** 等一小段真实时间（只在"排队超时"这类必须等时钟的用例里用，量级都是几十毫秒）。 */
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 与 `tools.test.mjs` 同款的严假 ctx：没 inject 的服务一律抛。 */
function fakeCtx() {
  const registry = new Map()
  const target = {
    get: () => undefined,
    tools: {
      register(definition) {
        registry.set(definition.name, definition)
        return () => registry.delete(definition.name)
      },
    },
  }
  const allowed = new Set(['get', 'tools'])
  const proxy = new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(object, prop, receiver)
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      return Reflect.get(object, prop, receiver)
    },
  })
  return { ctx: proxy, registry }
}

/** 一张最小可用的"引擎返回"：工具层只要 shapes 对得上。 */
function liveResult(overrides = {}) {
  const facts = {
    theme: 'both',
    sessionId: 'session-A',
    themeChanged: false,
    themeRestored: null,
    ...(overrides.summaryFacts ?? {}),
  }
  const rest = { ...overrides }
  delete rest.summaryFacts
  return {
    ok: true,
    shots: [
      { scheme: 'dark', file: path.join('D:\\fake\\shots', 'live-session-A-dark.png'), bytes: 10, width: 2, height: 2, sessionId: 'session-A', themeChanged: false },
    ],
    failures: [],
    ...rest,
    summaryFacts: facts,
  }
}

/** 装好插件、拿到 `shot_live` 工具；`captureLive` / `uiLock` 全部注入。 */
function toolHarness({ captureLive, uiLock, describeLive } = {}) {
  const { ctx, registry } = fakeCtx()
  registerTools(ctx, {
    env: { DSH_HOME: 'D:\\fake-dsh-home' },
    captureLive,
    describeLive,
    uiLock,
  })
  const definition = registry.get('shot_live')
  assert.ok(definition, 'shot_live 必须注册（否则这些测试没有意义）')
  return { definition, call: (args) => definition.execute(args ?? {}) }
}

// ---------------------------------------------------------------------------
// createUiLock / createPool：闸本身的契约
// ---------------------------------------------------------------------------

test('createUiLock：严格串行 —— 第二个任务在第一个结束后才开始', async () => {
  const lock = createUiLock({ limitMs: 1000 })
  const order = []
  const gate = deferred()

  const first = lock.run(async () => {
    order.push('start#1')
    await gate.promise
    order.push('end#1')
    return 'one'
  })
  const second = lock.run(async () => {
    order.push('start#2')
    order.push('end#2')
    return 'two'
  })

  await tick()
  assert.deepEqual(order, ['start#1'], '第一个没结束，第二个不许开始')
  assert.equal(lock.pending(), 1, '第二个还在排队')

  gate.resolve()
  const [one, two] = await Promise.all([first, second])

  assert.deepEqual(order, ['start#1', 'end#1', 'start#2', 'end#2'])
  assert.equal(one.value, 'one')
  assert.equal(two.value, 'two')
  assert.equal(one.queuedMs, 0, '第一个没排队')
  assert.ok(two.queuedMs >= 0, 'queuedMs 只算排队时长（不含执行）')
  assert.equal(lock.pending(), 0)
})

test('createUiLock：排队超过 limitMs 就抛 queue-timeout，且**不执行那个任务**', async () => {
  // 预算 50ms、断言 >= 40ms：**留 10ms 抖动余量**，不是把语义放宽。
  // 这条测的是"排队超时确实等到了接近 limitMs 的时间，不是立刻失败"，所以下界必须贴身，
  // 但又不能等于 limitMs —— Windows 的 setTimeout 可能**提前 1~2ms** 触发。
  // 实测（3000 次、limitMs=30）：queuedMs min=29 / p01=30 / median=31 / max=47，
  // 即 0.13%（4/3000）会取到 29 而让 `>= 30` 失败；四个测试文件并发跑时被放大到约 10%。
  // 故取 50ms 预算 + >= 40ms 下界（余量 10ms ≫ 观测抖动 1~2ms）。
  const lock = createUiLock({ limitMs: 50 })
  const gate = deferred()
  let executed = 0

  const first = lock.run(async () => {
    await gate.promise
    return 'slow'
  })
  const second = lock.run(async () => {
    executed += 1
    return 'should-not-run'
  })
  // 先把两边的结局都接住，再断言（否则 50ms 那个 rejection 会先被 Node 记成未处理）。
  const settled = second.then((value) => ({ value }), (error) => ({ error }))

  const { error } = await settled
  assert.ok(error, '第二个必须超时失败，而不是排队等到天荒地老')
  assert.equal(error.code, QUEUE_TIMEOUT_CODE)
  assert.match(error.message, /前面还有 1 个任务/)
  // 下界 40ms（预算 50ms 的 80%）：排队确实等够了，只是给计时器提前触发留 10ms。
  // 放宽到 >= 0 或删掉才是错的 —— 那等于不再验证"等到接近 limitMs 才失败"。
  assert.ok(error.queuedMs >= 40, `排队超时的 queuedMs 应接近 limitMs(50)，实际 ${error.queuedMs}`)
  assert.equal(executed, 0, '超时的任务一次都不许执行（"没有动你的界面"就是靠这条）')
  assert.equal(lock.pending(), 0, '超时的条目要出队，不能留在队里堵人')

  gate.resolve()
  assert.equal((await first).value, 'slow')
})

test('createUiLock：任务抛错也一定出队 —— 后面的调用不会被永久堵死', async () => {
  const lock = createUiLock({ limitMs: 1000 })
  const order = []

  const first = lock.run(async () => {
    order.push('boom')
    throw new Error('任务炸了')
  })
  const second = lock.run(async () => {
    order.push('after')
    return 'ok'
  })

  await assert.rejects(first, /任务炸了/)
  assert.equal((await second).value, 'ok', '前一个失败之后，后一个必须能跑')
  assert.deepEqual(order, ['boom', 'after'])
  assert.equal(lock.pending(), 0)
})

test('createUiLock：同步抛错（不是 reject）同样出队', async () => {
  const lock = createUiLock({ limitMs: 1000 })
  const first = lock.run(() => {
    throw new Error('同步炸')
  })
  const second = lock.run(async () => 'fine')

  await assert.rejects(first, /同步炸/)
  assert.equal((await second).value, 'fine')
})

test('createPool：并发上限放行两个，第三个排队；`run` 收到非函数要拒绝', async () => {
  const pool = createPool({ concurrency: 2, limitMs: 1000 })
  const gate = deferred()
  let running = 0
  let peak = 0

  const task = async (id) => {
    running += 1
    peak = Math.max(peak, running)
    await gate.promise
    running -= 1
    return id
  }

  const all = [pool.run(() => task('a')), pool.run(() => task('b')), pool.run(() => task('c'))]
  await tick()
  assert.equal(peak, 2, '并发上限是 2，不许开三个')
  assert.equal(pool.pending(), 1, '第三个在排队')

  gate.resolve()
  const results = await Promise.all(all)
  assert.deepEqual(results.map((item) => item.value), ['a', 'b', 'c'])
  assert.equal(peak, 2)

  await assert.rejects(pool.run('不是函数'), /需要一个函数/)
  assert.doesNotThrow(() => __resetForTests(), '模块级实例的重置入口要能用（只给测试）')
})

// ---------------------------------------------------------------------------
// 工具层：shot_live 怎么用这把锁
// ---------------------------------------------------------------------------

test('工具层：两次并发 shot_live（都要改主题）串行 —— 第二个在第一个结束后才开拍', async () => {
  const lock = createUiLock({ limitMs: 1000 })
  const order = []
  const gate = deferred()
  let calls = 0

  const captureLive = async () => {
    calls += 1
    const id = calls
    order.push(`start#${id}`)
    if (id === 1) await gate.promise
    order.push(`end#${id}`)
    return liveResult()
  }

  const h = toolHarness({ captureLive, uiLock: lock })
  const first = h.call({ theme: 'both' })
  const second = h.call({ theme: 'both' })

  await tick(3)
  assert.deepEqual(order, ['start#1'], '第二个必须等：两个同时改主题会互相踩')
  assert.equal(lock.pending(), 1)

  gate.resolve()
  const [one, two] = await Promise.all([first, second])

  assert.deepEqual(order, ['start#1', 'end#1', 'start#2', 'end#2'], '串行顺序必须严格是"一个跑完再下一个"')
  assert.equal(one.ok, true)
  assert.equal(two.ok, true)
  assert.equal(typeof one.queuedMs, 'number', '结果顶层要带 queuedMs（一眼看出是不是排队等出来的）')
  assert.equal(one.queuedMs, 0)
  assert.ok(two.queuedMs >= 0)
  assert.equal(lock.pending(), 0)
})

test('工具层：theme:"current" 也进同一把锁（只是不改主题）—— 拍与切天然互斥', async () => {
  const spy = {
    calls: 0,
    async run(task) {
      this.calls += 1
      return { value: await task(), queuedMs: 0 }
    },
    pending: () => 0,
  }
  const h = toolHarness({ captureLive: async () => liveResult({ summaryFacts: { theme: 'current' } }), uiLock: spy })

  const current = await h.call({ theme: 'current' })
  assert.equal(current.ok, true)
  assert.equal(spy.calls, 1, 'current 也要进锁：否则可能拍到别人切主题的中间态')

  await h.call({ theme: 'both' })
  assert.equal(spy.calls, 2, '要改主题的调用同样走锁')
})

test('工具层：排队超过上限 → ok:false、摘要说"没有动你的界面"、一张都没拍', async () => {
  const lock = createUiLock({ limitMs: 30 })
  const gate = deferred()
  let calls = 0

  const captureLive = async () => {
    calls += 1
    await gate.promise
    return liveResult()
  }
  const h = toolHarness({ captureLive, uiLock: lock })

  const first = h.call({ theme: 'both' })
  const second = h.call({ theme: 'both' })
  const settled = second.then((value) => ({ value }), (error) => ({ error }))

  const { value: timedOut, error } = await settled
  assert.equal(error, undefined, '工具层不该把队列超时当异常抛给模型，要转成 ok:false')
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.summary, /没有动你的界面/, '超时必须明说"没动界面"，否则人会以为拍到了')
  assert.equal(calls, 1, '超时的那次连 captureLive 都没进（更不会有主题脚本）')

  gate.resolve()
  const one = await first
  assert.equal(one.ok, true)
})

test('工具层：第一个任务抛错后队列立刻接下一个（失败不堵队）', async () => {
  const lock = createUiLock({ limitMs: 1000 })
  const order = []
  let calls = 0

  const captureLive = async () => {
    calls += 1
    const id = calls
    order.push(`call#${id}`)
    if (id === 1) throw new Error('CDP 中途断了')
    return liveResult()
  }
  const h = toolHarness({ captureLive, uiLock: lock })

  const [first, second] = await Promise.all([h.call({ theme: 'both' }), h.call({ theme: 'both' })])

  assert.equal(first.ok, false)
  assert.match(first.summary, /CDP 中途断了|实拍过程抛错/)
  assert.equal(second.ok, true, '第一个失败之后，第二个必须立刻能跑')
  assert.deepEqual(order, ['call#1', 'call#2'])
  assert.equal(lock.pending(), 0)
})

test('工具层：任务自身抛错 → 说"截图失败"，不许说成"排队时出错"', async () => {
  const lock = createUiLock({ limitMs: 1000 })
  const h = toolHarness({
    captureLive: async () => liveResult(),
    describeLive: () => {
      throw new Error('摘要炸了')
    },
    uiLock: lock,
  })

  const result = await h.call({ theme: 'both' })

  assert.equal(result.ok, false)
  assert.match(result.summary, /截图失败：摘要炸了/, '任务内部的错要原样透出')
  assert.doesNotMatch(result.summary, /排队/, '不是排队超时就不许带"排队"字样')
})

test('工具层：targetCount 透出"找到几个 dsh-app 页面"（排障用）', async () => {
  const h = toolHarness({
    captureLive: async () => liveResult({ summaryFacts: { appTargets: 2 } }),
    uiLock: createUiLock({ limitMs: 1000 }),
  })

  const result = await h.call({ theme: 'both' })

  assert.equal(result.targetCount, 2)
})
