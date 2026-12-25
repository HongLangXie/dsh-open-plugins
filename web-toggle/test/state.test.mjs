/**
 * 开关账本与"按会话隐藏工具"的离线测试。
 *
 * 假 agent 的 `ctx.tools` 故意做成**会记账的替身**：restrict 收到的 deny 列表、guard 注册、
 * 以及撤销调用都要能断言——否则"点了没效果"这类问题只能靠真机才发现。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WEB_TOOLS, createToggleStore, defaultStateFile } from '../src/state.js'
import { applyRestriction, syncAgents } from '../src/restrict.js'

/** Windows 上临时目录可能刚写完还被占用，rm 会抛 EPERM；重试几次再放弃。 */
async function rmWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  // 最后一次仍失败就吞掉：清理失败不该让用例红（临时目录由系统回收）
}

/** 造一个"会记账"的 agent：restrict/guard 都记下来，撤销也能查。 */
function fakeAgent(id = 'session-1') {
  const calls = { restrict: [], guard: [], lifted: 0 }
  const agent = {
    id,
    ctx: {
      tools: {
        restrict(filter) {
          calls.restrict.push(filter)
          return () => { calls.lifted += 1 }
        },
        guard(fn) {
          calls.guard.push(fn)
          return () => {}
        },
      },
    },
  }
  return { agent, calls }
}

test('默认开着：没记录过的会话就是允许联网', () => {
  const store = createToggleStore()
  assert.equal(store.enabled('session-x'), true)
})

test('记下来就按记录走；空 sessionId 退回默认值', () => {
  const store = createToggleStore()
  store.set('session-x', false)
  assert.equal(store.enabled('session-x'), false)
  assert.equal(store.enabled(''), true)
})

test('落盘后能读回（重启后仍然记得）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'web-toggle-'))
  try {
    const file = join(dir, 'state.json')
    const first = createToggleStore({ file })
    first.set('session-a', false)
    first.set('session-b', true)
    await new Promise((resolve) => setTimeout(resolve, 50))

    const second = createToggleStore({ file })
    await second.load()
    assert.equal(second.enabled('session-a'), false)
    assert.equal(second.enabled('session-b'), true)
    const text = await readFile(file, 'utf8')
    assert.deepEqual(JSON.parse(text), { 'session-a': false, 'session-b': true })
  } finally {
    await rmWithRetry(dir)
  }
})

test('文件不存在时当作没有记录，不抛', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'web-toggle-'))
  try {
    const store = createToggleStore({ file: join(dir, 'missing.json') })
    await store.load()
    assert.equal(store.enabled('anything'), true)
  } finally {
    await rmWithRetry(dir)
  }
})

test('文件内容坏掉时按默认值处理，不抛', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'web-toggle-'))
  try {
    const file = join(dir, 'bad.json')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(file, 'not json at all{{{', 'utf8')
    const store = createToggleStore({ file })
    await store.load()
    assert.equal(store.enabled('session-a'), true)
  } finally {
    await rmWithRetry(dir)
  }
})

test('defaultStateFile：没有 DSH_HOME 时回落到 ~/.dsh（不许静默不落盘）', () => {
  assert.equal(defaultStateFile('C:/home'), join('C:/home', 'web-toggle', 'state.json'))
  const fallback = defaultStateFile(undefined, 'C:/users/x')
  assert.equal(fallback, join('C:/users/x', '.dsh', 'web-toggle', 'state.json'))
  assert.equal(defaultStateFile('', 'C:/users/x'), fallback, '空字符串等同于没给')
})

test('没有落盘路径时 set() 返回 false，且不许把自己报成"已保存"', () => {
  const store = createToggleStore({ file: undefined })
  assert.equal(store.set('s1', false), false)
  assert.equal(store.enabled('s1'), false, '内存里仍然生效')
  assert.equal(store.saved(), false, '没写盘就不许说写过了')
})

test('关掉联网：restrict 收到两个工具名，guard 也装了', () => {
  const { agent, calls } = fakeAgent()
  const installed = new Map()
  assert.equal(applyRestriction(agent, false, { installed }), 'applied')
  assert.deepEqual(calls.restrict, [{ deny: WEB_TOOLS }])
  assert.equal(calls.guard.length, 1)
  assert.equal(installed.size, 1)
})

test('guard 的拒绝理由对模型可见，且只拒联网工具', () => {
  const { agent, calls } = fakeAgent()
  applyRestriction(agent, false, { installed: new Map() })
  const guard = calls.guard[0]
  assert.match(String(guard({ name: 'web_search' })), /联网/)
  assert.match(String(guard({ name: 'web_fetch' })), /联网/)
  assert.equal(guard({ name: 'read' }), undefined)
})

test('重复关：不会叠加第二道限制', () => {
  const { agent, calls } = fakeAgent()
  const installed = new Map()
  applyRestriction(agent, false, { installed })
  assert.equal(applyRestriction(agent, false, { installed }), 'noop')
  assert.equal(calls.restrict.length, 1)
})

test('打开联网：调用撤销、并从账上摘掉', () => {
  const { agent, calls } = fakeAgent()
  const installed = new Map()
  applyRestriction(agent, false, { installed })
  assert.equal(applyRestriction(agent, true, { installed }), 'lifted')
  assert.equal(calls.lifted, 1)
  assert.equal(installed.size, 0)
})

test('本来就没关时打开：noop，不报错', () => {
  const { agent } = fakeAgent()
  assert.equal(applyRestriction(agent, true, { installed: new Map() }), 'noop')
})

test('agent 没有 tools 服务时返回 unavailable，不抛', () => {
  assert.equal(applyRestriction({ id: 'x', ctx: {} }, false, { installed: new Map() }), 'unavailable')
  assert.equal(applyRestriction(undefined, false, { installed: new Map() }), 'unavailable')
})

test('syncAgents：按账本对齐多个会话，返回计数', () => {
  const a = fakeAgent('a')
  const b = fakeAgent('b')
  const installed = new Map()
  // a 开着、b 关着 → 只有 b 需要装限制
  const result = syncAgents([a.agent, b.agent], (id) => id === 'a', { installed })
  assert.deepEqual(result, { applied: 1, lifted: 0 })
  assert.equal(a.calls.restrict.length, 0, 'a 开着 → 不动')
  assert.equal(b.calls.restrict.length, 1, 'b 关着 → 装限制')

  // 都打开 → b 的限制被撤销
  const second = syncAgents([a.agent, b.agent], () => true, { installed })
  assert.deepEqual(second, { applied: 0, lifted: 1 })
})

test('loadSync：同步读回，且不依赖 await（启动时抢在首个请求之前）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'web-toggle-sync-'))
  try {
    const file = join(dir, 'state.json')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(file, JSON.stringify({ 'session-sync': false }), 'utf8')
    const store = createToggleStore({ file })
    const count = store.loadSync()
    assert.equal(count, 1)
    assert.equal(store.enabled('session-sync'), false, '同步读完就立刻是关，不用等 tick')
    assert.equal(store.enabled('session-other'), true)
  } finally {
    await rmWithRetry(dir)
  }
})

test('loadSync：文件不存在时返回 0，不抛', () => {
  const store = createToggleStore({ file: join(tmpdir(), 'definitely-missing-web-toggle', 'x.json') })
  assert.equal(store.loadSync(), 0)
  assert.equal(store.enabled('any'), true)
})