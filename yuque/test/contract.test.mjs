/**
 * Cross-file contract: the host half and the notes-tab client half are two
 * separate files that only work if their remote descriptors match field for
 * field. This drift never shows up in the individual unit tests - it shows up as
 * a tab that renders and then does nothing when clicked.
 *
 * The client half (`client.js`) is written separately, so the "built-in truth"
 * here is the table below: `panelInvocations()` and `createPanelService()` must
 * both agree with it. Whoever writes the client copies its descriptor list from
 * this table.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PANEL_METHODS, PANEL_PARAMETERS, createPanelService } from '../src/panel-service.js'
import { PANEL_NAMESPACE, PANEL_PACKAGE, bindPanelService, panelInvocations, registerPanel } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')

/** The contract, written out once by hand. Order is wire order. */
const PANEL_METHODS_TABLE = Object.freeze([
  { method: 'status', parameters: [] },
  { method: 'listDocs', parameters: ['namespace', 'q', 'limit', 'offset'] },
  { method: 'getDoc', parameters: ['namespace', 'id'] },
  { method: 'saveDoc', parameters: ['namespace', 'id', 'title', 'body', 'slug'] },
  { method: 'deleteDoc', parameters: ['namespace', 'id', 'confirm'] },
  { method: 'setToken', parameters: ['token'] },
])

test('contract: PANEL_METHODS equals the built-in table, in order', () => {
  assert.deepEqual([...PANEL_METHODS], PANEL_METHODS_TABLE.map((item) => item.method))
  assert.equal(PANEL_METHODS.length, 6)
})

test('contract: PANEL_PARAMETERS equals the built-in table, name for name', () => {
  assert.deepEqual(Object.keys(PANEL_PARAMETERS).sort(), PANEL_METHODS_TABLE.map((item) => item.method).sort())
  for (const { method, parameters } of PANEL_METHODS_TABLE) {
    assert.deepEqual([...PANEL_PARAMETERS[method]], parameters, `${method}: 参数名就是线上命名参数，不能漂移`)
  }
})

test('contract: every invocation descriptor is complete and matches the table', () => {
  const invocations = panelInvocations()
  assert.equal(invocations.length, PANEL_METHODS_TABLE.length)
  for (const [index, descriptor] of invocations.entries()) {
    const expected = PANEL_METHODS_TABLE[index]
    assert.equal(descriptor.id, `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${expected.method}`)
    assert.equal(descriptor.service, PANEL_NAMESPACE)
    assert.equal(descriptor.namespace, PANEL_NAMESPACE)
    assert.equal(descriptor.method, expected.method)
    assert.equal(descriptor.invocation.kind, 'direct')
    assert.equal(descriptor.result.mode, 'src-json')
    assert.deepEqual(descriptor.parameters.map((parameter) => parameter.name), expected.parameters)
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.wire, parameter.name)
      assert.equal(parameter.source, 'json')
      assert.equal(parameter.codec.mode, 'src-json')
    }
  }
})

test('contract: the service really exposes all six methods', () => {
  const service = createPanelService({ dshHome: 'C:/tmp/none' })
  for (const method of PANEL_METHODS) assert.equal(typeof service[method], 'function', `缺方法 ${method}`)
  assert.deepEqual(Object.keys(service).sort(), [...PANEL_METHODS].sort(), '不能多出没声明的远程方法')
})

test('contract: package.json declares the client half and ships every file', async () => {
  const pkg = JSON.parse(await readFile(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, PANEL_PACKAGE)
  assert.equal(pkg.name, 'dsh-plugin-yuque')
  assert.equal(pkg.version, '0.1.1')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.deepEqual(pkg.dsh?.client?.inject, ['@deepseek-ai/dsh-client-ui-slots'],
    '页签要挂到主界面，槽位注入先按这个写；槽位 key 待主会话确认')
  for (const entry of ['index.js', 'client.js', 'src', 'cordis.patch.yml', 'README.md']) {
    assert.ok(pkg.files.includes(entry), `files 里缺 ${entry}`)
  }
})

test('registerPanel: without a typert service it does nothing (no throw)', () => {
  let logged = false
  const ctx = {
    inject: (keys) => { assert.deepEqual(keys, ['typert']) },
    logger: { info: () => { logged = true } },
  }
  assert.doesNotThrow(() => registerPanel(ctx, { dshHome: 'C:/tmp/none' }))
  assert.equal(logged, false)
})

test('registerPanel: with typert it registers the package and provides remote.yuque', () => {
  const registered = []
  const provided = []
  const scope = {
    effect: (fn) => fn(),
    typert: { register: (contribution) => { registered.push(contribution); return () => {} } },
    reflect: { provide: (namespace, service) => provided.push({ namespace, service }) },
  }
  const ctx = {
    inject: (keys, cb) => { assert.deepEqual(keys, ['typert']); cb(scope) },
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
 * 0.2.x: a `typertRemote` binding that points back at the provided object and
 * names the same namespace. Without it every call fails with
 * `gateway/binding-invalid` **before** the method runs - the tab renders and the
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
  assert.throws(() => bindPanelService(null), TypeError)
})

test('contract: the plugin name and panel namespace are the plugin short name', () => {
  assert.equal(PANEL_NAMESPACE, 'yuque')
  assert.equal(PANEL_PACKAGE, `dsh-plugin-${PANEL_NAMESPACE}`)
})
