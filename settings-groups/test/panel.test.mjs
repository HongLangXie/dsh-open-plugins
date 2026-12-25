/**
 * 宿主半边 `src/panel.js` 的契约测试。
 *
 * 两件最容易出错、又最不容易被"真机上看一眼"发现的事，这里都钉死：
 *
 *   1. **typert 描述符**：客户端是按 `id / service / namespace / method / 参数名` 去找方法的，
 *      两边差一个字，页面能渲染、调用会静默没有数据（`client.js` 由主会话并行写，
 *      所以这里对**硬编码的契约字符串**断言，而不是对宿主导出的常量自比——常量自己漂了也测不出来）。
 *   2. **假 ctx 必须会抛错**：访问未声明的服务在真 cordis 上直接抛
 *      `cannot get property "X" without inject`，普通假对象不抛，测试就比真宿主宽松。
 *      见 `DSH 插件规范` 第五节「假 ctx 必须模拟 cordis 的 inject 规则」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  PANEL_NAMESPACE,
  PANEL_PACKAGE,
  bindPanelService,
  createPanelService,
  panelInvocations,
  registerPanel,
} from '../src/panel.js'

/**
 * 模拟 **cordis 的 inject 规则**：未声明的属性一律抛错，而不是返回 undefined。
 * 写法照 `test/panel-contract.test.mjs`（真机踩过的那条）。
 *
 * @param {Record<string, unknown>} services `ctx.get(键)` 能取到的服务
 * @param {Record<string, unknown>} extra 需要挂在 ctx 上的非服务成员（例如 inject 本身）
 */
function cordisLikeCtx(services = {}, extra = {}) {
  const allowed = new Set(['get', 'tools', 'logger', 'inject', 'on', 'effect', 'reflect', 'typert', 'config', ...Object.keys(extra)])
  const target = { get: (key) => services[key], ...extra }
  return new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(object, prop, receiver)
      if (prop === 'get') return object.get
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      return Reflect.get(object, prop, receiver)
    },
  })
}

/** 假 `pluginManager`：只实现本插件真正会用的那一个方法。 */
function fakePluginManager(bundles) {
  return {
    calls: 0,
    async listBundles() {
      this.calls += 1
      return bundles
    },
  }
}

/** 假 bundle：本机实测形状（自写插件 + 下载的开源插件各一条）。 */
const BUNDLES = [
  {
    name: 'dsh-plugin-jira',
    availability: 'profile',
    version: '0.1.5',
    source: 'link:D:\\repo\\plugins\\jira',
    rows: [{ rowId: 'jira', moduleName: 'dsh-plugin-jira', entryId: 'include:jira' }],
  },
  {
    name: 'dsh-better-sidebar',
    availability: 'profile',
    version: '0.28.0',
    source: 'dsh-better-sidebar@^0.28.0',
    rows: [{ rowId: 'better-sidebar', moduleName: 'dsh-better-sidebar', entryId: 'include:better-sidebar' }],
  },
  {
    name: '@deepseek-ai/dsh-base',
    availability: 'installation',
    version: '0.2.1-rc.2',
    rows: [{ rowId: 'tools', moduleName: '@deepseek-ai/dsh-tools', entryId: 'include:tools' }],
  },
  { name: '@deepseek-ai/dsh-subagent-codex', availability: 'missing', rows: [] },
]

/** 网关那边要的是普通 JSON：混一个 undefined 就会被判"有损输出"。 */
function assertLossless(value) {
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, '返回值必须能无损 JSON 往返（不许有 undefined / NaN / Date）')
}

/**
 * 造一个"会跑 `registerPanel`"的 ctx：`inject(['typert'], cb)` 立刻回调 scope，
 * scope 上带 `effect / typert.register / reflect.provide` 三个真接口的最简替身。
 */
function panelHarness({ services = {} } = {}) {
  const captured = { keys: null, invocations: null, provided: null }
  const scope = {
    effect: (fn) => fn(),
    typert: {
      register: (contribution) => {
        captured.invocations = contribution
        return () => {}
      },
    },
    reflect: {
      provide: (namespace, service) => {
        captured.provided = { namespace, service }
      },
    },
  }
  const ctx = cordisLikeCtx(services, {
    inject: (keys, callback) => {
      captured.keys = keys
      callback(scope)
    },
  })
  return { ctx, captured }
}

// ---------------------------------------------------------------------------
// ① 描述符：与客户端硬性契约一字不差
// ---------------------------------------------------------------------------

test('panelInvocations：只有一个 list，id/service/namespace/method/参数/codec 全是契约值', () => {
  const invocations = panelInvocations()
  assert.deepEqual(invocations.map((descriptor) => descriptor.method), ['list'], '客户端只 mount 这一个方法')

  const [list] = invocations
  assert.equal(list.id, 'dsh-plugin-settings-groups#settingsGroups/list')
  assert.equal(list.service, 'settingsGroups')
  assert.equal(list.namespace, 'settingsGroups')
  assert.equal(list.method, 'list')
  assert.deepEqual(list.invocation, { kind: 'direct' })

  assert.equal(list.parameters.length, 1)
  const [request] = list.parameters
  assert.equal(request.name, 'request')
  assert.equal(request.wire, 'request')
  assert.equal(request.source, 'json')
  assert.deepEqual(request.codec, { mode: 'src-json' })
  assert.deepEqual(list.result, { mode: 'src-json' })

  // 常量本身也要对上契约（客户端 client.js 里写的就是这两个字符串）
  assert.equal(PANEL_PACKAGE, 'dsh-plugin-settings-groups')
  assert.equal(PANEL_NAMESPACE, 'settingsGroups')
})

// ---------------------------------------------------------------------------
// ② 绑定：typertRemote 不可枚举，serviceKey / namespace 都是 settingsGroups
// ---------------------------------------------------------------------------

test('bindPanelService：原地加不可枚举的 typertRemote、幂等、不污染服务面', () => {
  const service = createPanelService({ ctx: cordisLikeCtx() })
  assert.deepEqual(Object.keys(service), ['list'], '除了 list 不许有别的业务方法（也就没有 save / status）')

  const surface = Object.keys(service).join(',')
  assert.equal(bindPanelService(service), service, '同一个对象返回（provide 收到的就是它）')

  const binding = service.typertRemote
  assert.ok(binding, '必须带 typertRemote，否则网关每次调用都回 gateway/binding-invalid')
  assert.equal(binding.service, service)
  assert.equal(binding.serviceKey, 'settingsGroups')
  assert.equal(binding.namespace, 'settingsGroups')
  assert.ok(Object.isFrozen(binding), '绑定必须冻结')

  assert.equal(bindPanelService(service).typertRemote, binding, '第二次调用不许换掉已有绑定')
  assert.equal(Object.keys(service).join(','), surface, '绑定必须不可枚举（不进服务面）')
  assert.deepEqual(Object.keys(service), ['list'])
  assert.throws(() => bindPanelService(null), TypeError)
})

test('registerPanel：provide 出去的服务带网关绑定，typert 注册项与描述符一致', () => {
  const { ctx, captured } = panelHarness({ services: { pluginManager: fakePluginManager(BUNDLES) } })
  registerPanel(ctx)

  assert.deepEqual(captured.keys, ['typert'], 'typert 是软依赖：没有 Web 界面时整块不注册')

  assert.equal(captured.invocations.package, 'dsh-plugin-settings-groups')
  assert.equal(captured.invocations.face, 'host')
  assert.deepEqual(captured.invocations.schemas, [])
  assert.deepEqual(captured.invocations.model.services, [])
  assert.deepEqual(captured.invocations.model.events, [])
  assert.deepEqual(captured.invocations.invocations.map((descriptor) => descriptor.method), ['list'])
  assert.equal(captured.invocations.invocations[0].id, 'dsh-plugin-settings-groups#settingsGroups/list')

  assert.equal(captured.provided.namespace, 'settingsGroups')
  const { service } = captured.provided
  assert.deepEqual(Object.keys(service), ['list'])
  assert.equal(service.typertRemote.namespace, 'settingsGroups')
  assert.equal(service.typertRemote.serviceKey, 'settingsGroups')
  assert.equal(service.typertRemote.service, service)
  assert.equal(typeof service.list, 'function', '绑过之后业务方法还在')
})

// ---------------------------------------------------------------------------
// ③ 没有 pluginManager：给诊断得出的 code，不许抛
// ---------------------------------------------------------------------------

test('没有 pluginManager 时 list 回 no-plugin-manager（软依赖：不进 inject、不读 ctx.pluginManager）', async () => {
  const ctx = cordisLikeCtx()
  // 先证明"这个假 ctx 真的会抛"：否则下面那条 no-plugin-manager 可能只是恰好没崩
  assert.throws(() => ctx.pluginManager, /cannot get property "pluginManager" without inject/)

  const result = await createPanelService({ ctx }).list({})
  assert.deepEqual(Object.keys(result).sort(), ['error', 'ok'])
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'no-plugin-manager')
  assert.equal(typeof result.error.message, 'string')
  assert.ok(result.error.message.length > 0, '错误消息要说人话，不能是空串')
  assertLossless(result)
})

test('pluginManager 在但没有 listBundles：同样回 no-plugin-manager，不炸', async () => {
  const ctx = cordisLikeCtx({ pluginManager: {} })
  const result = await createPanelService({ ctx }).list({})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'no-plugin-manager')
})

// ---------------------------------------------------------------------------
// ④ 有 pluginManager：信封 + RESULT 形状
// ---------------------------------------------------------------------------

test('有 pluginManager 时回 {ok:true,value}，entries / stats / generatedAt 形状符合契约', async () => {
  const pluginManager = fakePluginManager(BUNDLES)
  const ctx = cordisLikeCtx({ pluginManager })
  const result = await createPanelService({ ctx }).list({})

  assert.equal(result.ok, true)
  assert.equal(pluginManager.calls, 1, '每次调用都现算（不缓存，缓存只会引入过期问题）')

  const value = result.value
  assert.deepEqual(Object.keys(value).sort(), ['entries', 'generatedAt', 'stats'])
  assert.ok(Array.isArray(value.entries))
  assert.match(value.generatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'generatedAt 是 ISO 字符串')

  // missing 的那条不出现；其余三条各一条 entry
  assert.deepEqual(value.entries.map((entry) => entry.bundle).sort(), ['@deepseek-ai/dsh-base', 'dsh-better-sidebar', 'dsh-plugin-jira'])
  assert.deepEqual(value.entries.map((entry) => entry.kind).sort(), ['official', 'own', 'thirdparty'])
  for (const entry of value.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['bundle', 'keys', 'kind', 'source', 'version'])
    assert.ok(Array.isArray(entry.keys) && entry.keys.length > 0, '每条 entry 都要有候选键')
    assert.ok(['official', 'own', 'thirdparty', 'unknown'].includes(entry.kind))
    assert.ok(entry.version === null || typeof entry.version === 'string')
    assert.ok(entry.source === null || typeof entry.source === 'string')
  }

  assert.deepEqual(Object.keys(value.stats).sort(), ['bundles', 'official', 'own', 'thirdparty', 'unknown'])
  assert.deepEqual(value.stats, { official: 1, own: 1, thirdparty: 1, unknown: 0, bundles: 3 })

  // 整份东西要能无损 JSON：混 undefined 的话客户端只会看到"未知错误"
  assertLossless(result)
})

test('registerPanel 提供的那个服务也能直接 list（契约测试不只测游离对象）', async () => {
  const { ctx, captured } = panelHarness({ services: { pluginManager: fakePluginManager(BUNDLES) } })
  registerPanel(ctx)
  const result = await captured.provided.service.list({})
  assert.equal(result.ok, true)
  assert.equal(result.value.stats.bundles, 3)
})

// ---------------------------------------------------------------------------
// ⑤ 异常绝不穿过边界
// ---------------------------------------------------------------------------

test('listBundles 抛异常 → 包成 {ok:false, error:{code:"list-failed"}}，不透传异常', async () => {
  const ctx = cordisLikeCtx({
    pluginManager: {
      async listBundles() {
        throw new Error('boom: 账本读不出来')
      },
    },
  })
  const result = await createPanelService({ ctx }).list({})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'list-failed')
  assert.match(result.error.message, /boom: 账本读不出来/, '原始原因要带出来，否则没法诊断')
  assertLossless(result)
})

test('listBundles 返回非数组 → 同样是 list-failed（而不是悄悄当成空分类）', async () => {
  const ctx = cordisLikeCtx({ pluginManager: { async listBundles() { return { entries: [] } } } })
  const result = await createPanelService({ ctx }).list({})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'list-failed')
})

test('ctx.get 自己抛错时也被兜住（信封仍然完整）', async () => {
  const ctx = {
    get() {
      throw new Error('service store is broken')
    },
  }
  const result = await createPanelService({ ctx }).list({})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'list-failed')
  assert.match(result.error.message, /service store is broken/)
})
