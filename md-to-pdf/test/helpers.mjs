/**
 * Shared test helpers (not a test file itself -- `node --test` only picks up
 * `*.test.mjs`).
 */
import assert from 'node:assert/strict'

/**
 * Assert a value survives a JSON round trip unchanged.
 *
 * The host rejects a tool result that is not "lossless JSON", and the failure
 * mode is nasty: `JSON.stringify` silently drops a property whose value is
 * `undefined`, so the value no longer equals itself and the whole tool call
 * fails with `value is not lossless JSON` -- after the unit tests passed,
 * because they compared objects directly.
 *
 * `NaN` and `Infinity` are rejected for the same reason: they come back as
 * `null`. Optional fields must be `null` (or absent), never `undefined`.
 */
export function assertLossless(value, path = 'value') {
  const roundTripped = JSON.parse(JSON.stringify(value))
  assert.deepEqual(roundTripped, value, `${path} 不是无损 JSON（往返之后变了）`)
  visit(value, path)
  return true
}

function visit(node, at) {
  if (node === undefined) throw new assert.AssertionError({ message: `${at} 是 undefined（会被 JSON 丢掉）` })
  if (typeof node === 'number' && !Number.isFinite(node)) {
    throw new assert.AssertionError({ message: `${at} 是 ${node}（往返之后会变成 null）` })
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => visit(item, `${at}[${index}]`))
    return
  }
  if (node && typeof node === 'object') {
    for (const key of Object.keys(node)) {
      assert.ok(Object.hasOwn(node, key), `${at}.${key} 不可枚举`)
      visit(node[key], `${at}.${key}`)
    }
  }
}

/**
 * A cordis-like fake `ctx`.
 *
 * Accessing a service that was not declared throws, exactly as the real host
 * does (`cannot get property "X" without inject`) instead of returning
 * `undefined`. A plain object stub would be *more permissive* than the real
 * host, which is the classic way a green test suite still explodes on the first
 * real call (DSH 插件规范 第五节).
 */
export function cordisLikeCtx(services = {}) {
  const store = { ...services }
  const tools = []
  const known = new Set([...Object.keys(store), 'tools', 'effect', 'logger'])
  const target = {
    tools: { register: (definition) => { tools.push(definition); return () => {} } },
    // Real `ctx.inject(keys, cb)` runs the callback **only once every key is
    // ready**. A stub that always fires it would let a plugin that touches an
    // absent service pass here and explode in a profile without that service.
    inject: (keys, callback) => {
      const list = Array.isArray(keys) ? keys : [keys]
      if (list.every((key) => typeof key === 'string' && known.has(key)) && callback) callback(ctx)
    },
    effect: (fn) => { fn(); return () => {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  const ctx = new Proxy(target, {
    get(object, key) {
      if (key in object) return object[key]
      if (typeof key !== 'string') return undefined
      if (known.has(key)) return store[key]
      throw new Error(`cannot get property "${key}" without inject`)
    },
    has(object, key) {
      return key in object || known.has(key)
    },
  })
  return { ctx, tools, services: store }
}
