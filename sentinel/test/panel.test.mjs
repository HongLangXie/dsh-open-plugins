/**
 * Settings page, host half (`src/panel.js`) tests.
 *
 * Three things are pinned here, because each of them fails silently otherwise:
 *   1. the read-only list really gets data and really truncates (with an exact remainder count);
 *   2. "clear" runs **the existing `sentinel_clear` backend logic** — proven by comparing the two
 *      paths' wording against each other, with an injected fake ledger;
 *   3. an empty ledger, a corrupt journal file, or a throwing ledger produces a normal envelope
 *      instead of an exception (a watching plugin must never take the host down).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  MAX_ITEMS,
  PANEL_NAMESPACE,
  PANEL_PACKAGE,
  bindPanelService,
  clampLimit,
  createPanelService,
  panelInvocations,
  registerPanel,
} from '../src/panel.js'
import { createJournal, journalFile } from '../src/journal.js'
import { clearLedger, registerTools } from '../src/tools.js'

const makeIncident = (over = {}) => ({
  at: '2026-10-19T02:00:00.000Z',
  kind: 'turn-open-while-idle',
  severity: 'high',
  sessionId: 'session-abcdef123456',
  turn: 1,
  detail: '状态回到 idle，但回合 1 没有 turn/end',
  ...over,
})

/** Fake ledger with the same list/clear contract as `createJournal()`; records every call. */
function fakeJournal(items = []) {
  const rows = [...items]
  const calls = { list: [], clear: 0 }
  return {
    calls,
    rows,
    async list(options) {
      calls.list.push(options ?? {})
      const limit = Number(options?.limit) > 0 ? Number(options.limit) : rows.length
      return rows.slice(-limit).reverse() // newest first, same as the real journal
    },
    async clear() {
      calls.clear += 1
      rows.length = 0
    },
  }
}

/** cordis-like ctx: reaching for an undeclared service throws instead of returning undefined. */
function serviceCtx(services) {
  return new Proxy({}, {
    get(_target, key) {
      if (typeof key === 'symbol' || key === 'then') return undefined
      if (key in services) return services[key]
      throw new Error(`cannot get property "${String(key)}" without inject`)
    },
    has: (_target, key) => key in services,
  })
}

/** Minimal host ctx that captures what `registerPanel` registers. */
function makeHostCtx() {
  const state = { injectKeys: null, invocations: null, provided: null, effects: 0 }
  const scope = {
    effect: (fn) => { state.effects += 1; return fn() },
    typert: { register: (declaration) => { state.invocations = declaration; return () => {} } },
    reflect: { provide: (namespace, service) => { state.provided = { namespace, service } } },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    inject: (keys, callback) => { state.injectKeys = keys; callback(scope) },
  }
  return { ctx, state }
}

test('panelInvocations：只有两个方法（只读 status + 唯一写动作 clear），契约字段固定', () => {
  const invocations = panelInvocations()
  assert.deepEqual(invocations.map((item) => item.method), ['status', 'clear'])
  for (const descriptor of invocations) {
    assert.equal(descriptor.service, PANEL_NAMESPACE)
    assert.equal(descriptor.namespace, PANEL_NAMESPACE)
    assert.equal(descriptor.id, `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${descriptor.method}`)
    assert.equal(descriptor.result.mode, 'src-json', '宿主侧用 src-json')
    assert.deepEqual(descriptor.parameters.map((parameter) => parameter.name), ['request'])
    assert.equal(descriptor.parameters[0].codec.mode, 'src-json')
  }
})

test('status：清单真的拿得到数据，并按 limit 截断（truncated 精确、新的在前）', async () => {
  const items = Array.from({ length: 30 }, (_, index) => makeIncident({ turn: index + 1 }))
  const journal = fakeJournal(items)
  const service = createPanelService({
    dshHome: 'C:/fake/.dsh',
    journal,
    stats: () => ({ watching: 2, recorded: 3, total: 30, lastEventAt: '2026-10-19T02:00:00.000Z', stallMs: 180000 }),
  })

  const result = await service.status({ limit: 5 })
  assert.equal(result.ok, true)
  const value = result.value
  assert.equal(value.shown, 5)
  assert.equal(value.items.length, 5)
  assert.equal(value.total, 30)
  assert.equal(value.truncated, 25, '截断数必须是精确的剩余条数')
  assert.equal(value.items[0].turn, 30, '新的在前')
  assert.equal(value.items[4].turn, 26)
  assert.equal(value.limit, 5)
  assert.equal(value.maxItems, MAX_ITEMS)
  assert.equal(value.keep, MAX_ITEMS)
  assert.equal(value.unfinished, 30, '高严重度都算"真的没跑完"')
  assert.equal(value.journalFile, journalFile('C:/fake/.dsh'))
  assert.equal(value.stats.watching, 2)
  assert.equal(value.stats.lastEventAt, '2026-10-19T02:00:00.000Z')
  assert.equal(journal.calls.list.length, 1, '一次读全量再切页')
  assert.equal(journal.calls.list[0].limit, MAX_ITEMS)
  assert.equal(journal.calls.clear, 0, 'status 是只读的：不许碰账本')

  // Every field must survive a JSON round trip (the boundary rejects lossless-JSON violations).
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
  for (const item of value.items) {
    assert.deepEqual(Object.keys(item).sort(), ['at', 'detail', 'kind', 'sessionId', 'severity', 'turn'])
  }

  const fallback = await service.status()
  assert.equal(fallback.value.shown, 20, '不给 limit 时用默认一页')
  assert.equal(fallback.value.truncated, 10)
})

test('clampLimit：越界与非法页大小都收进 [1, MAX_ITEMS]', () => {
  assert.equal(clampLimit(undefined), 20)
  assert.equal(clampLimit(null), 20)
  assert.equal(clampLimit(0), 20)
  assert.equal(clampLimit(-3), 20)
  assert.equal(clampLimit('abc'), 20)
  assert.equal(clampLimit(NaN), 20)
  assert.equal(clampLimit('7'), 7)
  assert.equal(clampLimit(3.9), 3)
  assert.equal(clampLimit(9999), MAX_ITEMS)
})

test('clear：不确认就一条都不清；确认后清掉并立刻反映到清单上', async () => {
  const journal = fakeJournal([makeIncident(), makeIncident({ turn: 2, severity: 'medium' })])
  const service = createPanelService({ dshHome: 'C:/fake/.dsh', journal, stats: () => ({ total: 2 }) })

  const refused = await service.clear({})
  assert.equal(refused.ok, true)
  assert.equal(refused.value.cleared, false)
  assert.match(refused.value.message, /confirm: true/)
  assert.equal(journal.calls.clear, 0, '没确认就不许动账本')

  const done = await service.clear({ confirm: true })
  assert.equal(done.ok, true)
  assert.equal(done.value.cleared, true)
  assert.equal(journal.calls.clear, 1)

  const after = await service.status({ limit: 20 })
  assert.equal(after.value.total, 0, '清空后界面立刻是空的')
  assert.deepEqual(after.value.items, [])
  assert.equal(after.value.truncated, 0)
})

test('清空走的是既有 sentinel_clear 的后端逻辑：两条路的措辞与副作用一致', async () => {
  const viaPanelLedger = fakeJournal([makeIncident()])
  const viaToolLedger = fakeJournal([makeIncident()])
  const directLedger = fakeJournal([makeIncident()])
  const stats = () => ({ total: 1 })

  const service = createPanelService({ dshHome: 'C:/fake/.dsh', journal: viaPanelLedger, stats })

  const registered = []
  registerTools(serviceCtx({ tools: { register: (definition) => registered.push(definition) } }), {
    dshHome: 'C:/fake/.dsh',
    journal: viaToolLedger,
    stats,
    config: {},
  })
  const sentinelClear = registered.find((definition) => definition.name === 'sentinel_clear')
  assert.ok(sentinelClear, 'sentinel_clear 必须还在（设置页不许顶掉它）')

  // Refusal path: identical wording means identical implementation (no second copy of the gate).
  const toolRefused = await sentinelClear.execute({})
  const panelRefused = await service.clear({})
  assert.equal(panelRefused.value.message, toolRefused.summary)
  assert.equal(viaPanelLedger.calls.clear, 0)
  assert.equal(viaToolLedger.calls.clear, 0)

  // Apply path.
  const toolDone = await sentinelClear.execute({ confirm: true })
  const panelDone = await service.clear({ confirm: true })
  const direct = await clearLedger({ journal: directLedger, stats }, { confirm: true })
  assert.equal(panelDone.value.message, toolDone.summary)
  assert.equal(panelDone.value.message, direct.summary, '两边都必须等于 clearLedger() 那句话')
  assert.equal(viaPanelLedger.calls.clear, 1)
  assert.equal(viaToolLedger.calls.clear, 1)
  assert.equal(directLedger.calls.clear, 1)

  // The tool list still contains the read-only tool as well.
  assert.deepEqual(registered.map((definition) => definition.name), ['sentinel_status', 'sentinel_clear'])
})

test('空账本：status 返回空清单，不崩', async () => {
  const service = createPanelService({ dshHome: 'C:/fake/.dsh', journal: fakeJournal([]), stats: () => ({}) })
  const result = await service.status()
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.items, [])
  assert.equal(result.value.total, 0)
  assert.equal(result.value.truncated, 0)
  assert.equal(result.value.unfinished, 0)
  assert.equal(result.value.stats.watching, 0)
  assert.equal(result.value.stats.lastEventAt, null)
})

test('坏 JSON：真账本读到损坏文件时按空账本处理，设置页不崩', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'sentinel-panel-'))
  try {
    await mkdir(path.dirname(journalFile(home)), { recursive: true })
    await writeFile(journalFile(home), '{ 这不是 JSON', 'utf8')

    const journal = createJournal({ dshHome: home }) // the same ledger kind index.js wires up
    const service = createPanelService({ dshHome: home, journal, stats: () => ({}) })

    const result = await service.status({ limit: 5 })
    assert.equal(result.ok, true, '坏文件不能让设置页崩')
    assert.deepEqual(result.value.items, [])
    assert.equal(result.value.total, 0)

    const cleared = await service.clear({ confirm: true })
    assert.equal(cleared.value.cleared, true, '坏账本也清得掉')
    assert.equal(JSON.parse(await readFile(journalFile(home), 'utf8')).incidents.length, 0, '清完磁盘上是合法 JSON')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('账本读/写失败：返回错误信封，绝不把异常抛过界', async () => {
  const boom = { async list() { throw new Error('disk on fire') }, async clear() { throw new Error('disk on fire') } }
  const service = createPanelService({ dshHome: 'C:/fake/.dsh', journal: boom, stats: () => ({}) })

  const status = await service.status()
  assert.equal(status.ok, false)
  assert.equal(status.error.code, 'status-failed')
  assert.match(status.error.message, /disk on fire/)

  const cleared = await service.clear({ confirm: true })
  assert.equal(cleared.ok, false)
  assert.equal(cleared.error.code, 'clear-failed')
})

test('registerPanel：声明 typert 接口 + provide 服务；服务面只有 status 与 clear', async () => {
  const ledger = fakeJournal([makeIncident()])
  const { ctx, state } = makeHostCtx()
  registerPanel(ctx, { dshHome: 'C:/fake/.dsh', journal: ledger, stats: () => ({}) })

  assert.deepEqual(state.injectKeys, ['typert'], 'typert 是软依赖，走 ctx.inject')
  assert.equal(state.invocations.package, PANEL_PACKAGE)
  assert.equal(state.invocations.face, 'host')
  assert.equal(state.provided.namespace, PANEL_NAMESPACE)
  assert.deepEqual(Object.keys(state.provided.service).sort(), ['clear', 'status'], '除清空外不给任何会改动的动作')
  // The gateway refuses a Remote receiver without this binding, before the method runs.
  assertGatewayBinding(state.provided.service, PANEL_NAMESPACE, PANEL_NAMESPACE)

  // The page can read without ever touching the ledger's write path.
  await state.provided.service.status({ limit: 1 })
  assert.equal(ledger.calls.clear, 0)
})

/**
 * The minimum `@deepseek-ai/dsh-api-gateway` asks of a Remote receiver since DSH
 * 0.2.x (`validateBinding()` :1698 / `readBinding()` :1707, called before the
 * business method at :1194): a `typertRemote` binding that points back at the
 * provided object and names the same namespace. Without it every call fails with
 * `gateway/binding-invalid` **before** the method runs.
 */
function assertGatewayBinding(service, serviceKey, namespace) {
  const binding = service.typertRemote
  assert.ok(binding, '服务必须带 typertRemote 绑定（否则网关回 gateway/binding-invalid）')
  assert.equal(binding.service, service, 'binding.service 必须就是被提供的那个对象')
  assert.equal(binding.serviceKey, serviceKey)
  assert.equal(binding.namespace, namespace)
  assert.ok(Object.isFrozen(binding), '绑定必须是冻结的')
}

test('服务带上网关要求的 typertRemote 绑定（不然「清空账本」点了只会得到 binding-invalid）', () => {
  const service = createPanelService({ dshHome: 'C:/fake/.dsh', journal: fakeJournal([]), stats: () => ({}) })
  assert.equal(bindPanelService(service), service, '原地加绑定，返回同一个对象')
  assertGatewayBinding(service, PANEL_NAMESPACE, PANEL_NAMESPACE)
  // Idempotent: a second call must not replace the first binding.
  const binding = service.typertRemote
  assert.equal(bindPanelService(service).typertRemote, binding)
  assert.equal(Object.keys(service).sort().join(','), 'clear,status', '绑定不可枚举（不污染服务面）')
})

test('registerPanel：没有 Web 界面（typert 永远不来）时不许抛', () => {
  const bare = { logger: { info() {} }, inject: () => {} }
  assert.doesNotThrow(() => registerPanel(bare, { dshHome: 'C:/fake/.dsh', journal: fakeJournal([]), stats: () => ({}) }))
})
