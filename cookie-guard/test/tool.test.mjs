import assert from 'node:assert/strict'
import test from 'node:test'

import { VERSION, toolDefinition } from '../index.js'

/** 收集 schema 里出现的每一处 `type`（含嵌套 properties/items）。 */
function collectTypes(node, path, out) {
  if (node === null || typeof node !== 'object') return out
  if ('type' in node) out.push([`${path}.type`, node.type])
  for (const key of ['properties', 'items']) {
    const child = node[key]
    if (key === 'properties' && child && typeof child === 'object') {
      for (const [name, value] of Object.entries(child)) collectTypes(value, `${path}.properties.${name}`, out)
    } else if (key === 'items') {
      collectTypes(child, `${path}.items`, out)
    }
  }
  return out
}

test('output.schema 的 type 必须是单个字符串（宿主只收单 type，数组直接 UNSUPPORTED_SCHEMA）', () => {
  const tool = toolDefinition({ attached: true, reason: '', sweeps: 0, expired: 0, lastAt: null })
  const types = collectTypes(tool.output.schema, 'output.schema', [])
  assert.ok(types.length > 0, 'schema 里应当有 type')
  for (const [path, value] of types) {
    assert.equal(typeof value, 'string', `${path} 必须是单个 type 字符串，实际是 ${JSON.stringify(value)}`)
  }
})

test('required 里的字段都在 properties 里', () => {
  const tool = toolDefinition({ attached: true, reason: '', sweeps: 0, expired: 0, lastAt: null })
  const props = tool.output.schema.properties
  for (const name of tool.output.schema.required) {
    assert.ok(name in props, `required 字段 ${name} 不在 properties 里`)
  }
})

test('工具名与参数面固定', () => {
  const tool = toolDefinition({})
  assert.equal(tool.name, 'cookie_guard')
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, [])
  assert.equal(tool.parameters.additionalProperties, false)
})

test('execute 返回可 JSON 化的状态，且带齐 required 字段', async () => {
  const state = { attached: true, reason: '', sweeps: 2, expired: 5, lastAt: 1700000000000 }
  const tool = toolDefinition(state)
  const value = await tool.execute()
  assert.equal(value.plugin, 'cookie-guard')
  assert.equal(value.version, VERSION)
  for (const name of tool.output.schema.required) {
    assert.ok(name in value, `返回值缺 ${name}`)
  }
  assert.doesNotThrow(() => JSON.stringify(value))
})

test('render 挂上/没挂上都给一行话', () => {
  const up = toolDefinition({ attached: true, sweeps: 2, expired: 5 })
  const down = toolDefinition({ attached: false, reason: 'webServer.server 不可用', sweeps: 0, expired: 0 })
  const upText = up.output.render({}, { ...up, attached: true, version: VERSION, sweeps: 2, expired: 5 })[0].text
  const downText = down.output.render({}, { ...down, attached: false, version: VERSION, reason: 'webServer.server 不可用', sweeps: 0, expired: 0 })[0].text
  assert.match(upText, /已挂上/)
  assert.match(upText, /作废 5 条/)
  assert.match(downText, /未挂上/)
  assert.match(downText, /webServer\.server 不可用/)
})
