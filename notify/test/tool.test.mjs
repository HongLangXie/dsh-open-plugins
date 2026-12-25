/**
 * Tests for src/tool.js — notify_send 工具定义与调用方会话/工作区自动带上。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerNotifyTool } from '../src/tool.js'

function setup({ rows = [], session = null } = {}) {
  let definition = null
  const ctx = {
    tools: { register(def) { definition = def; return () => {} } },
    get(name) {
      if (name === 'sessionController') return { list: async () => rows }
      return undefined
    },
  }
  const calls = []
  const store = { summary: () => ({ unread: 3 }) }
  const notify = (record) => { calls.push(record); return { item: { id: 'n-1' }, added: true } }
  const dispose = registerNotifyTool(ctx, { store, notify, logger: { warn() {} } })
  return { definition, calls, dispose, exec: { agent: { session } } }
}

test('工具定义：名字 notify_send、参数只收 title/text/source、输出 schema 无联合类型', () => {
  const s = setup()
  assert.equal(typeof s.dispose, 'function')
  assert.equal(s.definition.name, 'notify_send')
  assert.deepEqual(s.definition.parameters.required, ['title'])
  assert.deepEqual(Object.keys(s.definition.parameters.properties).sort(), ['source', 'text', 'title'])
  assert.equal(s.definition.parameters.additionalProperties, false)
  assert.equal(s.definition.output.schema.properties.ok.type, 'boolean')
  assert.equal(s.definition.output.schema.properties.unread.type, 'number')
  assert.equal(typeof s.definition.output.render, 'function')
})

test('execute：自动带上调用方会话 id、工作区与标题作为来源', async () => {
  const s = setup({
    rows: [{ sessionId: 'session-1', cwd: 'D:\\proj', projections: { values: { title: '会话标题' } } }],
    session: { id: 'session-1' },
  })
  const result = await s.definition.execute({ title: '要处理', text: '正文' }, s.exec)
  assert.deepEqual(result, { ok: true, id: 'n-1', unread: 3 })
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].title, '要处理')
  assert.equal(s.calls[0].text, '正文')
  assert.equal(s.calls[0].sessionId, 'session-1')
  assert.equal(s.calls[0].workspacePath, 'D:\\proj')
  assert.equal(s.calls[0].source, '会话标题')
})

test('execute：显式 source 优先；没有会话时 source 回落「会话」、sessionId 为 null', async () => {
  const s = setup()
  await s.definition.execute({ title: 'x', source: '定时任务' }, {})
  assert.equal(s.calls[0].source, '定时任务')
  assert.equal(s.calls[0].sessionId, null)
  assert.equal(s.calls[0].workspacePath, null)
  const s2 = setup()
  await s2.definition.execute({ title: 'y' }, {})
  assert.equal(s2.calls[0].source, '会话')
})

test('execute：title 为空直接抛错；render 给出人话', async () => {
  const s = setup()
  await assert.rejects(() => s.definition.execute({ title: '   ' }, {}), /title 不能为空/)
  const blocks = s.definition.output.render({ title: '标题' }, { id: 'n-1', unread: 2 })
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /已发送通知「标题」/)
  assert.match(blocks[0].text, /未读 2 条/)
})
