/**
 * 投影缓存读取的测试。
 *
 * 这个文件的主题只有一个：**坏数据不许让插件崩，也不许让计数失真**。
 * 所以每种情况都要断言"没抛"以及"problems 里到底记了几条"。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { summarizeSession } from '../index.js'

import {
  decodeSegment,
  entriesOfCatalog,
  findCatalog,
  normalizeSessionId,
  projcacheDirOf,
  readCatalogFor,
  readCatalogs,
  scanSessionDirs,
  sessionIdAliases,
  sessionIdOf,
  sessionsDirOf,
} from '../src/cache.js'

const makeHome = () => mkdtemp(path.join(tmpdir(), 'subagent-status-cache-'))

/** 往假的 projcache 里放一个会话文件（payload 是对象就序列化，是字符串就原样写）。 */
async function writeCache(home, name, payload) {
  await mkdir(projcacheDirOf(home), { recursive: true })
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  await writeFile(path.join(projcacheDirOf(home), name), text, 'utf8')
}

/** 本机实测的形状：`record.rows.subagentCatalog`；values 为 null 表示"只有 inheritedEventCount"。 */
function catalogDoc(values, { inherited = 0 } = {}) {
  return {
    version: 7,
    record: {
      rows: {
        subagentCatalog: {
          ver: 6,
          seq: 1105,
          val: { inheritedEventCount: inherited, ...(values ? { head: { values } } : {}) },
        },
        // 名字相近但**不该被读到**的两个键：读错了会把状态判得面目全非
        subagentTiming: { descriptorSeen: true, settledMs: 12, lastTurnCompleted: 3 },
        subagent: { childId: 'not-the-parent', label: '我是子会话自己的身份' },
      },
    },
  }
}

const catalogEntry = (over = {}) => ({
  version: 0,
  childId: '43c580aa-0000-4000-8000-000000000001',
  childCreatedAt: 1792548356515,
  mode: 'continuable',
  label: '台账里 subagent-cleanup 全部记录',
  ...over,
})

test('路径：投影缓存与会话根都在 DSH_HOME 下面', () => {
  const home = path.join(path.sep, 'fake-home')
  assert.equal(projcacheDirOf(home), path.join(home, 'storages', 'session_projcache', 'sessions'))
  assert.equal(sessionsDirOf(home), path.join(home, 'sessions'))
})

test('正常会话：条目字段映射正确，inheritedEventCount 保留，problems 为空', async () => {
  const home = await makeHome()
  try {
    await writeCache(home, '73bf8e61-0000-4000-8000-0000000000aa.json', catalogDoc([
      catalogEntry(),
      catalogEntry({ childId: 'b2', label: '第二条', mode: 'ephemeral', childCreatedAt: 1 }),
    ], { inherited: 7 }))

    const result = await readCatalogs(home)
    assert.equal(result.scanned, 1)
    assert.equal(result.skipped, 0)
    assert.deepEqual(result.problems, [])
    assert.equal(result.sessions.length, 1)
    assert.equal(result.sessions[0].sessionId, '73bf8e61-0000-4000-8000-0000000000aa')
    assert.equal(result.sessions[0].inheritedEventCount, 7)
    assert.deepEqual(result.sessions[0].entries, [
      { childId: '43c580aa-0000-4000-8000-000000000001', label: '台账里 subagent-cleanup 全部记录', mode: 'continuable', createdAt: 1792548356515 },
      { childId: 'b2', label: '第二条', mode: 'ephemeral', createdAt: 1 },
    ])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('val 只有 inheritedEventCount（没有 head）→ 没有条目，但**不算问题**', async () => {
  const home = await makeHome()
  try {
    await writeCache(home, 'aaaaaaaa-0000-4000-8000-000000000001.json', catalogDoc(null, { inherited: 3 }))
    const result = await readCatalogs(home)
    assert.equal(result.scanned, 1)
    assert.deepEqual(result.problems, [])
    assert.equal(result.sessions.length, 1)
    assert.deepEqual(result.sessions[0].entries, [])
    assert.equal(result.sessions[0].inheritedEventCount, 3)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('没有这个键 → 空条目、不算问题（绝大多数会话根本没有子智能体）', async () => {
  const home = await makeHome()
  try {
    await writeCache(home, 'bbbbbbbb-0000-4000-8000-000000000002.json', { version: 7, record: { rows: { title: '普通会话' } } })
    const result = await readCatalogs(home)
    assert.equal(result.scanned, 1)
    assert.deepEqual(result.problems, [])
    assert.deepEqual(result.sessions[0].entries, [])
    assert.equal(result.sessions[0].inheritedEventCount, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('坏 JSON：不抛、计入 problems，其它会话照旧读出来', async () => {
  const home = await makeHome()
  try {
    await writeCache(home, 'bad.json', '{ 这不是 JSON')
    await writeCache(home, 'cccccccc-0000-4000-8000-000000000003.json', catalogDoc([catalogEntry()]))

    const result = await readCatalogs(home)
    assert.equal(result.scanned, 2, '坏文件也算"尝试读过"')
    assert.equal(result.problems.length, 1)
    assert.equal(result.problems[0].file, 'bad.json')
    assert.match(result.problems[0].reason, /JSON/)
    assert.equal(result.sessions.length, 1, '好的那个还在')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('文件很大截断：超过上限就跳过并记一条 problem，不抛', async () => {
  const home = await makeHome()
  try {
    // 内容不重要：体积检查发生在读文件之前；上限取 2 KB，正常会话文件（~450 B）不会被误伤
    await writeCache(home, 'huge.json', JSON.stringify({ pad: 'x'.repeat(6000) }))
    await writeCache(home, 'dddddddd-0000-4000-8000-000000000004.json', catalogDoc([catalogEntry()]))

    const result = await readCatalogs(home, { maxBytes: 2048 })
    assert.equal(result.scanned, 2)
    assert.equal(result.problems.length, 1)
    assert.equal(result.problems[0].file, 'huge.json')
    assert.match(result.problems[0].reason, /太大/)
    assert.equal(result.sessions.length, 1, '超限的那个被跳过，别的照读')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('maxSessions 生效：只读前 N 个文件，剩下的报在 skipped 里', async () => {
  const home = await makeHome()
  try {
    for (const id of ['a1', 'a2', 'a3']) {
      await writeCache(home, `${id}.json`, catalogDoc([catalogEntry({ childId: `child-${id}` })]))
    }
    const result = await readCatalogs(home, { maxSessions: 2 })
    assert.equal(result.scanned, 2)
    assert.equal(result.skipped, 1)
    assert.equal(result.sessions.length, 2)

    const all = await readCatalogs(home)
    assert.equal(all.scanned, 3)
    assert.equal(all.skipped, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('目录不存在：不抛，scanned 0，problems 记一条', async () => {
  const home = await makeHome()
  try {
    const result = await readCatalogs(home)
    assert.equal(result.scanned, 0)
    assert.equal(result.skipped, 0)
    assert.deepEqual(result.sessions, [])
    assert.equal(result.problems.length, 1)
    assert.match(result.problems[0].reason, /不存在|读不到/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('catalog 在顶层（任务里给的示例形状）也能读到', async () => {
  const home = await makeHome()
  try {
    await writeCache(home, 'eeeeeeee-0000-4000-8000-000000000005.json', {
      subagentCatalog: { ver: 6, seq: 1105, val: { inheritedEventCount: 0, head: { values: [catalogEntry()] } } },
    })
    const result = await readCatalogs(home)
    assert.equal(result.problems.length, 0)
    assert.equal(result.sessions[0].entries.length, 1)
    assert.equal(result.sessions[0].entries[0].childId, '43c580aa-0000-4000-8000-000000000001')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('findCatalog：形状变了也能在有限深度里找到；找不到给 null，不抛', () => {
  const nested = { a: { b: { c: { subagentCatalog: { ver: 1, val: {} } } } } }
  assert.deepEqual(findCatalog(nested), { ver: 1, val: {} })
  assert.equal(findCatalog({ nothing: true }), null)
  assert.equal(findCatalog(null), null)
  assert.equal(findCatalog('字符串'), null)
})

test('entriesOfCatalog：坏条目跳过、好条目留下，字段类型兜住', () => {
  const entries = entriesOfCatalog({
    val: {
      head: {
        values: [
          null,
          'x',
          { childId: 'a' },
          { childId: 'b', label: 3, mode: null, childCreatedAt: '123' },
          { childId: 'c', label: 'ok', mode: 'continuable', childCreatedAt: null },
        ],
      },
    },
  })
  assert.deepEqual(entries, [
    { childId: 'a', label: '', mode: 'unknown', createdAt: null },
    { childId: 'b', label: '', mode: 'unknown', createdAt: 123 },
    { childId: 'c', label: 'ok', mode: 'continuable', createdAt: null },
  ])
  assert.deepEqual(entriesOfCatalog(null), [])
  assert.deepEqual(entriesOfCatalog({ val: { head: { values: '不是数组' } } }), [])
})

test('sessionIdOf：两种命名都归一成 UUID，别的名字原样保留', () => {
  const uuid = '73bf8e61-0000-4000-8000-0000000000aa'
  assert.equal(sessionIdOf(`${uuid}.json`), uuid)
  assert.equal(sessionIdOf(`session-${uuid}.json`), uuid, '老版本写作 session-<id>.json')
  assert.equal(sessionIdOf('not-a-uuid.json'), 'not-a-uuid')
  assert.equal(sessionIdOf('session-weird.json'), 'session-weird', '前缀后面不是 UUID 就别剥')
})

test('scanSessionDirs：只读目录名；编码过的名字也能按真名命中', async () => {
  const home = await makeHome()
  try {
    const root = sessionsDirOf(home)
    await mkdir(path.join(root, '--D-work--', 'child-1'), { recursive: true })
    await mkdir(path.join(root, '--D-work--', '~0041bc'), { recursive: true })
    await writeFile(path.join(root, '--D-work--', 'child-1', 'session.jsonl.zstd'), '不该被读到的内容')

    const result = await scanSessionDirs(home)
    assert.equal(result.ok, true)
    assert.equal(result.reason, null)
    assert.ok(result.ids.has('child-1'))
    assert.ok(result.ids.has('~0041bc'), '目录原名也在集合里')
    assert.ok(result.ids.has('Abc'), '解码后的真名也要能命中')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('scanSessionDirs：sessions 目录根本不存在 → ok:false（调用方据此判"不知道"，不是"失联"）', async () => {
  const home = await makeHome()
  try {
    const result = await scanSessionDirs(home)
    assert.equal(result.ok, false)
    assert.equal(result.ids.size, 0)
    assert.match(String(result.reason), /读不到会话目录/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('decodeSegment：~XXXX 还原，UUID 原样', () => {
  assert.equal(decodeSegment('~0041bc'), 'Abc')
  assert.equal(decodeSegment('73bf8e61-0000-4000-8000-0000000000aa'), '73bf8e61-0000-4000-8000-0000000000aa')
  assert.equal(decodeSegment('~00zz'), '~00zz', '不是合法十六进制就不动它')
  assert.equal(decodeSegment(''), '')
})

// ---------------------------------------------------------------------------
// readCatalogFor：**只读一个会话**（会话头部 chip 用）。与 readCatalogs 同一套解析，
// 但范围是一个文件，并且 sessionId 必须先过安全字符白名单（防目录穿越）。
// ---------------------------------------------------------------------------

test('readCatalogFor：只读一个会话（别的文件不参与），条目与 inheritedEventCount 都对', async () => {
  const home = await makeHome()
  try {
    await writeCache(home, 'target-session.json', catalogDoc([catalogEntry()], { inherited: 2 }))
    await writeCache(home, 'other-session.json', catalogDoc([catalogEntry({ childId: '不该出现' })]))

    const result = await readCatalogFor(home, 'target-session')
    assert.equal(result.ok, true)
    assert.equal(result.problem, null)
    assert.equal(result.sessionId, 'target-session')
    assert.equal(result.inheritedEventCount, 2)
    assert.deepEqual(result.entries, [{
      childId: '43c580aa-0000-4000-8000-000000000001',
      label: '台账里 subagent-cleanup 全部记录',
      mode: 'continuable',
      createdAt: 1792548356515,
    }], '只该有这个会话的条目（别的会话文件一个字节都不读）')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('readCatalogFor：老命名 session-<uuid>.json 也认（只认"归一到这个 id"的文件名）', async () => {
  const home = await makeHome()
  try {
    const uuid = '73bf8e61-0000-4000-8000-0000000000aa'
    await writeCache(home, `session-${uuid}.json`, catalogDoc([catalogEntry()], { inherited: 1 }))

    const legacy = await readCatalogFor(home, uuid)
    assert.equal(legacy.ok, true, '本机实测就有 68 个会话是这种老命名')
    assert.equal(legacy.problem, null)
    assert.equal(legacy.sessionId, uuid)
    assert.equal(legacy.inheritedEventCount, 1)
    assert.equal(legacy.entries.length, 1)

    // 反过来：`session-foo.json` 不属于会话 `foo`（前缀后面不是 UUID，不该被剥掉——与 sessionIdOf 同规则）
    await writeCache(home, 'session-foo.json', catalogDoc([catalogEntry({ childId: '别人的缓存' })]))
    const notMine = await readCatalogFor(home, 'foo')
    assert.equal(notMine.ok, false)
    assert.equal(notMine.problem, 'no-cache')
    assert.deepEqual(notMine.entries, [], '不许把别人的缓存当成这个会话的')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 两端归一的回归测试（**就是"chip 永远 no-cache、整枚不渲染"那个 bug**）：
// 客户端传的是 `session-<uuid>`，缓存文件名多是裸 `<uuid>.json`；以前拿带前缀的 id 去拼文件名，
// 永远找不到。现在请求 id 与文件名都先归一到裸 uuid 再比。
// ---------------------------------------------------------------------------

test('readCatalogFor：`session-<uuid>` 与 `<uuid>` 两种请求都命中同一份缓存，条目逐条相同', async () => {
  const home = await makeHome()
  try {
    const uuid = '3a08cfc2-3df8-486a-9d02-1c249ac5b9b9'
    // 本机投影缓存里最常见的形状：文件名是**裸 uuid**
    await writeCache(home, `${uuid}.json`, catalogDoc([
      catalogEntry(),
      catalogEntry({ childId: 'b2', label: '第二条', mode: 'ephemeral', childCreatedAt: 1 }),
      catalogEntry({ childId: 'b3', label: '第三条' }),
    ], { inherited: 5 }))

    const prefixed = await readCatalogFor(home, `session-${uuid}`)
    const bare = await readCatalogFor(home, uuid)

    for (const [label, result] of [['session-<uuid>', prefixed], ['<uuid>', bare]]) {
      assert.equal(result.ok, true, `${label} 必须读得到（会话头部 chip 传的就是带前缀那种）`)
      assert.equal(result.problem, null, `${label} 不许报 problem`)
      assert.equal(result.sessionId, uuid, `${label} 返回的 sessionId 必须是规范 id（裸 uuid）`)
      assert.equal(result.inheritedEventCount, 5)
      assert.equal(result.entries.length, 3)
    }
    assert.deepEqual(prefixed.entries, bare.entries, '两种写法必须命中同一份缓存、条目一模一样')
    assert.equal(prefixed.sessionId, bare.sessionId, '规范 id 不许一处带前缀一处不带')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('readCatalogFor：老命名文件 `session-<uuid>.json` 对两种请求都命中，返回的仍是裸 uuid', async () => {
  const home = await makeHome()
  try {
    const uuid = '73bf8e61-0000-4000-8000-0000000000aa'
    // 本机实测 74 个会话是这种老命名
    await writeCache(home, `session-${uuid}.json`, catalogDoc([catalogEntry()], { inherited: 2 }))

    for (const request of [`session-${uuid}`, uuid]) {
      const result = await readCatalogFor(home, request)
      assert.equal(result.ok, true, `请求 ${request} 必须命中老命名文件`)
      assert.equal(result.sessionId, uuid, `请求 ${request} 的规范 id 是裸 uuid（sessionIdOf() 口径）`)
      assert.equal(result.entries.length, 1)
      assert.equal(result.inheritedEventCount, 2)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('readCatalogFor：两种写法都没有文件才是 no-cache；返回的仍是归一后的 id', async () => {
  const home = await makeHome()
  try {
    const uuid = '99999999-0000-4000-8000-0000000000ff'
    for (const request of [`session-${uuid}`, uuid]) {
      const result = await readCatalogFor(home, request)
      assert.equal(result.ok, false)
      assert.equal(result.problem, 'no-cache', '两种文件名都试过、都不存在才叫 no-cache')
      assert.equal(result.sessionId, uuid, '没命中时给的也是归一后的规范 id，调用方不必自己再剥前缀')
      assert.deepEqual(result.entries, [])
    }

    // 只有**带前缀**的文件在时，裸 uuid 请求也必须命中（反过来同理，上面那条已覆盖）
    const other = '88888888-0000-4000-8000-0000000000ee'
    await writeCache(home, `session-${other}.json`, catalogDoc([catalogEntry()]))
    assert.equal((await readCatalogFor(home, other)).ok, true, '文件带前缀、请求不带前缀也要命中')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('normalizeSessionId / sessionIdAliases：只对裸 uuid 加前缀别名，`foo` 与 `session-foo` 不是一回事', () => {
  const uuid = '3a08cfc2-3df8-486a-9d02-1c249ac5b9b9'
  assert.equal(normalizeSessionId(`session-${uuid}`), uuid)
  assert.equal(normalizeSessionId(uuid), uuid)
  assert.equal(normalizeSessionId('  ' + uuid + '  '), uuid, '去空白')
  assert.equal(normalizeSessionId('session-foo'), 'session-foo', '前缀后面不是 UUID 就别剥')
  assert.equal(normalizeSessionId(null), '')
  assert.equal(normalizeSessionId(42), '')

  assert.deepEqual(sessionIdAliases(uuid), [uuid, `session-${uuid}`], '两种写法都要能比对目录名')
  assert.deepEqual(sessionIdAliases('foo'), ['foo'], '不许把 session-foo 当成 foo 的别名')
  assert.deepEqual(sessionIdAliases(`session-${uuid}`), [uuid, `session-${uuid}`], '入参两种写法给同一组别名')
  assert.deepEqual(sessionIdAliases(''), [], '空 id 没有别名')
})

test('readCatalogFor：没有 head 的会话 → ok:true 但空条目（"没有条目"不是"读不到"）', async () => {
  const home = await makeHome()
  try {
    await writeCache(home, 'no-head.json', catalogDoc(null, { inherited: 4 }))
    const result = await readCatalogFor(home, 'no-head')
    assert.equal(result.ok, true)
    assert.equal(result.problem, null)
    assert.deepEqual(result.entries, [])
    assert.equal(result.inheritedEventCount, 4)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('readCatalogFor：文件不存在 → ok:false, problem:"no-cache"（不是错误，条目为空）', async () => {
  const home = await makeHome()
  try {
    const result = await readCatalogFor(home, 'nothing-here')
    assert.equal(result.ok, false)
    assert.equal(result.problem, 'no-cache')
    assert.equal(result.sessionId, 'nothing-here')
    assert.deepEqual(result.entries, [])
    assert.equal(result.inheritedEventCount, 0)

    // 投影缓存目录整个不存在（还没被投影过）也是同一个问题码
    const bare = await readCatalogFor(path.join(home, 'no-such-home'), 'nothing-here')
    assert.equal(bare.ok, false)
    assert.equal(bare.problem, 'no-cache')
    assert.deepEqual(bare.entries, [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('readCatalogFor：坏 JSON → problem:"bad-json"，不抛', async () => {
  const home = await makeHome()
  try {
    await writeCache(home, 'broken.json', '{ 这不是 JSON')
    const result = await readCatalogFor(home, 'broken')
    assert.equal(result.ok, false)
    assert.equal(result.problem, 'bad-json')
    assert.deepEqual(result.entries, [])
    assert.equal(result.inheritedEventCount, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('readCatalogFor：不安全 sessionId → bad-session-id，且**不读目录外的文件**', async () => {
  const home = await makeHome()
  try {
    // 在投影缓存目录**外面**放一份"如果被穿越就会读到"的合法缓存
    const outside = path.join(projcacheDirOf(home), '..', 'escaped.json')
    await mkdir(path.dirname(outside), { recursive: true })
    await writeFile(outside, JSON.stringify(catalogDoc([catalogEntry({ childId: '穿越成功了' })])), 'utf8')

    for (const id of ['../escaped', '../etc/passwd', 'session-../etc/passwd', '..\\escaped', 'sub/', 'a/b', 'a b', 'x\u0000y', '', '   ']) {
      const result = await readCatalogFor(home, id)
      assert.equal(result.ok, false, `${JSON.stringify(id)} 必须被拒`)
      assert.equal(result.problem, 'bad-session-id', `${JSON.stringify(id)} 的问题码`)
      assert.deepEqual(result.entries, [], `${JSON.stringify(id)} 不许读到任何条目（穿越必须被挡住）`)
    }

    // 非字符串一律拒
    for (const junk of [null, undefined, 42, {}, ['../escaped']]) {
      assert.equal((await readCatalogFor(home, junk)).problem, 'bad-session-id')
    }

    // 合法字符（点 / 冒号 / 下划线 / 连字符）不会被误伤：只是这个会话还没有缓存
    assert.equal((await readCatalogFor(home, 'a.b:c_d-e')).problem, 'no-cache')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 端到端（`index.js` 的 `summarizeSession`，即 chip 实际调的那一端）：
// 请求 id `session-<uuid>`、缓存文件名 `session-<uuid>.json`、会话目录两种写法都出现过，
// 最终必须**都**读到同一份缓存，并把规范 id（裸 uuid）返回给面板。
// ---------------------------------------------------------------------------

test('summarizeSession 端到端：两种请求形式都 ok:true、同一个规范 id；目录两种写法都认', async () => {
  const home = await makeHome()
  try {
    const uuid = '3a08cfc2-3df8-486a-9d02-1c249ac5b9b9'
    const childBare = '43c580aa-0000-4000-8000-000000000001'
    const childPrefixed = '43c580aa-0000-4000-8000-000000000002'
    // 本机真实形状：文件名是 `session-<uuid>.json`
    await writeCache(home, `session-${uuid}.json`, catalogDoc([
      catalogEntry({ childId: childBare }),
      catalogEntry({ childId: childPrefixed, label: '目录带 session- 前缀' }),
    ]))
    // 会话目录：一个裸 uuid、一个带 `session-` 前缀（本机 397 个目录里 64 个带前缀）
    await mkdir(path.join(sessionsDirOf(home), '--workspace--', childBare), { recursive: true })
    await mkdir(path.join(sessionsDirOf(home), '--workspace--', `session-${childPrefixed}`), { recursive: true })

    const probed = []
    const ctx = { get: (key) => (key === 'agents' ? { get: (id) => { probed.push(id); return undefined } } : undefined) }

    for (const request of [`session-${uuid}`, uuid]) {
      const result = await summarizeSession({ dshHome: home, ctx }, request)
      assert.equal(result.ok, true, `请求 ${request} 必须读到缓存（以前带前缀时永远 no-cache）`)
      assert.equal(result.problem, null)
      assert.equal(result.sessionId, uuid, `请求 ${request} 返回的 sessionId 必须是规范 id`)
      assert.equal(result.counts.total, 2)
      assert.equal(result.dirsAvailable, true)
      assert.deepEqual([result.counts.finished, result.counts.lost], [2, 0],
        '两种目录写法都要认，否则带前缀的那个会被误判成失联')
    }
    assert.deepEqual([...new Set(probed)].sort(), [childBare, childPrefixed].sort(),
      'agents.get() 问的是子智能体 id（不是本会话 id）')

    // 真正没有缓存：语义不变（ok:false + no-cache，sessionId 仍是规范 id）
    const missing = await summarizeSession({ dshHome: home, ctx }, 'session-00000000-0000-4000-8000-000000000000')
    assert.equal(missing.ok, false)
    assert.equal(missing.problem, 'no-cache')
    assert.equal(missing.sessionId, '00000000-0000-4000-8000-000000000000')
    assert.equal(missing.counts.total, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
