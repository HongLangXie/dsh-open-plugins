/**
 * 面板服务绑定测试（`src/panel.js` 的 `bindPanelService`）。
 *
 * 这组断言锁的是 2026-12-03 真机踩到的坑：
 * 裸 `ctx.reflect.provide()` 的普通对象没有 `typertRemote` 绑定，
 * DSH 0.2.x 网关会在方法执行**之前**拒掉每一次调用，报
 * `gateway/binding-invalid: ... Service "sessionGc" has no visible typertRemote binding`。
 * 症状是"页面渲染正常、按钮都在，但所有数据都拿不到"——极难从界面反推。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { bindPanelService, createPanelService, PANEL_NAMESPACE, panelInvocations } from '../src/panel.js'

test('bindPanelService：挂上 typertRemote，service 指向对象自己', () => {
  const service = { status: async () => ({ ok: true }) }
  const bound = bindPanelService(service)
  assert.equal(bound, service, '返回同一个对象（不复制）')
  assert.ok(bound.typertRemote, '必须有 typertRemote')
  assert.equal(bound.typertRemote.service, service, 'service 必须指向对象自己')
  assert.equal(bound.typertRemote.serviceKey, PANEL_NAMESPACE)
  assert.equal(bound.typertRemote.namespace, PANEL_NAMESPACE)
})

test('bindPanelService：绑定不可枚举、不可改（不污染 JSON 序列化）', () => {
  const bound = bindPanelService({ status: async () => ({ ok: true }) })
  assert.equal(Object.keys(bound).includes('typertRemote'), false, '不可枚举')
  assert.equal(JSON.stringify(bound).includes('typertRemote'), false, '不进入 JSON')
  assert.throws(() => { bound.typertRemote = null }, TypeError, '不可写')
})

test('bindPanelService：重复调用是幂等的（HMR 重跑 apply 时不会换新绑定）', () => {
  const service = { status: async () => ({ ok: true }) }
  const once = bindPanelService(service)
  const twice = bindPanelService(once)
  assert.equal(twice, once)
  assert.equal(twice.typertRemote, once.typertRemote)
})

test('bindPanelService：可以指定别的命名空间', () => {
  const bound = bindPanelService({}, 'other')
  assert.equal(bound.typertRemote.serviceKey, 'other')
  assert.equal(bound.typertRemote.namespace, 'other')
})

test('bindPanelService：非对象直接拒绝（而不是静默产出半坏的东西）', () => {
  for (const bad of [null, undefined, 42, 'x']) {
    assert.throws(() => bindPanelService(bad), TypeError, `${String(bad)} 该被拒`)
  }
})

test('真实面板服务也能绑定，且方法仍然可用', async () => {
  const service = bindPanelService(createPanelService({ dshHome: process.cwd(), configDefaults: {}, ctx: null }))
  assert.equal(typeof service.typertRemote, 'object')
  assert.equal(service.typertRemote.service, service)
  // 方法还在（不因为挂绑定而丢）
  for (const method of ['status', 'listSessions', 'saveSettings', 'clean', 'purge', 'evidence']) {
    assert.equal(typeof service[method], 'function', `缺少方法 ${method}`)
  }
})

test('方法返回**裸值**，不是信封（否则网关会再包一层，页面拿到内层 {ok,value}）', async () => {
  // 真机事故（2026-12-03）：自己又包了一层信封 → 页面拿到的全是 undefined，
  // 表现为"档位按钮空、设置全是默认值、archiveSetReadable 假"。
  // 仓库约定：方法交裸值，信封由网关加（见 git-backup/src/panel.js 顶部）。
  const home = await mkdtemp(path.join(os.tmpdir(), 'session-gc-panel-'))
  try {
    await mkdir(path.join(home, 'sessions'), { recursive: true })
    const service = createPanelService({ dshHome: home, configDefaults: {}, ctx: null })

    const status = await service.status()
    assert.equal(status.ok, undefined, '不许带 ok 字段')
    assert.equal(status.value, undefined, '不许带 value 字段')
    // 真正的字段直接在顶层
    assert.ok(Array.isArray(status.tiers), 'tiers 应在顶层且是数组')
    assert.ok(status.settings, 'settings 应在顶层')

    const list = await service.listSessions({ archivedOnly: true })
    assert.equal(list.ok, undefined)
    assert.equal(list.value, undefined)
    assert.ok(Array.isArray(list.rows), 'rows 应在顶层')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('失败路径 throw 带 code 的 Error（不是返回 {ok:false}）', async () => {
  const service = createPanelService({ dshHome: process.cwd(), configDefaults: {}, ctx: null })
  await assert.rejects(
    () => service.purge({ batch: 'whatever', confirm: false }),
    (error) => {
      assert.equal(error.code, 'confirm-required')
      return true
    },
  )
})

test('evidence 找不到文件时也抛带 code 的错误', async () => {
  const service = createPanelService({ dshHome: process.cwd(), configDefaults: {}, ctx: null })
  await assert.rejects(
    () => service.evidence({ file: 'no-such-file.json' }),
    (error) => {
      assert.equal(error.code, 'not-found')
      return true
    },
  )
})

test('描述符与客户端 REMOTE 的 6 个方法一一对应', () => {
  const methods = panelInvocations().map((item) => item.method).sort()
  assert.deepEqual(methods, ['clean', 'evidence', 'listSessions', 'purge', 'saveSettings', 'status'])
  for (const item of panelInvocations()) {
    assert.equal(item.service, PANEL_NAMESPACE)
    assert.equal(item.namespace, PANEL_NAMESPACE)
    assert.equal(item.invocation.kind, 'direct')
  }
})
