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
import { fileURLToPath } from 'node:url'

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

test('registerPanel: without a typert service it does nothing (no throw)', () => {
  let called = false
  const ctx = {
    inject: (keys) => { assert.deepEqual(keys, ['typert']) },
    logger: { info: () => { called = true } },
  }
  assert.doesNotThrow(() => registerPanel(ctx, { dshHome: 'C:/tmp/none' }))
  assert.equal(called, false)
})

test('registerPanel: with typert it registers the package and provides remote.github', () => {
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
