/**
 * 编排层的测试 —— 需求里那四条硬要求就在这里被守住：
 *   ① 每个会话只注入一次（记账保证，重启也不重复）；
 *   ② 注入的消息带 `message.id`（端到端捕获，不只测构造函数）；
 *   ③ 注入失败**不影响会话**（不抛、只记 warn）；
 *   ④ 有界（每次开机最多 cap 条、重试次数上限、检查只跑一次）。
 * 全部用假 agents / 假 deps，不起宿主、不起 git、不起 pnpm。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createLedger } from '../src/ledger.js'
import {
  createRunState,
  isCleanReport,
  isSubagentSession,
  normalizeSettings,
  resolveAgent,
  runCharterForSession,
  workspaceRootOf,
} from '../src/run.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'charter-run-'))

const quiet = { info() {}, warn() {} }
const cleanReport = () => ({ root: '/ws', violations: [], unchecked: [], facts: ['工作区根 3/3 项在白名单'] })
/** 一份**有真违规**的报告：注入路径的测试用它，否则 2026-11-02 起"合格=静默"会把注入挡住。 */
const dirtyReport = () => ({ root: '/ws', violations: [{ check: 'git 分支', detail: 'wt-x 不止 master/work：task/x' }], unchecked: [], facts: [] })
const sessionOf = (id) => ({ id, header: { cwd: '/ws' } })

/** 一个只会收集消息的假 Agent。 */
function recordingAgents() {
  const sent = []
  return {
    sent,
    service: { get: (id) => ({ id, status: 'running', followup: (message) => sent.push(message) }) },
  }
}

/** 记账替身（可设定"读/写会炸"）。 */
function fakeLedger({ broken = false } = {}) {
  const marks = []
  const seen = new Set()
  return {
    marks,
    seen,
    async has(id) {
      if (broken) throw new Error('ledger broken')
      return seen.has(id)
    },
    async mark(id, entry) {
      if (broken) throw new Error('ledger broken')
      seen.add(id)
      marks.push({ id, ...entry })
      return true
    },
  }
}

test('每会话只注入一次：同进程第二次不再动手，**换进程（重启）也不再注入**', async () => {
  const home = await makeTmp()
  try {
    const ledger = createLedger({ dshHome: home })
    let collects = 0
    const deps = { collect: async () => { collects += 1; return dirtyReport() } }
    const { sent, service } = recordingAgents()
    const state = createRunState()

    const first = await runCharterForSession({
      sessionId: 'session-a', session: sessionOf('session-a'), agents: service, ledger, state, settings: normalizeSettings({}), logger: quiet, deps,
    })
    assert.equal(first.injected, true)
    assert.equal(sent.length, 1)
    assert.equal(collects, 1, '检查跑了一次')

    const again = await runCharterForSession({
      sessionId: 'session-a', session: sessionOf('session-a'), agents: service, ledger, state, settings: normalizeSettings({}), logger: quiet, deps,
    })
    assert.equal(again.injected, false)
    assert.equal(again.code, 'done')
    assert.equal(sent.length, 1, '同一个会话不许注入第二条')
    assert.equal(collects, 1)

    // 模拟宿主重启：内存状态全新，只剩盘上的账本
    const afterRestart = await runCharterForSession({
      sessionId: 'session-a', session: sessionOf('session-a'), agents: service, ledger, state: createRunState(), settings: normalizeSettings({}), logger: quiet, deps,
    })
    assert.equal(afterRestart.injected, false)
    assert.equal(afterRestart.code, 'already-recorded')
    assert.equal(sent.length, 1, '重启之后不许再注入一遍')
    assert.equal(collects, 1)

    const ledgerState = await ledger.list()
    assert.equal(ledgerState.length, 1)
    assert.equal(ledgerState[0].status, 'injected')
    assert.equal(ledgerState[0].violations, 1)
    assert.ok(ledgerState[0].root, '记账里要留下工作区根，便于事后查证')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('★ 端到端：真正发给会话的那条消息带非空 message.id', async () => {
  const { sent, service } = recordingAgents()
  const result = await runCharterForSession({
    sessionId: 'session-x',
    session: sessionOf('session-x'),
    agents: service,
    ledger: fakeLedger(),
    state: createRunState(),
    settings: normalizeSettings({}),
    logger: quiet,
    deps: { collect: async () => ({ root: '/ws', violations: [{ check: '工作区根', detail: 'notes.md' }], unchecked: [], facts: [] }) },
  })
  assert.equal(result.injected, true)
  assert.equal(sent.length, 1)

  const message = sent[0]
  assert.equal(typeof message.id, 'string', '★ 没有 id 就会把整份会话判损坏')
  assert.ok(message.id.length > 0, '★ id 不许为空')
  assert.match(message.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, '★ id 要是 UUID')
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, { kind: 'user' })
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  // 注入内容：结论 + 违规（不再附宪法摘要——AGENTS.md 每轮已由宿主注入）
  assert.match(message.content[0].text, /^charter 工作区自检/)
  assert.match(message.content[0].text, /1 项违规/)
  assert.match(message.content[0].text, /✗ 工作区根：notes\.md/)
  assert.ok(!/宪法/.test(message.content[0].text), '摘要不与 AGENTS.md 重复')
})

test('★ 默认 cap: 0 = 不限：每个会话各注入一次，不再"每次开机只有一条"', async () => {
  let collects = 0
  const deps = { collect: async () => { collects += 1; return dirtyReport() } }
  const { sent, service } = recordingAgents()
  const ledger = fakeLedger()
  const state = createRunState()
  const settings = normalizeSettings({})
  assert.equal(settings.cap, 0, '★ 默认必须是不限（旧默认 1 让 50 个会话只覆盖 19 个）')

  for (const id of ['a', 'b', 'c']) {
    const result = await runCharterForSession({ sessionId: id, session: sessionOf(id), agents: service, ledger, state, settings, logger: quiet, deps })
    assert.equal(result.injected, true, `会话 ${id} 应该拿到`)
  }
  assert.equal(sent.length, 3)
  assert.equal(collects, 3, '每个会话各跑一次检查')

  // "每会话一次"仍由账本保证：同一个会话第二次照样不动手
  const again = await runCharterForSession({ sessionId: 'a', session: sessionOf('a'), agents: service, ledger, state, settings, logger: quiet, deps })
  assert.equal(again.injected, false)
  assert.equal(again.code, 'done')
  assert.equal(sent.length, 3)
})

test('有界：显式配 cap: 1 时每次开机最多注入 1 条，超出的会话被拒且不跑检查', async () => {
  let collects = 0
  const deps = { collect: async () => { collects += 1; return dirtyReport() } }
  const { sent, service } = recordingAgents()
  const ledger = fakeLedger()
  const state = createRunState()
  const settings = normalizeSettings({ cap: 1 })

  const one = await runCharterForSession({ sessionId: 'a', session: sessionOf('a'), agents: service, ledger, state, settings, logger: quiet, deps })
  const two = await runCharterForSession({ sessionId: 'b', session: sessionOf('b'), agents: service, ledger, state, settings, logger: quiet, deps })
  assert.equal(one.injected, true)
  assert.equal(two.injected, false)
  assert.equal(two.code, 'cap-reached')
  assert.equal(sent.length, 1)
  assert.equal(collects, 1, '被上限挡住时连检查都不该跑')
})

test('★ 子智能体直接跳过：不跑检查、不记账、不注入', async () => {
  let collects = 0
  const deps = { collect: async () => { collects += 1; return dirtyReport() } }
  const { sent, service } = recordingAgents()
  const ledger = fakeLedger()
  const sessions = [
    { id: 'sub-1', header: { cwd: '/ws', delegationDepth: 1 } },
    { id: 'sub-2', delegationDepth: 2 },
    { id: 'sub-3', header: { cwd: '/ws', origin: 'subagent' } },
  ]
  for (const session of sessions) {
    const result = await runCharterForSession({
      sessionId: session.id, session, agents: service, ledger, state: createRunState(), settings: normalizeSettings({}), logger: quiet, deps,
    })
    assert.equal(result.injected, false, session.id)
    assert.equal(result.code, 'subagent', session.id)
  }
  assert.equal(collects, 0, '子智能体连检查都不该跑')
  assert.equal(ledger.marks.length, 0, '也不记账（账本只记真会话）')
  assert.equal(sent.length, 0)

  // 判据本身：只有 delegationDepth > 0 / origin = subagent 才算子智能体，缺字段一律当顶层会话
  assert.equal(isSubagentSession({ header: { delegationDepth: 0 } }), false)
  assert.equal(isSubagentSession({ header: {} }), false)
  assert.equal(isSubagentSession({}), false)
  assert.equal(isSubagentSession(undefined), false)
})

// ---------------------------------------------------------------------------------------------
// 2026-11-02 使用者：「合格那就不用弹出来吧？老是在会话里排队，干扰会话的工作」
// 合格 = 0 违规 **且** 0 未核 → 不注入（只记账）；`injectWhenClean: true` 才恢复旧行为。
// ---------------------------------------------------------------------------------------------

test('★ 合格不打扰：0 违规 0 未核 → 不找 Agent、不 followup、只记一笔 status=clean', async () => {
  const { sent, service } = recordingAgents()
  const ledger = fakeLedger()
  const result = await runCharterForSession({
    sessionId: 'session-clean', session: sessionOf('session-clean'), agents: service, ledger,
    state: createRunState(), settings: normalizeSettings({}), logger: quiet,
    deps: { collect: async () => cleanReport() },
  })
  assert.equal(result.injected, false)
  assert.equal(result.code, 'clean')
  assert.equal(sent.length, 0, '★ 合格的报告一条都不许进会话（不进队列、不打断）')
  assert.equal(ledger.marks.length, 1)
  assert.equal(ledger.marks[0].status, 'clean')
  assert.equal(ledger.marks[0].violations, 0)
  assert.equal(ledger.marks[0].unchecked, 0)
  assert.ok(ledger.marks[0].root, '记账仍要留下工作区根，便于事后查证')
})

test('★ 合格时连 Agent 都不找：拿不到 Agent 也不会重试刷屏', async () => {
  const ledger = fakeLedger()
  const result = await runCharterForSession({
    sessionId: 'session-clean', session: sessionOf('session-clean'),
    agents: { get: () => undefined }, // 没有活 Agent：合格报告根本不需要它
    ledger, state: createRunState(), settings: normalizeSettings({ maxAttempts: 3 }), logger: quiet,
    deps: { collect: async () => cleanReport() },
  })
  assert.equal(result.code, 'clean')
  assert.equal(result.attempts, 1, '不找 Agent，就不会有第 2、3 次尝试')
  assert.equal(ledger.marks.length, 1)
  assert.equal(ledger.marks[0].status, 'clean')
})

test('合格也只查一次：同进程第二次是 done，重启后是 already-recorded', async () => {
  const ledger = fakeLedger()
  const state = createRunState()
  let collects = 0
  const deps = { collect: async () => { collects += 1; return cleanReport() } }
  const key = { sessionId: 'session-clean', session: sessionOf('session-clean'), agents: recordingAgents().service, ledger, logger: quiet, settings: normalizeSettings({}), deps }

  const first = await runCharterForSession({ ...key, state })
  assert.equal(first.code, 'clean')

  const again = await runCharterForSession({ ...key, state })
  assert.equal(again.code, 'done')

  const afterRestart = await runCharterForSession({ ...key, state: createRunState() })
  assert.equal(afterRestart.code, 'already-recorded')
  assert.equal(collects, 1, '★ 合格也只是"查过"，重启不许再跑一遍（pnpm run check 很贵）')
})

test('★ 有未核 ≠ 合格：仍然注入（"没核到"不是"通过了"）', async () => {
  const { sent, service } = recordingAgents()
  const ledger = fakeLedger()
  const result = await runCharterForSession({
    sessionId: 'session-unchecked', session: sessionOf('session-unchecked'), agents: service, ledger,
    state: createRunState(), settings: normalizeSettings({}), logger: quiet,
    deps: {
      collect: async () => ({
        root: '/ws', violations: [], facts: [],
        unchecked: [{ check: 'pnpm run check', detail: '跑超时了（未核，**不算通过**）' }],
      }),
    },
  })
  assert.equal(result.injected, true)
  assert.equal(sent.length, 1)
  assert.match(sent[0].content[0].text, /1 项未核/, '结论行不许写"合格"')
  assert.match(sent[0].content[0].text, /\? pnpm run check：未核（/)
  assert.equal(ledger.marks[0].status, 'injected')
})

test('injectWhenClean: true 恢复旧行为：合格也注入（事实 + 使用者反馈仍照常）', async () => {
  const { sent, service } = recordingAgents()
  const ledger = fakeLedger()
  const result = await runCharterForSession({
    sessionId: 'session-clean', session: sessionOf('session-clean'), agents: service, ledger,
    state: createRunState(), settings: normalizeSettings({ injectWhenClean: true }), logger: quiet,
    deps: { collect: async () => cleanReport() },
  })
  assert.equal(result.injected, true)
  assert.equal(sent.length, 1)
  assert.match(sent[0].content[0].text, /^charter 工作区自检（\/ws）：合格/)
  assert.equal(ledger.marks[0].status, 'injected')
})

test('isCleanReport：只有"0 违规 且 0 未核"才算合格；只有事实也算合格', () => {
  assert.equal(isCleanReport(cleanReport()), true)
  assert.equal(isCleanReport({ violations: [], unchecked: [], facts: ['git 未提交改动 19 处'] }), true, '事实不是违规')
  assert.equal(isCleanReport(dirtyReport()), false)
  assert.equal(isCleanReport({ violations: [], unchecked: [{ check: 'x', detail: 'y' }] }), false, '未核不是合格')
  assert.equal(isCleanReport({}), true, '没有字段 = 什么都没查出来 = 干净（与 renderReport 一致）')
})


test('注入失败不影响会话：followup 抛错被吞掉，只留一条 warn', async () => {
  const warns = []
  const result = await runCharterForSession({
    sessionId: 'session-a',
    session: sessionOf('session-a'),
    agents: { get: () => ({ id: 'session-a', followup: () => { throw new Error('会话损坏') } }) },
    ledger: fakeLedger(),
    state: createRunState(),
    settings: normalizeSettings({}),
    logger: { info() {}, warn: (line) => warns.push(line) },
    deps: { collect: async () => dirtyReport() },
  })
  assert.equal(result.injected, false, '不许假装成功')
  assert.equal(result.code, 'threw')
  assert.ok(warns.some((line) => line.includes('不影响会话')), `要留 warn：${warns.join('|')}`)
})

test('检查自己炸了也不影响会话：如实返回 threw', async () => {
  const result = await runCharterForSession({
    sessionId: 'session-a',
    session: sessionOf('session-a'),
    agents: recordingAgents().service,
    ledger: fakeLedger(),
    state: createRunState(),
    settings: normalizeSettings({}),
    logger: quiet,
    deps: { collect: async () => { throw new Error('readdir EACCES') } },
  })
  assert.equal(result.injected, false)
  assert.equal(result.code, 'threw')
})

test('拿不到 Agent 时有界重试：检查只跑一次，到上限就记账为 failed 并停手', async () => {
  const warns = []
  const logger = { info() {}, warn: (line) => warns.push(line) }
  const ledger = fakeLedger()
  const state = createRunState()
  const settings = normalizeSettings({ maxAttempts: 3 })
  let collects = 0
  const deps = { collect: async () => { collects += 1; return dirtyReport() } }
  const noAgent = { get: () => undefined }

  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await runCharterForSession({
      sessionId: 'session-a', session: sessionOf('session-a'), agents: noAgent, ledger, state, settings, logger, deps,
    })
    assert.equal(result.injected, false)
    assert.equal(result.code, 'no-agent', `第 ${attempt} 次`)
    assert.equal(result.attempts, attempt)
  }
  assert.equal(collects, 1, '检查只跑一次（重试复用缓存）')
  assert.equal(ledger.marks.length, 1, '到上限才记一笔 failed')
  assert.equal(ledger.marks[0].status, 'failed')
  assert.equal(ledger.marks[0].reason, 'no-agent')

  const after = await runCharterForSession({
    sessionId: 'session-a', session: sessionOf('session-a'), agents: noAgent, ledger, state, settings, logger, deps,
  })
  assert.equal(after.code, 'done', '放弃之后不再试（不许变成刷屏源）')
  assert.equal(collects, 1)
})

test('第一次拿不到 Agent、第二次拿到 → 仍然只注入一条', async () => {
  let call = 0
  const sent = []
  const agents = {
    get: () => {
      call += 1
      if (call === 1) return undefined
      return { id: 'session-a', followup: (message) => sent.push(message) }
    },
  }
  const ledger = fakeLedger()
  const state = createRunState()
  const settings = normalizeSettings({ maxAttempts: 3 })
  const deps = { collect: async () => dirtyReport() }

  const first = await runCharterForSession({ sessionId: 'session-a', session: sessionOf('session-a'), agents, ledger, state, settings, logger: quiet, deps })
  const second = await runCharterForSession({ sessionId: 'session-a', session: sessionOf('session-a'), agents, ledger, state, settings, logger: quiet, deps })
  assert.equal(first.code, 'no-agent')
  assert.equal(second.injected, true)
  assert.equal(sent.length, 1)
  assert.equal(ledger.marks.length, 1)
  assert.equal(ledger.marks[0].status, 'injected')
})

test('拿不到工作目录：不注入、算未核式放弃，到上限记账；不抛', async () => {
  const ledger = fakeLedger()
  const state = createRunState()
  const settings = normalizeSettings({ maxAttempts: 2 })
  const session = { id: 'session-a', header: {} }
  const first = await runCharterForSession({ sessionId: 'session-a', session, agents: recordingAgents().service, ledger, state, settings, logger: quiet })
  assert.equal(first.code, 'no-workspace-root')
  const second = await runCharterForSession({ sessionId: 'session-a', session, agents: recordingAgents().service, ledger, state, settings, logger: quiet })
  assert.equal(second.code, 'no-workspace-root')
  assert.equal(ledger.marks[0]?.reason, 'no-workspace-root')
})

test('记账读不出来也照样自检（最坏情况是重复注入一次，不是不注入）', async () => {
  const { sent, service } = recordingAgents()
  const result = await runCharterForSession({
    sessionId: 'session-a',
    session: sessionOf('session-a'),
    agents: service,
    ledger: fakeLedger({ broken: true }),
    state: createRunState(),
    settings: normalizeSettings({}),
    logger: quiet,
    deps: { collect: async () => dirtyReport() },
  })
  assert.equal(result.injected, true)
  assert.equal(sent.length, 1)
})

test('enabled:false 时什么都不做', async () => {
  const { sent, service } = recordingAgents()
  const result = await runCharterForSession({
    sessionId: 'session-a', session: sessionOf('session-a'), agents: service, ledger: fakeLedger(), state: createRunState(),
    settings: normalizeSettings({ enabled: false }), logger: quiet, deps: { collect: async () => cleanReport() },
  })
  assert.equal(result.code, 'disabled')
  assert.equal(sent.length, 0)
})

test('没有 sessionId 直接放行（不报错）', async () => {
  const result = await runCharterForSession({ sessionId: '', settings: normalizeSettings({}), logger: quiet })
  assert.equal(result.code, 'no-session-id')
  assert.equal(result.injected, false)
})

test('settings 归一化：给坏值就回落到默认（默认值写在插件里）', () => {
  const settings = normalizeSettings({ cap: -1, maxAttempts: -1, maxLines: 'x', checkTimeoutMs: 0, allowedBranches: [] })
  assert.equal(settings.enabled, true)
  assert.equal(settings.injectWhenClean, false, '★ 默认：自检合格就不注入（2026-11-02 使用者要求）')
  assert.equal(settings.cap, 0, '★ 默认不限；负数是坏值，回落成 0')
  assert.equal(settings.maxAttempts, 3)
  assert.equal(settings.maxLines, 16)
  assert.equal(settings.rulesCount, 3, '使用者反馈默认注入前 3 条')
  assert.equal(settings.rulesFile, undefined, '默认按仓库里的 docs/设计/使用者反馈规矩.md 找')
  assert.equal(settings.checkTimeoutMs, 60_000)
  assert.deepEqual(settings.allowedBranches, ['master', 'work'])
  assert.equal(settings.runCheck, true)
  assert.equal(normalizeSettings({ runCheck: false, cap: 2 }).cap, 2)
  // cap 与 rulesCount 一样：**0 是有意义的值**（不限 / 关掉那一节），不许被当成"坏值"回落
  assert.equal(normalizeSettings({ cap: 0 }).cap, 0)
  assert.equal(normalizeSettings({ cap: 2.9 }).cap, 2, '取整，不四舍五入')
  assert.equal(normalizeSettings({ cap: 'x' }).cap, 0)
  assert.equal(normalizeSettings({ rulesCount: 0 }).rulesCount, 0)
  assert.equal(normalizeSettings({ rulesCount: 99 }).rulesCount, 8, '上限 8 条（行数预算）')
  assert.equal(normalizeSettings({ rulesCount: 'x' }).rulesCount, 3)
  assert.equal(normalizeSettings({ rulesFile: ' docs/别的.md ' }).rulesFile, 'docs/别的.md')
  assert.equal(normalizeSettings({ injectWhenClean: true }).injectWhenClean, true)
  assert.equal(normalizeSettings({ injectWhenClean: 'yes' }).injectWhenClean, false, '只认字面 true')
  assert.equal(normalizeSettings({}).injectWhenClean, false)
})

test('工作区根：会话 header 的 cwd 优先，配置能直接钉住', () => {
  assert.equal(workspaceRootOf({ header: { cwd: '/ws' } }), path.resolve('/ws'))
  assert.equal(workspaceRootOf({ cwd: '/other' }), path.resolve('/other'))
  assert.equal(workspaceRootOf({ header: { cwd: '   ' } }), undefined)
  assert.equal(workspaceRootOf({}), undefined)
  assert.equal(workspaceRootOf({ header: {} }), undefined)

  // 配置显式钉住时，会话里有没有 cwd 都不影响
  const settings = normalizeSettings({ workspaceRoot: '/pinned' })
  assert.equal(settings.workspaceRoot, path.resolve('/pinned'))
})

test('resolveAgent：只认拿得到 followup 的活 Agent', () => {
  const agent = { id: 'a', followup() {} }
  assert.equal(resolveAgent({ get: () => agent }, 'a'), agent)
  assert.equal(resolveAgent({ get: () => ({ id: 'a' }) }, 'a'), undefined, '没有 followup 的不算')
  assert.equal(resolveAgent({ get: () => { throw new Error('boom') } }, 'a'), undefined, 'get 抛错就当没有')
  assert.equal(resolveAgent({ list: () => [agent] }, 'a'), agent, '退一步从 list 里找')
  assert.equal(resolveAgent(undefined, 'a'), undefined)
})
