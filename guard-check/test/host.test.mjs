// host.js: the host-service adapter. Every case feeds a fake object; no network, no DSH host.
import assert from 'node:assert/strict'
import test from 'node:test'

import { service, listBundles, latestCompatible, applyUpdate, rollback, waitSessionIdle } from '../src/host.js'

test('service：没有 get → null；get 抛错 → null；正常返回服务', () => {
  assert.equal(service({}, 'pluginManager'), null)
  assert.equal(service(undefined, 'pluginManager'), null)
  assert.equal(service({ get() { throw new Error('boom') } }, 'pluginManager'), null)
  assert.equal(service({ get: () => null }, 'pluginManager'), null)
  const pm = { tag: 'pm' }
  assert.equal(service({ get: (key) => (key === 'pluginManager' ? pm : undefined) }, 'pluginManager'), pm)
})

test('listBundles：宿主没这个方法 → null；正常 → 按包名建 Map（跳过空名/坏行）', async () => {
  assert.equal(await listBundles(null), null)
  assert.equal(await listBundles({}), null)
  const map = await listBundles({
    async listBundles() {
      return [{ name: 'alpha', enabled: true }, null, { name: '' }, 'junk', { name: 'beta', enabled: false }]
    },
  })
  assert.ok(map instanceof Map)
  assert.deepEqual([...map.keys()], ['alpha', 'beta'])
  assert.equal(map.get('alpha').enabled, true)
  const empty = await listBundles({ async listBundles() { return 'not-an-array' } })
  assert.equal(empty.size, 0)
})

test('latestCompatible：没有 listVersions → unavailable；抛错 → refused 带原因', async () => {
  const unavailable = await latestCompatible({}, 'pkg')
  assert.equal(unavailable.status, 'unavailable')
  assert.match(unavailable.reason, /listVersions/)

  const thrown = await latestCompatible({ async listVersions() { throw new Error('ECONNRESET') } }, 'pkg')
  assert.equal(thrown.status, 'refused')
  assert.match(thrown.reason, /ECONNRESET/)
})

test('latestCompatible：宿主拒绝列出 → refused，原因来自宿主', async () => {
  const pm = { async listVersions() { return { status: 'refused', reason: '私有 registry 需要令牌' } } }
  const result = await latestCompatible(pm, 'pkg')
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /令牌/)
})

test('latestCompatible：跳过 incompatible 与 bundle:false，取第一条可用的', async () => {
  const versions = [
    { version: '3.0.0', incompatible: true, reason: '要更新的 DSH' },
    { version: '2.5.0', bundle: false },
    { version: '2.4.0' },
    { version: '2.3.0' },
  ]
  const pm = {
    async listVersions(name, _cursor, signal) {
      assert.equal(name, 'pkg')
      return { status: 'listed', registry: 'https://registry.example', versions, signal }
    },
  }
  const result = await latestCompatible(pm, 'pkg')
  assert.equal(result.status, 'ok')
  assert.equal(result.version, '2.4.0')
  assert.equal(result.registry, 'https://registry.example')
  assert.equal(result.versions, versions)
})

test('latestCompatible：全不可用 → refused 且原因可读，版本清单原样带回', async () => {
  const versions = [{ version: '3.0.0', incompatible: true }, { version: '2.9.0', bundle: false }]
  const pm = { async listVersions() { return { status: 'listed', versions } } }
  const result = await latestCompatible(pm, 'pkg')
  assert.equal(result.status, 'refused')
  assert.match(result.reason, /可用/)
  assert.match(result.reason, /兼容/)
  assert.equal(result.versions.length, 2)
})

test('applyUpdate：成功 → ok:true 并带回 from/to/application', async () => {
  const pm = {
    async updateBundle(name, version) {
      assert.equal(name, 'pkg')
      assert.equal(version, '2.0.0')
      return { from: '1.0.0', to: '2.0.0', step: 'install', result: { changed: true, application: 'applied' } }
    },
  }
  const result = await applyUpdate(pm, 'pkg', '2.0.0')
  assert.equal(result.ok, true)
  assert.equal(result.from, '1.0.0')
  assert.equal(result.to, '2.0.0')
  assert.equal(result.step, 'install')
  assert.equal(result.application, 'applied')
  assert.equal(result.error, null)
})

test('applyUpdate：application:failed → ok:false 且 error 非空', async () => {
  const pm = {
    async updateBundle() {
      return { result: { changed: false, application: 'failed', error: { message: 'pnpm exited 1' } } }
    },
  }
  const result = await applyUpdate(pm, 'pkg', '2.0.0')
  assert.equal(result.ok, false)
  assert.equal(result.error, 'pnpm exited 1')
  assert.equal(result.application, 'failed')
})

test('applyUpdate：抛异常 → ok:false，不让异常冒出去', async () => {
  const pm = { async updateBundle() { throw new Error('EACCES') } }
  const result = await applyUpdate(pm, 'pkg', '2.0.0')
  assert.equal(result.ok, false)
  assert.match(result.error, /EACCES/)

  const missing = await applyUpdate({}, 'pkg', '2.0.0')
  assert.equal(missing.ok, false)
  assert.match(missing.error, /updateBundle/)
})

test('rollback：先 removeBundle 再 installBundle(name@from)，带 saveExact 与 enabled', async () => {
  const order = []
  const pm = {
    async removeBundle(name) {
      order.push(`remove:${name}`)
    },
    async installBundle(spec, options) {
      order.push(`install:${spec}`)
      order.push(options)
      return { changed: true, application: 'applied' }
    },
  }
  const result = await rollback(pm, 'pkg', '1.0.4', false)
  assert.equal(result.ok, true)
  assert.equal(result.error, null)
  assert.deepEqual(order, ['remove:pkg', 'install:pkg@1.0.4', { saveExact: true, enabled: false }])
})

test('rollback：装回失败 / 缺方法都给明确错误', async () => {
  const pm = {
    async removeBundle() {},
    async installBundle() { return { changed: false, application: 'failed', error: { message: '版本不存在' } } },
  }
  const failed = await rollback(pm, 'pkg', '1.0.4')
  assert.equal(failed.ok, false)
  assert.match(failed.error, /版本不存在/)

  const missing = await rollback({}, 'pkg', '1.0.4')
  assert.equal(missing.ok, false)
  assert.match(missing.error, /removeBundle \/ installBundle/)
  const half = await rollback({ async removeBundle() {} }, 'pkg', '1.0.4')
  assert.equal(half.ok, false)
  assert.match(half.error, /removeBundle \/ installBundle/)
})

test('waitSessionIdle：有 wait 就用 wait，reason 决定 idle', async () => {
  const seen = []
  const idle = { async wait(input) { seen.push(input); return { reason: 'idle' } } }
  assert.deepEqual(await waitSessionIdle(idle, 's1', 1234), { idle: true, reason: 'idle' })
  assert.deepEqual(seen, [{ sessionId: 's1', timeoutMs: 1234 }])

  const inputRequired = { async wait() { return { reason: 'input-required' } } }
  assert.deepEqual(await waitSessionIdle(inputRequired, 's1', 10), { idle: true, reason: 'input-required' })

  const timedOut = { async wait() { return { reason: 'timeout' } } }
  assert.deepEqual(await waitSessionIdle(timedOut, 's1', 10), { idle: false, reason: 'timeout' })

  const noReason = { async wait() { return {} } }
  assert.deepEqual(await waitSessionIdle(noReason, 's1', 10), { idle: false, reason: 'timeout' })
})

test('waitSessionIdle：wait 抛错 → idle:false 且原因可读', async () => {
  const controller = { async wait() { throw new Error('会话不存在') } }
  const result = await waitSessionIdle(controller, 's1', 10)
  assert.equal(result.idle, false)
  assert.match(result.reason, /wait 失败/)
  assert.match(result.reason, /会话不存在/)
})

test('waitSessionIdle：没有 wait 时轮询 list，直到 running:false（0 间隔，不真等）', async () => {
  let calls = 0
  const controller = {
    async list() {
      calls += 1
      return [{ sessionId: 'other', running: true }, { sessionId: 's1', running: calls < 3 }]
    },
  }
  const result = await waitSessionIdle(controller, 's1', 2000, { pollMs: 0 })
  assert.deepEqual(result, { idle: true, reason: 'idle' })
  assert.equal(calls, 3)
})

test('waitSessionIdle：无会话 / 无 list / 一直跑 → 明确原因', async () => {
  assert.deepEqual(await waitSessionIdle(null, 's1', 10), { idle: false, reason: 'no-session' })
  assert.deepEqual(await waitSessionIdle({}, 's1', 10, { pollMs: 0 }), { idle: false, reason: 'no-list' })

  const alwaysRunning = { async list() { return [{ sessionId: 's1', running: true }] } }
  const result = await waitSessionIdle(alwaysRunning, 's1', 20, { pollMs: 0 })
  assert.deepEqual(result, { idle: false, reason: 'timeout' })
})

test('waitSessionIdle：必须把 signal 作为第二个实参传给宿主 wait（漏了会抛 throwIfAborted）', async () => {
  const seen = []
  const controller = {
    async wait(request, signal) {
      seen.push({ request, signal })
      // 宿主的真实写法就是 signal.throwIfAborted()；没给 signal 时这里会抛
      signal.throwIfAborted()
      return { reason: 'idle' }
    },
  }
  const result = await waitSessionIdle(controller, 's1', 5_000)
  assert.equal(result.idle, true)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].request.sessionId, 's1')
  assert.equal(seen[0].request.timeoutMs, 5_000)
  assert.ok(seen[0].signal, 'wait 的第二个实参不能是 undefined')
})
