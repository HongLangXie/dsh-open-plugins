/**
 * `client.js` — the file-preview-header entry, and the hard rule that grew out of
 * this plugin's 0.1.6: **no settings row**.
 *
 * Two failure modes are invisible in production and are what this file exists for:
 *
 *  1. the client's remote descriptors must correspond one to one with the host's
 *     `remoteInvocations()`. Get that wrong and the button still appears -- the
 *     click just does nothing (or answers "unknown error").
 *  2. nothing may be registered into the settings list (`settings.section`). The
 *     settings page was removed on purpose: a missing program is reported by the
 *     conversion failure itself, so a settings row would be a second, weaker copy
 *     of that message plus one useless line in the list.
 *
 * No browser and no dependencies: stubs provide `window.__ModuleLoader__` and
 * `ctx`; one `apply()` call yields the real client descriptors, which are then
 * compared field by field with the host's. The `ctx.slots` stub is a **trap**: any
 * attempt to register a slot is recorded and fails the assertions below.
 *
 * Run: node --test test/client.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { REMOTE_METHODS, REMOTE_NAMESPACE, REMOTE_PACKAGE, remoteInvocations } from '../src/remote.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const CLIENT_SOURCE = await readFile(path.join(pluginDir, 'client.js'), 'utf8')
const PACKAGE = JSON.parse(await readFile(path.join(pluginDir, 'package.json'), 'utf8'))
const PATCH = await readFile(path.join(pluginDir, 'cordis.patch.yml'), 'utf8')

/**
 * Evaluate client.js once and run `apply`, collecting what it did.
 * @param {{ service?: object, session?: object }} [options]
 */
function bootstrap(options = {}) {
  const loads = []
  const slots = []
  const injected = []
  let mounted = null

  const fakeWindow = { __ModuleLoader__: { load: (config) => loads.push(config) } }
  const fakeRequire = (name) => {
    throw new Error(`client.js 不该 require 任何东西（这半只用 DOM），却 require 了 ${name}`)
  }

  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'require', 'console', CLIENT_SOURCE)
  run(fakeWindow, fakeRequire, { log() {}, warn() {}, error() {} })

  const registration = loads[0]
  const exportsObject = registration.factory(fakeRequire)

  const ctx = {
    effect: (fn) => { fn() },
    inject: (keys, cb) => {
      injected.push(keys)
      if (!cb) return
      cb({
        remote: {
          ...(options.service ? { [REMOTE_NAMESPACE]: options.service } : {}),
          ...(options.session ? { session: options.session } : {}),
        },
      })
    },
    // A trap, not an API: the settings list must stay untouched.
    slots: {
      inject: (name, fn) => { slots.push({ kind: 'inject', name }); return fn() },
      register: (slotOptions) => { slots.push({ kind: 'register', options: slotOptions }); return () => {} },
    },
    remote: { $mount: async (contribution) => { mounted = contribution; return async () => {} } },
    // The real cordis context resolves sibling services lazily; `undefined` means
    // "that plugin is not installed" (an optional dependency, never a hard one).
    logger: { info() {} },
  }

  exportsObject.apply(ctx)

  return { registration, exportsObject, mounted, slots, injected }
}

test('client.js 的形态：惰性 CJS 工厂，零 require（这半只用 DOM，连 React 都不用）', () => {
  const { registration, exportsObject } = bootstrap()
  assert.ok(registration, '必须调用 window.__ModuleLoader__.load 登记工厂')
  assert.equal(registration.id, PACKAGE.name, 'id 必须是包名')
  assert.equal(typeof registration.factory, 'function')
  assert.equal(typeof exportsObject.apply, 'function')
  assert.deepEqual(exportsObject.inject, ['remote'], '只等 remote（槽位已不需要，也不许再要）')

  assert.ok(!/^\s*import\s/m.test(CLIENT_SOURCE), 'client.js 不许有 import 语句')
  assert.ok(!/^\s*export\s/m.test(CLIENT_SOURCE), 'client.js 不许有 export 语句')
  const requires = [...CLIENT_SOURCE.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2])
  assert.deepEqual(requires, [], '按钮与卡片都是原生 DOM，不许 require 任何东西')
})

test('两半的描述符**一一对应**（写错的话按钮会出现但点了没反应）', async () => {
  const { mounted } = bootstrap()
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.ok(mounted, '必须向 ctx.remote.$mount 提交贡献项')
  assert.equal(mounted.package, REMOTE_PACKAGE, '贡献项的包名要与宿主一致')

  const host = remoteInvocations()
  const client = mounted.descriptors
  assert.equal(client.length, host.length, '方法个数必须一致')

  const normalize = (list) => list.map((item) => ({
    id: item.id,
    service: item.service,
    namespace: item.namespace,
    method: item.method,
    params: item.parameters.map((parameter) => parameter.name),
  }))
  assert.deepEqual(normalize(client), normalize(host), '客户端的描述符必须与宿主 remoteInvocations() 完全对应')

  // 与 REMOTE_METHODS 这个单一来源也对一遍：改一处忘另一处，这里会红
  assert.deepEqual(normalize(host), REMOTE_METHODS.map((item) => ({
    id: `${REMOTE_PACKAGE}#${REMOTE_NAMESPACE}/${item.method}`,
    service: REMOTE_NAMESPACE,
    namespace: REMOTE_NAMESPACE,
    method: item.method,
    params: [...item.parameters],
  })))

  assert.equal(REMOTE_NAMESPACE, 'md-to-pdf')
  assert.equal(REMOTE_PACKAGE, PACKAGE.name)
  for (const descriptor of host) {
    assert.ok(descriptor.id.startsWith(`${REMOTE_PACKAGE}#${REMOTE_NAMESPACE}/`), `id 前缀不对：${descriptor.id}`)
    assert.equal(descriptor.result.mode, 'src-json', '宿主侧用 src-json')
  }
  for (const descriptor of client) {
    assert.equal(descriptor.result.mode, 'strict', '客户端侧 $mount 要求 strict')
    // strict codec 的形状由 typert 的类型定义逐字规定：必须有 create()。
    // 少写 create 的症状是整条入口只读降级（"result strict codec has no create() factory"）。
    assert.equal(typeof descriptor.result.create, 'function', 'strict codec 必须有 create() 工厂')
    assert.equal(typeof descriptor.result.create().parse, 'function', 'create() 要返回带 parse 的 schema')
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(typeof parameter.codec.create, 'function')
      assert.equal(typeof parameter.codec.create().parse, 'function')
    }
  }
})

test('远程服务只剩 convert：设置页那四个方法（status/save/probe/clearHistory）必须真的没了', async () => {
  const { mounted } = bootstrap()
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.deepEqual(mounted.descriptors.map((item) => item.method), ['convert'], '多回来的方法之一就是设置页在悄悄复活')
  assert.deepEqual(REMOTE_METHODS.map((item) => item.method), ['convert'])
})

test('不许再往设置里加任何东西：不碰 ctx.slots、不 import 槽位、源码里没有 settings.section', () => {
  const { slots, injected, exportsObject } = bootstrap()

  assert.deepEqual(slots, [], '设置列表里不许再出现 md-to-pdf 这一行（settings.section 一次都不许注册）')
  assert.ok(!exportsObject.inject.includes('slots'), '插件级 inject 不许再要 slots')
  assert.ok(!/settings\.section/.test(CLIENT_SOURCE), '源码里不许残留 settings.section')
  assert.deepEqual(injected, [['remote.' + REMOTE_NAMESPACE], ['remote.session']], 'apply 里只等 remote.md-to-pdf，并可选地取 remote.session')

  // 装配行还在（拆掉的是设置页，不是插件本身）
  assert.match(PATCH, new RegExp(`name:\\s*${PACKAGE.name}\\b`), 'cordis.patch.yml 里仍要有这个包的装配行')
})

test('包声明：客户端半边要被正确声明（否则界面根本不加载）', () => {
  assert.equal(PACKAGE.exports['./client'], './client.js', 'exports 必须暴露 ./client')
  assert.ok(PACKAGE.files.includes('client.js'), 'files 白名单里必须有 client.js')
  assert.ok(PACKAGE.files.includes('scripts'), '转换脚本必须在 files 白名单里，否则装出来的包缺它')
  assert.ok(PACKAGE.files.includes('src'), 'src 必须在白名单里')
  assert.equal(PACKAGE.dsh.client.platform, 'web')
  assert.equal(PACKAGE.version, '0.1.6')
})

test('包描述与设置页口径一致：不许再宣传一个不存在的设置页', () => {
  assert.ok(!/带设置页|设置页\]/.test(PACKAGE.description), `description 里不许再承诺"带设置页"：${PACKAGE.description}`)
  assert.match(PACKAGE.description, /无设置页/, '要明说没有设置页（目录表就是从这句生成的）')
  assert.equal(PACKAGE.description.includes('md_to_pdf'), true, '描述要点名工具名（目录表就是从这句生成的）')
})
