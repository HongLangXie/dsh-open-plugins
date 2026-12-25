/**
 * 宿主入口（`index.js`）的面板契约测试。
 *
 * 为什么要有这个文件：面板在真机上有两件事"坏了不报错、只是点了没反应"——
 *   1. 手工服务缺 `typertRemote` 绑定 → 网关在方法执行前就回 `gateway/binding-invalid`
 *      （页面渲染正常、按钮点了没反应）。所以这里断言绑定存在**且不可枚举**；
 *   2. 宿主自己再包一层 `{ok,value}` 信封 → 客户端 `unwrap()` 只剥网关那一层，
 *      剥完所有字段都变 undefined。所以这里断言 `service.summary()` 交的是**裸值**。
 *
 * 另外两条也是真机踩出来的：描述符 id / codec 模式必须与客户端一一对应；
 * 定时器必须挂在 `ctx.effect` 上，否则禁用插件后它还在跑。
 *
 * 假 ctx 照 `test/panel-contract.test.mjs` 与
 * `test/panel.test.mjs` 的形态写：**访问未声明的服务会抛错**，
 * 否则它比真宿主宽松，测试就失去意义。
 *
 * `DSH_HOME` 必须在 import / apply 之前指到临时目录：`apply()` 会去扫 `<DSH_HOME>/sessions`。
 *
 * 跑：node --test test/panel-contract.test.mjs
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const UUID = '3a08cfc2-3df8-486a-9d02-1c249ac5b9b9'
const home = await mkdtemp(join(tmpdir(), 'token-usage-panel-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home

// 环境变量先就位，再加载入口（入口里的 apply 会读它）。
const {
  PANEL_NAMESPACE,
  PANEL_PACKAGE,
  apply,
  bindPanelService,
  normalizeConfig,
  panelInvocations,
  resolveDshHome,
} = await import('../index.js')

after(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

/**
 * 模拟 cordis 的 inject 规则：访问未声明的服务会**抛错**，而不是返回 undefined。
 * 可用服务只从 `get(键)` 取；`effect` 真的执行 fn 并收集它返回的 disposer。
 */
function cordisLikeCtx() {
  const disposers = []
  const state = { injectKeys: null, registration: null, provided: null, logs: [], warns: [] }
  /** `apply` 既会用 `ctx.effect`，也会用 inject 回调里那个 `scope.effect`——两边都得收集。 */
  const recordEffect = (fn, label) => {
    const disposer = fn()
    disposers.push({ label, disposer })
    return disposer
  }
  const scope = {
    effect: recordEffect,
    typert: {
      register(contribution) {
        state.registration = contribution
        return () => {}
      },
    },
    reflect: {
      provide(namespace, service) {
        state.provided = { namespace, service }
      },
    },
  }
  const target = {
    get() {
      return undefined
    },
    logger: {
      info(message) {
        state.logs.push(String(message))
      },
      warn(message) {
        state.warns.push(String(message))
      },
    },
    inject(keys, callback) {
      state.injectKeys = keys
      callback(scope)
    },
    effect: recordEffect,
  }
  const allowed = new Set(['get', 'tools', 'logger', 'inject', 'on', 'effect', 'reflect', 'typert'])
  const ctx = new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(object, prop, receiver)
      if (prop === 'get') return object.get
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      return Reflect.get(object, prop, receiver)
    },
  })
  const disposeAll = () => {
    for (const { disposer } of [...disposers].reverse()) {
      if (typeof disposer === 'function') disposer()
    }
  }
  return { ctx, state, disposers, disposeAll }
}

test('apply：注册 typert（face=host）并 provide 带 typertRemote 的 tokenUsage 服务', async () => {
  const harness = cordisLikeCtx()
  try {
    apply(harness.ctx, { refreshSeconds: 10, retentionMonths: 12 })
    const { state } = harness

    assert.deepEqual(state.injectKeys, ['typert'], 'typert 是软依赖：没有 Web 界面时整块不注册')
    assert.ok(state.registration, 'typert.register 必须被调用')
    assert.equal(state.registration.package, PANEL_PACKAGE)
    assert.equal(state.registration.face, 'host')
    assert.deepEqual(state.registration.schemas, [])
    assert.deepEqual(state.registration.invocations.map((item) => item.method), ['summary', 'refresh'])
    assert.ok(Object.isFrozen(state.registration.model), 'model 必须冻结')
    assert.deepEqual(state.registration.model.services, [])

    assert.equal(state.provided.namespace, PANEL_NAMESPACE)
    const service = state.provided.service
    assert.equal(typeof service.summary, 'function')
    assert.equal(typeof service.refresh, 'function')

    // 网关绑定：缺了它真机上每次调用都是 gateway/binding-invalid（页面正常、按钮没反应）。
    assert.equal(Object.keys(service).includes('typertRemote'), false, '绑定必须不可枚举（不污染服务面）')
    const binding = service.typertRemote
    assert.ok(binding, '服务必须带 typertRemote 绑定')
    assert.equal(binding.namespace, 'tokenUsage')
    assert.equal(binding.serviceKey, 'tokenUsage')
    assert.equal(binding.service, service)
    assert.ok(Object.isFrozen(binding), '绑定必须是冻结的')

    // DSH_HOME 确实在临时目录：启动刷新把缓存写在这里，没碰真实家目录。
    const refreshed = await service.refresh()
    assert.equal(typeof refreshed.generatedAt, 'string')
    assert.equal(refreshed.ok, undefined, '宿主交裸值（信封由网关加）')
    assert.equal(refreshed.value, undefined)
    assert.equal(existsSync(join(home, 'token-usage', 'index.json')), true, '缓存必须落在临时 DSH_HOME 下')
  } finally {
    harness.disposeAll()
  }
})

test('panelInvocations：summary / refresh 两个描述符，id 与 codec 固定', () => {
  const invocations = panelInvocations()
  assert.deepEqual(invocations.map((item) => item.method), ['summary', 'refresh'])
  assert.ok(Object.isFrozen(invocations), '描述符数组必须冻结')

  for (const descriptor of invocations) {
    assert.equal(
      descriptor.id,
      `dsh-plugin-token-usage#tokenUsage/${descriptor.method}`,
      'id 形如 <包名>#<命名空间>/<方法>',
    )
    assert.equal(descriptor.id, `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${descriptor.method}`)
    assert.equal(descriptor.service, 'tokenUsage')
    assert.equal(descriptor.namespace, 'tokenUsage')
    assert.equal(descriptor.invocation.kind, 'direct')
    assert.equal(descriptor.result.mode, 'src-json', '宿主侧结果用 src-json')
    assert.ok(Object.isFrozen(descriptor.result))
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.name, parameter.wire, 'wire 必须与 name 一致')
      assert.equal(parameter.source, 'json')
      assert.equal(parameter.codec.mode, 'src-json', '参数 codec 必须是 src-json')
    }
  }

  assert.deepEqual(
    invocations.map((descriptor) => descriptor.parameters.map((parameter) => parameter.name)),
    [['sessionId', 'range'], []],
    'summary 收 sessionId + range；refresh 是零参方法（网关按参数个数校验）',
  )
})

test('service.summary：返回裸值（generatedAt/session/global），没有 ok/value 信封', async () => {
  const harness = cordisLikeCtx()
  try {
    apply(harness.ctx, { refreshSeconds: 10 })
    const service = harness.state.provided.service

    const value = await service.summary(null)
    assert.equal(value.ok, undefined, '宿主不许自己包信封（客户端 unwrap 只剥网关那一层）')
    assert.equal(value.value, undefined, '裸值里不许有 value')
    assert.equal(typeof value.generatedAt, 'string')
    assert.equal(value.session, null, '不给 sessionId = 全库汇总')
    assert.ok(value.global && typeof value.global === 'object')
    for (const field of ['requests', 'sessions', 'total', 'models', 'since', 'until']) {
      assert.ok(field in value.global, `global 缺字段 ${field}`)
    }
    assert.equal(typeof value.global.requests, 'number')
    assert.ok(Array.isArray(value.global.models))
    assert.equal(
      value.global.total.total,
      value.global.total.input + value.global.total.output + value.global.total.cacheRead,
      'total 自算',
    )

    // 诊断信息是附加字段（界面用它解释"数据从哪来"），不改契约字段。
    assert.ok(value.diagnostics)
    assert.equal(value.diagnostics.config.refreshSeconds, 10)
    assert.deepEqual(JSON.parse(JSON.stringify(value)), value, '过网关的值必须是无损 JSON')

    // 传 sessionId 时只汇总那一个会话；一条都没命中就退回调用方给的那个 id。
    const withSession = await service.summary(UUID)
    assert.equal(withSession.ok, undefined)
    assert.equal(withSession.session.sessionId, UUID)
    assert.equal(withSession.session.requests, 0)
    assert.equal(withSession.session.total.total, 0)

    // 零实参也要能用（全库）。
    assert.equal((await service.summary()).session, null)

    // 第二个参数是窗口描述符：原样反映调用方给的 range（界面拿它做"最近 N 天"的说明）。
    const v = await service.summary(null, '7d')
    assert.equal(v.range.key, '7d')
  } finally {
    harness.disposeAll()
  }
})

test('apply：定时器挂在 ctx.effect 上，卸载时被 clearInterval 掉', () => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const created = []
  const cleared = []
  globalThis.setInterval = (fn, ms, ...args) => {
    const timer = realSetInterval(fn, ms, ...args)
    created.push({ timer, ms })
    return timer
  }
  globalThis.clearInterval = (timer) => {
    cleared.push(timer)
    return realClearInterval(timer)
  }

  const harness = cordisLikeCtx()
  try {
    apply(harness.ctx, { refreshSeconds: 10 })
    assert.equal(created.length, 1, '正好一个后台重扫 interval')
    assert.equal(created[0].ms, 10_000, '间隔来自 refreshSeconds')

    const effect = harness.disposers.find((item) => item.label === 'token-usage: 定时重扫')
    assert.ok(effect, '定时器必须包在 ctx.effect 里（否则禁用后还在跑）')
    assert.equal(typeof effect.disposer, 'function')
    assert.doesNotThrow(() => effect.disposer())
    assert.equal(cleared.length, 1, 'disposer 必须真的 clearInterval')
    assert.equal(cleared[0], created[0].timer, '清掉的正是我们自己建的那个')
    assert.deepEqual(harness.state.warns, [], '这条路上不该有 warning')

    // 兜底口径：`timer.unref()` 过的 interval 在 Node 24 不进 `process._getActiveHandles()`，
    // 所以"句柄没多出来"这件事在 Node 24 上测不出来——改为按 clearInterval 精确断言（上面两条）。
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
    harness.disposeAll()
  }
})

test('bindPanelService：原地加不可枚举绑定、幂等、非对象抛 TypeError', () => {
  const service = { summary: async () => ({}) }
  const surface = Object.keys(service).join(',')

  assert.equal(bindPanelService(service), service, '返回同一个对象（provide 收到的就是它）')
  assert.equal(service.typertRemote.namespace, PANEL_NAMESPACE)
  assert.equal(service.typertRemote.service, service)
  const binding = service.typertRemote
  assert.equal(bindPanelService(service).typertRemote, binding, '幂等：第二次不许换掉已有绑定')
  assert.equal(Object.keys(service).join(','), surface, '绑定不可枚举')

  assert.throws(() => bindPanelService(null), TypeError)
  assert.throws(() => bindPanelService('not-an-object'), TypeError)
})

test('normalizeConfig / resolveDshHome：默认值与夹取范围（与扫描窗口一致）', () => {
  const defaults = { retentionMonths: 3, refreshSeconds: 120, includeSubagentSessions: true }
  assert.deepEqual(normalizeConfig(), defaults)
  assert.deepEqual(normalizeConfig({}), defaults)
  assert.equal(normalizeConfig({ retentionMonths: 0 }).retentionMonths, 1)
  assert.equal(normalizeConfig({ retentionMonths: 100 }).retentionMonths, 3)
  assert.equal(normalizeConfig({ retentionMonths: 'abc' }).retentionMonths, 3)
  assert.equal(normalizeConfig({ refreshSeconds: 1 }).refreshSeconds, 10, '刷新间隔下限 10 秒')
  assert.equal(normalizeConfig({ refreshSeconds: 999_999 }).refreshSeconds, 86_400)
  assert.equal(normalizeConfig({ includeSubagentSessions: false }).includeSubagentSessions, false)
  assert.equal(normalizeConfig({ includeSubagentSessions: 'no' }).includeSubagentSessions, true, '只有明确的 false 才关')

  assert.equal(resolveDshHome({ DSH_HOME: '  D:/tmp/home  ' }), 'D:/tmp/home', '环境变量优先并去空白')
  assert.equal(resolveDshHome({}), join(homedir(), '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), join(homedir(), '.dsh'))
  assert.equal(resolveDshHome(), home, '本文件里 DSH_HOME 必须指向临时目录（不许扫真实家目录）')
})
