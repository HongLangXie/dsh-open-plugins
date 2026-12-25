/**
 * Cross-file contract: the host half (`index.js` / `src/panel-service.js`) and the
 * client half (`client.js`) are two files that only work together when their
 * remote descriptors match field for field.
 *
 * This drift never shows up in either half's own unit tests - it shows up as a tab
 * that renders and then does nothing when clicked. So the client's descriptors are
 * taken from the object it actually hands to `ctx.remote.$mount(REMOTE)` and
 * compared against `panelInvocations()` one field at a time.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { PANEL_METHODS, PANEL_PARAMETERS } from '../src/panel-service.js'
import { PANEL_NAMESPACE, PANEL_PACKAGE, panelInvocations } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')
const CLIENT_ENTRY = path.join(PLUGIN_ROOT, 'client.js')

/** The client only uses `createElement` before any click, so a tiny stand-in is enough. */
const fakeReact = () => ({ createElement: (type, props) => ({ type, props }), useState: (v) => [v, () => {}], useEffect: () => {}, useRef: (v) => ({ current: v }) })

const flush = async () => {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * Load `client.js` through a loader stub and run `apply()` against a context that
 * captures the contribution it publishes.
 */
async function clientContribution() {
  const captured = []
  const previous = globalThis.__ModuleLoader__
  globalThis.__ModuleLoader__ = { load: (entry) => captured.push(entry) }
  try {
    await import(`${pathToFileURL(CLIENT_ENTRY).href}?t=${Date.now()}`)
  } finally {
    globalThis.__ModuleLoader__ = previous
  }
  assert.equal(captured.length, 1, 'client.js must register exactly one CJS factory')
  assert.equal(captured[0].id, PANEL_PACKAGE, 'the module id is the package name')

  const exports = captured[0].factory((name) => {
    assert.equal(name, 'react', 'the client half may only require "react"')
    return fakeReact()
  })

  let mounted = null
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    inject: (keys) => { assert.ok(keys.includes(`remote.${PANEL_NAMESPACE}`)) },
    remote: { $mount: async (contribution) => { mounted = contribution; return () => {} } },
    slots: { inject: (key, cb) => cb(), register: () => () => {} },
  }
  exports.apply(ctx)
  await flush()
  assert.ok(mounted, 'apply() must publish descriptors with ctx.remote.$mount')
  return mounted
}

test('contract: client and host descriptors match field for field, in order', async () => {
  const client = await clientContribution()
  const host = panelInvocations()

  assert.equal(client.package, PANEL_PACKAGE)
  assert.equal(client.descriptors.length, host.length, `client declares ${client.descriptors.length}, host ${host.length}`)

  for (const [index, expected] of host.entries()) {
    const actual = client.descriptors[index]
    const label = expected.method
    assert.equal(actual.method, expected.method, `#${index}: wire order must match`)
    assert.equal(actual.id, expected.id, `${label}: id`)
    assert.equal(actual.service, PANEL_NAMESPACE, `${label}: service`)
    assert.equal(actual.namespace, PANEL_NAMESPACE, `${label}: namespace`)
    assert.equal(actual.invocation.kind, 'direct', `${label}: invocation kind`)
    assert.deepEqual(
      actual.parameters.map((parameter) => parameter.name),
      expected.parameters.map((parameter) => parameter.name),
      `${label}: parameter names are the named args on the wire`,
    )
    for (const [position, parameter] of actual.parameters.entries()) {
      assert.equal(parameter.wire, expected.parameters[position].wire, `${label}.${parameter.name}: wire`)
      assert.equal(parameter.source, 'json', `${label}.${parameter.name}: source`)
      // Strict codec with a `create()` factory: without it `$mount` fails with
      // "result strict codec has no create() factory" and every button is dead.
      assert.equal(parameter.codec.mode, 'strict', `${label}.${parameter.name}: codec mode`)
      assert.equal(typeof parameter.codec.create, 'function', `${label}.${parameter.name}: codec create()`)
      const runtime = parameter.codec.create()
      assert.equal(typeof runtime.parse, 'function', `${label}.${parameter.name}: parse()`)
      assert.deepEqual(runtime.parse({ a: 1 }), { a: 1 }, 'the codec is a pass-through')
    }
    assert.equal(actual.result.mode, 'strict', `${label}: result codec mode`)
    assert.equal(typeof actual.result.create, 'function', `${label}: result codec create()`)
    assert.equal(expected.result.mode, 'src-json', `${label}: the host keeps its own result codec`)
  }
})

test('contract: the client declares exactly the host methods and parameters', async () => {
  const client = await clientContribution()
  const byMethod = new Map(client.descriptors.map((descriptor) => [descriptor.method, descriptor]))
  assert.deepEqual([...byMethod.keys()].sort(), [...PANEL_METHODS].sort())
  for (const method of PANEL_METHODS) {
    assert.deepEqual(
      byMethod.get(method).parameters.map((parameter) => parameter.name),
      [...PANEL_PARAMETERS[method]],
      method,
    )
  }
  // `status` is the only zero-parameter method, and the page calls it with no
  // argument at all: the gateway compares the JS argument count with the descriptor.
  const zero = client.descriptors.filter((descriptor) => descriptor.parameters.length === 0)
  assert.deepEqual(zero.map((descriptor) => descriptor.method), ['status'])
})

test('contract: client.js is CJS, requires only react, and keeps the string-id rule', async () => {
  const text = await readFile(CLIENT_ENTRY, 'utf8')
  assert.ok(!/^\s*(?:import|export)\s/m.test(text), 'client.js must not use ESM statements')
  const specifiers = [...text.matchAll(/require\(\s*(['"])([^'"]+)\1\s*\)/g)].map((match) => match[2])
  // Comments may mention the seed as well, so compare the set: no other module
  // may ever appear here (a second one cannot resolve in the browser).
  assert.deepEqual([...new Set(specifiers)], ['react'], 'only the host-frozen React seed')
  assert.match(text, /const React = require\('react'\)/, 'React is the only module loaded')
  assert.match(text, /window\.__ModuleLoader__/, 'registered through the host loader')
  assert.match(text, /id: 'dsh-plugin-yuque'/)
  assert.match(text, /const NS = 'yuque'/)
  assert.match(text, /const PKG = 'dsh-plugin-yuque'/)
  assert.match(text, /const VIEW = 'conversation\.view'/, 'the tab lives in the conversation view row')
  assert.match(text, /NO_ARGUMENT_METHODS\.has\(method\) \? service\[method\]\(\) : service\[method\]\(args\)/)
  // The host's `text()` ignores a number, so a numeric document id would be read
  // as "create a new note". Every id crossing the wire is stringified.
  assert.match(text, /id: String\(/)
})
