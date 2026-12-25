/**
 * Cross-file contract: the host half (`index.js` / `src/panel-service.js`) and
 * the client half (`client.js`) are two separate files that only work if their
 * remote descriptors match field for field. This drift never shows up in the
 * individual unit tests - it shows up as a settings page that silently does
 * nothing when clicked.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { PANEL_METHODS, PANEL_PARAMETERS } from '../src/panel-service.js'
import { PANEL_NAMESPACE, PANEL_PACKAGE, bindPanelService, panelInvocations, registerPanel } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')

/** Pull `descriptor('name', ['a','b'])` calls out of client.js. */
async function clientDescriptors() {
  const text = await readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8')
  const pattern = /descriptor\(\s*'([^']+)'\s*,\s*\[([^\]]*)\]/g
  const found = []
  for (const match of text.matchAll(pattern)) {
    const parameters = match[2]
      .split(',')
      .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
    found.push({ method: match[1], parameters })
  }
  return found
}

test('contract: client and host descriptors match one for one', async () => {
  const client = await clientDescriptors()
  assert.equal(client.length, PANEL_METHODS.length, `client.js has ${client.length} descriptors, the host declares ${PANEL_METHODS.length}`)

  const host = panelInvocations()
  assert.deepEqual(
    host.map((descriptor) => descriptor.method).sort(),
    client.map((item) => item.method).sort(),
    'the method sets must be identical',
  )

  for (const item of client) {
    const counterpart = host.find((descriptor) => descriptor.method === item.method)
    assert.ok(counterpart, `host is missing ${item.method}`)
    assert.deepEqual(
      counterpart.parameters.map((parameter) => parameter.name),
      item.parameters,
      `${item.method}: parameter names must match (they are the named args on the wire)`,
    )
    assert.equal(counterpart.service, PANEL_NAMESPACE)
    assert.equal(counterpart.namespace, PANEL_NAMESPACE)
    assert.equal(counterpart.id, `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${item.method}`)
    for (const parameter of counterpart.parameters) {
      assert.equal(parameter.codec.mode, 'src-json')
      assert.equal(parameter.wire, parameter.name)
    }
    assert.equal(counterpart.result.mode, 'src-json')
  }
})

test('contract: client.js declares the same namespace and package as the host', async () => {
  const text = await readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8')
  assert.match(text, new RegExp(`const NS = '${PANEL_NAMESPACE}'`))
  assert.match(text, new RegExp(`const PKG = '${PANEL_PACKAGE}'`))
})

test('contract: the host declares every method the panel parameters table names', () => {
  assert.deepEqual(PANEL_METHODS.slice().sort(), Object.keys(PANEL_PARAMETERS).sort())
  const invocations = panelInvocations()
  assert.equal(invocations.length, 6)
  for (const descriptor of invocations) {
    assert.equal(descriptor.invocation.kind, 'direct')
    assert.ok(Array.isArray(descriptor.parameters))
  }
})

test('contract: the six methods the page needs are all there, with the right parameters', () => {
  const byMethod = new Map(panelInvocations().map((descriptor) => [descriptor.method, descriptor]))
  const expected = {
    status: [],
    saveAccount: ['username', 'password'],
    clearAccount: [],
    openLogin: [],
    checkLogin: [],
    restartBridgeHint: [],
  }
  assert.deepEqual([...byMethod.keys()].sort(), Object.keys(expected).sort())
  for (const [method, parameters] of Object.entries(expected)) {
    assert.deepEqual(byMethod.get(method).parameters.map((item) => item.name), parameters, method)
  }
})

/**
 * The gateway compares the JS argument count with the descriptor: a zero-parameter
 * method called as `service.status(undefined)` is rejected before it runs. That
 * rule only holds together if "zero parameters" really is zero, so both halves are
 * checked to declare no parameters for these.
 */
test('contract: zero-parameter methods stay zero on both halves', async () => {
  const zeroOnHost = panelInvocations().filter((descriptor) => descriptor.parameters.length === 0)
    .map((descriptor) => descriptor.method).sort()
  assert.deepEqual(zeroOnHost, ['checkLogin', 'clearAccount', 'openLogin', 'restartBridgeHint', 'status'])
  const client = await clientDescriptors()
  const zeroOnClient = client.filter((item) => item.parameters.length === 0).map((item) => item.method).sort()
  assert.deepEqual(zeroOnClient, zeroOnHost)
  // And the page must only call them with no argument at all.
  const text = await readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8')
  assert.match(text, /NO_ARGUMENT_METHODS\.has\(method\) \? service\[method\]\(\) : service\[method\]\(args\)/)
})

test('registerPanel: without a typert service it does nothing (no throw)', () => {
  let called = false
  const ctx = {
    inject: (keys) => { assert.deepEqual(keys, ['typert']) },
    logger: { info: () => { called = true } },
  }
  assert.doesNotThrow(() => registerPanel(ctx, { dshHome: 'C:/tmp/none' }))
  assert.equal(called, false)
})

test('registerPanel: with typert it registers the package and provides remote.youdao', () => {
  const registered = []
  const provided = []
  const scope = {
    effect: (fn) => fn(),
    typert: { register: (contribution) => { registered.push(contribution); return () => {} } },
    reflect: { provide: (namespace, service) => provided.push({ namespace, service }) },
  }
  const ctx = {
    inject: (keys, cb) => cb(scope),
    logger: { info: () => {} },
  }
  registerPanel(ctx, { dshHome: 'C:/tmp/none', configDefaults: {} })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].package, PANEL_PACKAGE)
  assert.equal(registered[0].face, 'host')
  assert.equal(registered[0].invocations.length, 6)
  assert.equal(provided.length, 1)
  assert.equal(provided[0].namespace, PANEL_NAMESPACE)
  for (const method of PANEL_METHODS) assert.equal(typeof provided[0].service[method], 'function')
  // The gateway refuses a Remote receiver without this binding, before the method runs.
  assertGatewayBinding(provided[0].service, PANEL_NAMESPACE, PANEL_NAMESPACE)
})

/**
 * The minimum `@deepseek-ai/dsh-api-gateway` asks of a Remote receiver since DSH
 * 0.2.x (`validateBinding()` :1698 / `readBinding()` :1707, called before the
 * business method at :1194): a `typertRemote` binding that points back at the
 * provided object and names the same namespace. Without it every call fails with
 * `gateway/binding-invalid` **before** the method runs - the page renders and the
 * button does nothing.
 */
function assertGatewayBinding(service, serviceKey, namespace) {
  const binding = service.typertRemote
  assert.ok(binding, 'the provided service must carry a typertRemote binding')
  assert.equal(binding.service, service, 'binding.service must be the provided object itself')
  assert.equal(binding.serviceKey, serviceKey)
  assert.equal(binding.namespace, namespace)
  assert.ok(Object.isFrozen(binding), 'the binding must be frozen')
}

test('bindPanelService: binds in place, idempotently, and stays out of the service surface', () => {
  const service = { status: () => {} }
  const methodsBefore = Object.keys(service).join(',')
  assert.equal(bindPanelService(service), service, 'same object back (provide() receives it)')
  assertGatewayBinding(service, PANEL_NAMESPACE, PANEL_NAMESPACE)
  const binding = service.typertRemote
  assert.equal(bindPanelService(service).typertRemote, binding, 'a second call must not replace the binding')
  assert.equal(Object.keys(service).join(','), methodsBefore, 'the binding is not enumerable')
  assert.throws(() => bindPanelService(null), TypeError, 'a non-object is a programming error, loudly')
})

/**
 * A React stand-in good enough for one synchronous render: `createElement` builds
 * a plain tree and the two hooks return their initial value. It is not React -
 * it is a check that the page **renders at all** without a host, which is the
 * failure mode a click-less settings page would otherwise hide until someone
 * opened it.
 */
function fakeReact() {
  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const useState = (initial) => [typeof initial === 'function' ? initial() : initial, () => {}]
  const useEffect = () => {}
  return { createElement, useState, useEffect, version: '18.0.0-fake' }
}

/** Every string in a rendered tree, flattened. */
function textsOf(node) {
  const out = []
  const walk = (item) => {
    if (typeof item === 'string') out.push(item)
    else if (Array.isArray(item)) item.forEach(walk)
    else if (item && typeof item === 'object') {
      walk(item.props)
      if (Array.isArray(item.children)) item.children.forEach(walk)
    }
  }
  walk(node)
  return out.join('\n')
}

test('client.js: 挂载后这一页真的能渲染，四个区块都在，且面板方法透传正确', async () => {
  const captured = []
  globalThis.__ModuleLoader__ = { load: (definition) => captured.push(definition) }
  try {
    await import(`${pathToFileURL(path.join(PLUGIN_ROOT, 'client.js')).href}?smoke=${Date.now()}`)
  } finally {
    delete globalThis.__ModuleLoader__
  }
  assert.equal(captured.length, 1, 'client.js 应当只注册一个 CJS 工厂')
  assert.equal(captured[0].id, PANEL_PACKAGE)

  const exports = captured[0].factory((name) => {
    assert.equal(name, 'react', '客户端半边只许 require("react")')
    return fakeReact()
  })
  assert.equal(typeof exports.apply, 'function')
  assert.deepEqual(exports.inject, ['slots', 'remote'])

  const calls = []
  let registered = null
  const service = {}
  for (const method of PANEL_METHODS) {
    // The page must call a zero-parameter method with **no argument at all**.
    service[method] = (...args) => {
      calls.push({ method, args })
      if (method === 'status') {
        return Promise.resolve({
          ok: true,
          value: {
            bridge: { reachable: true, port: 9777, extensionConnected: true },
            login: { loggedIn: true, username: 'me@example.com', checkedAt: '2026-10-21T09:00:00.000Z' },
            account: { username: 'me@example.com', hasPassword: true },
            settings: { bridgeEnabled: true },
          },
        })
      }
      return Promise.resolve({ ok: true, value: {} })
    }
  }
  const ctx = {
    effect: (fn) => fn(),
    inject: (keys, cb) => { if (keys[0] === `remote.${PANEL_NAMESPACE}`) cb({ remote: { [PANEL_NAMESPACE]: service } }) },
    remote: { $mount: () => Promise.resolve(() => {}) },
    slots: {
      inject: (name, cb) => { assert.equal(name, 'settings.section'); cb() },
      register: (options, component) => { registered = { options, component }; return () => {} },
    },
  }
  exports.apply(ctx)
  assert.ok(registered, '必须注册一个 settings.section 页面')
  assert.equal(registered.options.id, 'youdao')
  assert.equal(registered.options.label(), '有道云笔记')
  // Zero-argument calls made by the page itself (a click would do the same).
  await service.status()
  const rendered = registered.component({ panel: registered.options.inject().panel })
  const text = textsOf(rendered)
  assert.match(text, /有道云笔记/)
  assert.match(text, /打开登录窗口/)
  assert.match(text, /检测一下/)
  assert.match(text, /保存账号/)
  assert.match(text, /验证码\/扫码需要你本人完成/)
  // The initial render runs `status()` through the panel - with no arguments.
  const statusCall = calls.find((item) => item.method === 'status')
  assert.ok(statusCall)
  assert.equal(statusCall.args.length, 0, '无参方法必须零实参调用（网关按实参个数校验）')
})
