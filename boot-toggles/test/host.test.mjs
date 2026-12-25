/**
 * boot-toggles 宿主半边测试。
 *
 * 守两件 2026-12-21 真机踩到的事：
 *   ① 路由必须走 `connection.fetch.register`（`/api/boot-toggles/...`），
 *      并且 `inject` 里要有 `connection` —— 之前 `inject = []` + `ctx.get('webServer')`
 *      在 apply 时拿到 undefined，静默 return，设置页 fetch 得到 404；
 *   ② 状态映射 / 开关调用 / 错误码按宿主 `BundleInfo` 与 `ChangeResult` 的契约来。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply, inject } from '../index.js'

function fakeManager(bundles) {
  const calls = []
  return {
    calls,
    async listBundles() {
      return bundles
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ name, enabled })
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
}

function harness({ manager, connection } = {}) {
  const routes = []
  const disposed = []
  let effectDisposer
  const ctx = {
    connection: connection ?? {
      fetch: {
        register(route) {
          routes.push(route)
          return async () => {
            disposed.push(route.path)
          }
        },
      },
    },
    get(key) {
      if (key === 'pluginManager') return manager
      if (key === 'connection') return ctx.connection
      return undefined
    },
    effect(fn) {
      effectDisposer = fn()
      return effectDisposer
    },
  }
  return { ctx, routes, disposed, dispose: () => effectDisposer?.() }
}

test('inject 声明 connection：apply 要等 connection 就绪，不能靠 apply 那一刻的 ctx.get 软取', () => {
  assert.deepEqual(inject, ['connection'])
})

test('apply 注册两条 /api 路由：GET state、POST set，都走 buffered fetch', () => {
  const manager = fakeManager([])
  const { ctx, routes } = harness({ manager })
  apply(ctx)

  assert.equal(routes.length, 2)
  const state = routes.find((route) => route.path === '/api/boot-toggles/state')
  const set = routes.find((route) => route.path === '/api/boot-toggles/set')
  assert.ok(state, '缺 GET /api/boot-toggles/state')
  assert.ok(set, '缺 POST /api/boot-toggles/set')
  assert.deepEqual(state.methods, ['GET'])
  assert.deepEqual(set.methods, ['POST'])
  assert.equal(state.requestBody, 'buffered')
  assert.equal(set.requestBody, 'buffered')
  assert.equal(typeof state.fetch, 'function')
  assert.equal(typeof set.fetch, 'function')
})

test('apply 优先读声明式 ctx.connection，不依赖 ctx.get("connection")', () => {
  const manager = fakeManager([])
  const { ctx, routes } = harness({ manager })
  ctx.get = (key) => (key === 'pluginManager' ? manager : undefined)
  apply(ctx)
  assert.equal(routes.length, 2, 'ctx.connection 在就必须注册成功')
})

test('没有 connection 时安静跳过（不抛）', () => {
  const ctx = { get: () => undefined, effect: () => {} }
  assert.doesNotThrow(() => apply(ctx))
})

test('GET state：宿主托管排最前，其余按短名排（不按启用状态排）', async () => {
  const manager = fakeManager([
    { name: 'dsh-plugin-z', enabled: true, description: 'Z', version: '3.0.0', installed: true },
    { name: 'dsh-plugin-b', enabled: false, description: 'B', version: '1.0.0', installed: true },
    { name: '@scope/dsh-plugin-a', enabled: false, description: 'A', version: '2.0.0', installed: true },
    { name: 'dsh-base', enabled: true, version: '0.1.0', readOnlyReason: 'management-required' },
  ])
  const { ctx, routes } = harness({ manager })
  apply(ctx)
  const state = routes.find((route) => route.path === '/api/boot-toggles/state')

  const res = await state.fetch(new Request('http://x/api/boot-toggles/state'))
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(
    body.bundles.map((row) => row.name),
    ['dsh-base', '@scope/dsh-plugin-a', 'dsh-plugin-b', 'dsh-plugin-z'],
    '启用的 dsh-plugin-z 不能跳到未启用的 a/b 前面',
  )
  assert.equal(body.bundles[0].locked, true)
  assert.equal(body.bundles[0].short, 'dsh-base')
  assert.equal(body.bundles[1].short, 'dsh-plugin-a')
  assert.equal(body.bundles[1].enabled, false)
  assert.equal(body.bundles[2].enabled, false)
  assert.equal(body.bundles[2].description, 'B')
  assert.equal(body.bundles[3].enabled, true)
})

test('POST set：调用 pluginManager.setBundleEnabled 并回传 application', async () => {
  const manager = fakeManager([])
  const { ctx, routes } = harness({ manager })
  apply(ctx)
  const set = routes.find((route) => route.path === '/api/boot-toggles/set')

  const res = await set.fetch(
    new Request('http://x/api/boot-toggles/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'dsh-plugin-b', enabled: true }),
    }),
  )
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.name, 'dsh-plugin-b')
  assert.equal(body.enabled, true)
  assert.equal(body.changed, true)
  assert.equal(body.application, 'applied')
  assert.deepEqual(manager.calls, [{ name: 'dsh-plugin-b', enabled: true }])
})

test('POST set：坏 JSON / 缺 name 回 400；manager 报错回 400；manager 不可用回 500', async () => {
  const manager = fakeManager([])
  const { ctx, routes } = harness({ manager })
  apply(ctx)
  const set = routes.find((route) => route.path === '/api/boot-toggles/set')

  const badJson = await set.fetch(new Request('http://x/api/boot-toggles/set', { method: 'POST', body: 'not json' }))
  assert.equal(badJson.status, 400)

  const noName = await set.fetch(
    new Request('http://x/api/boot-toggles/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    }),
  )
  assert.equal(noName.status, 400)

  manager.setBundleEnabled = async () => ({ error: { message: 'management-required' } })
  const refused = await set.fetch(
    new Request('http://x/api/boot-toggles/set', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'dsh-base', enabled: false }),
    }),
  )
  assert.equal(refused.status, 400)
  assert.equal((await refused.json()).error, 'management-required')

  const noManager = harness({ manager: undefined })
  apply(noManager.ctx)
  const state = noManager.routes.find((route) => route.path === '/api/boot-toggles/state')
  const down = await state.fetch(new Request('http://x/api/boot-toggles/state'))
  assert.equal(down.status, 500)
  assert.match((await down.json()).error, /pluginManager/)
})

test('卸载时两条路由的 disposer 都被调用', async () => {
  const manager = fakeManager([])
  const { ctx, disposed, dispose } = harness({ manager })
  apply(ctx)
  dispose()
  await Promise.resolve()
  assert.deepEqual(disposed.sort(), ['/api/boot-toggles/set', '/api/boot-toggles/state'])
})
