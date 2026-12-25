/**
 * 使用者反馈规矩（`docs/设计/使用者反馈规矩.md`）的测试 —— 需求里的四条硬要求就在这里被守住：
 *   ① 正常清单 → 前 N 条被注入；
 *   ② 清单缺失 → **不崩、不误报**（既不算违规，也不让注入失败）；
 *   ③ 清单超长 → 截断到 N 条、每条截到 40 字，整份报告仍 ≤ `MAX_LINES` 行；
 *   ④ 报告结构与原有违规项共存的**顺序正确**（结论 → 违规 → 未核 → 使用者反馈；**不再附宪法摘要**）。
 *
 * 全部用临时目录造假清单（真 fs、假 deps）：不起宿主、不起 git、不起 pnpm。
 * Only the feedback-list step is exercised for real; the other checks are injected as passing fakes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { collectWorkspaceReport } from '../src/checks.js'
import { MAX_LINES, renderReport } from '../src/report.js'
import {
  DEFAULT_RULES_COUNT,
  MAX_RULE_CHARS,
  RULES_RELATIVE,
  loadFeedbackRules,
  parseFeedbackRules,
  stripRuleMarker,
} from '../src/rules.js'
import { createRunState, normalizeSettings, runCharterForSession } from '../src/run.js'

const RULES_PARTS = RULES_RELATIVE.split('/')
const RULES_LABEL = RULES_RELATIVE
const TITLE = (count) => `使用者反馈（前 ${count} 条，全表见 ${RULES_LABEL}）`

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'charter-rules-'))

/** A workspace root holding one repo that looks complete enough for the other four checks to pass. */
async function fakeWorkspace({ rules, repoName = 'deep-seek-harness-plug-in' } = {}) {
  const root = await makeTmp()
  const repo = path.join(root, repoName)
  await mkdir(path.join(repo, 'plugins'), { recursive: true })
  await writeFile(path.join(repo, 'package.json'), '{ "name": "fake" }\n', 'utf8')
  if (rules !== undefined) {
    await mkdir(path.join(repo, ...RULES_PARTS.slice(0, -1)), { recursive: true })
    await writeFile(path.join(repo, ...RULES_PARTS), rules, 'utf8')
  }
  return { root, repo }
}

/** The four verdict checks, all faked to "fine" so only the feedback step does real IO. */
const passingDeps = () => ({
  listEntries: async () => [{ name: 'deep-seek-harness-plug-in', isDirectory: true, isRepo: true }],
  gitBranches: async () => ['work'],
  gitStatusPorcelain: async () => '',
  runCheckCommand: async () => ({ status: 'pass', detail: '0 错' }),
  checkWiring: async () => ({ status: 'ok', violations: [], facts: ['插件装配 1/1 在本机 profile desktop'] }),
})

const listText = (...items) => ['# 假清单', '', '> 说明不算条目', '', ...items.map((item) => `- ${item}`), ''].join('\n')
const RULES = ['第一条规矩', '第二条规矩', '第三条规矩', '第四条规矩']

/** A ledger that just records what was written, so "记未核" can be observed. */
function recordingLedger() {
  const marks = []
  return { marks, async has() { return false }, async mark(id, entry) { marks.push({ id, ...entry }); return true } }
}

/**
 * Run one session to completion against a real workspace; returns the captured message text.
 *
 * `dirty: true` makes the workspace fail one check, because since 2026-11-02 a **clean** report is
 * deliberately silent (`injectWhenClean: false`) — a test about "what travels with the injected
 * message" must therefore use a workspace that really has something to report.
 */
async function injectOnce(root, sessionId, { dirty = false } = {}) {
  const sent = []
  const ledger = recordingLedger()
  const deps = dirty
    ? { ...passingDeps(), runCheckCommand: async () => ({ status: 'fail', detail: '1 个错：fake' }) }
    : passingDeps()
  const result = await runCharterForSession({
    sessionId,
    session: { id: sessionId, header: { cwd: root } },
    agents: { get: (id) => ({ id, followup: (message) => sent.push(message) }) },
    ledger,
    state: createRunState(),
    settings: normalizeSettings({}),
    logger: { info() {}, warn() {} },
    deps,
  })
  return { result, sent, ledger }
}

async function reportOf(root, settings = {}) {
  return collectWorkspaceReport({ root, settings: { allowedBranches: ['master', 'work'], ...settings }, deps: passingDeps() })
}

// ---------------------------------------------------------------- ① normal list

test('① 临时目录里的正常清单：前 N 条进报告、第 N+1 条不进（N 默认 3）', async () => {
  const { root } = await fakeWorkspace({ rules: listText(...RULES) })
  try {
    const report = await reportOf(root)
    assert.equal(report.rules.status, 'ok')
    assert.deepEqual(report.rules.items, RULES.slice(0, DEFAULT_RULES_COUNT))
    assert.equal(report.rules.total, 4, '清单里共 4 条，注入前 3 条')
    assert.deepEqual(report.violations, [], '清单不是判定项：一条违规都不该有')

    const text = renderReport(report)
    const lines = text.split('\n')
    assert.ok(lines.includes(TITLE(3)), text)
    for (const item of RULES.slice(0, 3)) assert.match(text, new RegExp(`• ${item}`))
    assert.ok(!text.includes(RULES[3]), `第 4 条不该出现：${text}`)
    assert.ok(!text.includes('宪法'), 'AGENTS.md 每轮已注入，报告里不再重复摘要')
    assert.ok(lines.length <= MAX_LINES, `实际 ${lines.length} 行`)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('① N 可配：rulesCount 取几条就注入几条；0 条 = 整节不出现（且不读文件）', async () => {
  const { root } = await fakeWorkspace({ rules: listText(...RULES) })
  try {
    const one = await reportOf(root, { rulesCount: 1 })
    assert.deepEqual(one.rules.items, ['第一条规矩'])
    assert.ok(renderReport(one, { rulesCount: 1 }).includes(TITLE(1)))

    const many = await reportOf(root, { rulesCount: 4 })
    assert.equal(many.rules.items.length, 4)
    assert.ok(renderReport(many, { rulesCount: 4 }).includes(TITLE(4)))

    const off = await reportOf(root, { rulesCount: 0 })
    assert.equal(off.rules.status, 'off')
    const text = renderReport(off, { rulesCount: 0 })
    assert.ok(!text.includes('使用者反馈'), `关掉就不该出现这一节：${text}`)

    // 0 条时连文件都不碰
    let reads = 0
    const verdict = await loadFeedbackRules({
      root,
      repos: [root],
      count: 0,
      read: async () => { reads += 1; return '' },
    })
    assert.equal(verdict.status, 'off')
    assert.equal(reads, 0, '0 条 = 不读文件')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('① 端到端：真正注入会话的那条消息带着前 3 条（走真 collect）', async () => {
  const { root } = await fakeWorkspace({ rules: listText(...RULES) })
  try {
    const { result, sent, ledger } = await injectOnce(root, 'session-rules', { dirty: true })
    assert.equal(result.injected, true)
    assert.equal(sent.length, 1)
    const text = sent[0].content[0].text
    assert.ok(text.includes(TITLE(3)), text)
    assert.match(text, /• 第一条规矩/)
    assert.match(text, /• 第三条规矩/)
    assert.ok(!text.includes('第四条规矩'))
    assert.ok(sent[0].id, '★ 带上了 1 条消息就必须带 message.id')
    assert.equal(ledger.marks[0].rules, 'ok', '记账里留下"这份清单读到了"')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------- ② missing / broken

test('② 清单缺失：不崩、不误报（不是违规、也不是未核的判定项），注入照常成功', async () => {
  const { root } = await fakeWorkspace({ rules: undefined })
  try {
    const report = await reportOf(root)
    assert.equal(report.rules.status, 'missing')
    assert.deepEqual(report.rules.items, [])
    assert.deepEqual(report.violations, [], '清单缺失**不是**违规')
    assert.deepEqual(report.unchecked, [], '清单缺失也**不占**判定项的"未核"')

    const text = renderReport(report)
    assert.match(text, /使用者反馈：未核（清单读不到/)
    assert.ok(!text.includes('✗'), `不许报成违规：${text}`)
    assert.ok(!text.includes('宪法'), '没有摘要行，最后一行就是这一节自己')

    // 端到端：注入本身必须照常成功
    const { result, sent, ledger } = await injectOnce(root, 's-missing', { dirty: true })
    assert.equal(result.injected, true, '清单读不到不许让注入失败')
    assert.match(sent[0].content[0].text, /使用者反馈：未核/)
    assert.equal(ledger.marks[0].rules, 'missing', '记账里留下"清单读不到"，好和"没这一节"区分')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('② 空清单 / 读盘炸了 / 找不到目录：都只记状态，绝不抛、绝不报违规', async () => {
  const empty = await fakeWorkspace({ rules: '\n# 只有标题\n\n> 说明\n' })
  try {
    const report = await reportOf(empty.root)
    assert.equal(report.rules.status, 'empty')
    assert.deepEqual(report.violations, [])
    assert.match(renderReport(report), /使用者反馈：未核（清单为空/)

    // 读盘抛出非 ENOENT：算"未核"，不算"不存在"
    const denied = await loadFeedbackRules({ root: empty.root, repos: [empty.repo], read: async () => { const error = new Error('EACCES'); error.code = 'EACCES'; throw error } })
    assert.equal(denied.status, 'unchecked')
    assert.ok(!renderReport({ rules: denied, violations: [], unchecked: [], facts: [] }).includes('✗'))

    // 连仓库目录都推不出来
    const nowhere = await loadFeedbackRules({ root: undefined, repos: [] })
    assert.equal(nowhere.status, 'unchecked')

    // 整条路炸了也只记状态（deps.readRules 抛错这一层）
    const broken = await collectWorkspaceReport({
      root: empty.root,
      settings: {},
      deps: { ...passingDeps(), readRules: async () => { throw new Error('boom') } },
    })
    assert.equal(broken.rules.status, 'unchecked')
    assert.deepEqual(broken.violations, [])
  } finally {
    await rm(empty.root, { recursive: true, force: true })
  }
})

test('② 配置指到别的文件：rulesFile 说了算（照样只读、读不到只记状态）', async () => {
  const { root } = await fakeWorkspace({ rules: undefined })
  try {
    await writeFile(path.join(root, 'my-rules.md'), listText('换个地方的规矩'), 'utf8')
    const custom = await reportOf(root, { rulesFile: 'my-rules.md' })
    assert.equal(custom.rules.status, 'ok')
    assert.deepEqual(custom.rules.items, ['换个地方的规矩'])
    assert.ok(renderReport(custom).includes('全表见 my-rules.md'))

    const missing = await reportOf(root, { rulesFile: 'nope.md' })
    assert.equal(missing.rules.status, 'missing')
    assert.deepEqual(missing.violations, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ ③ oversized

test('③ 清单超长：只留前 N 条，超长的条目截到 40 字，整份报告仍 ≤ 16 行', async () => {
  const long = '长'.repeat(400)
  const items = [long, ...Array.from({ length: 39 }, (_, index) => `第 ${index + 2} 条规矩`)]
  const { root } = await fakeWorkspace({ rules: listText(...items) })
  try {
    const report = await reportOf(root)
    assert.equal(report.rules.status, 'ok')
    assert.equal(report.rules.total, 40, '整份清单 40 条都算到了（但不都注入）')
    assert.equal(report.rules.items.length, DEFAULT_RULES_COUNT, '只注入前 N 条')
    for (const item of report.rules.items) {
      assert.ok(item.length <= MAX_RULE_CHARS, `每条 ≤ ${MAX_RULE_CHARS} 字：${item.length}`)
    }
    assert.ok(report.rules.items[0].endsWith('…'))

    const text = renderReport(report)
    const lines = text.split('\n')
    assert.ok(lines.length <= MAX_LINES, `实际 ${lines.length} 行`)
    assert.ok(lines.includes(TITLE(3)))
    assert.ok(!text.includes('宪法'))
    assert.ok(!text.includes('第 40 条规矩'), '没进前 N 条的不该出现')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('③ 行数上限是硬的：违规堆满时压缩的是违规，不是使用者反馈那一节', async () => {
  const violations = Array.from({ length: 40 }, (_, index) => ({ check: '工作区根', detail: `junk-${index}.tmp` }))
  const rules = { status: 'ok', items: ['一', '二', '三'], total: 3, label: RULES_LABEL }
  const lines = renderReport({ root: '/ws', violations, unchecked: [], facts: [], rules }, { rulesCount: 3 }).split('\n')
  assert.equal(lines.length, MAX_LINES)
  assert.match(lines[0], /40 项违规/)
  const marker = lines.findIndex((line) => line.includes('已截断'))
  const title = lines.findIndex((line) => line.startsWith('使用者反馈（前 3 条'))
  assert.ok(marker > 0 && title === marker + 1, `截断行应在使用者反馈之前：\n${lines.join('\n')}`)
  assert.deepEqual(lines.slice(title + 1, title + 4), ['• 一', '• 二', '• 三'])
  assert.equal(lines.length, MAX_LINES)

  // N 再大也顶不破上限：预算收紧时连 N 自己一起收
  const tight = renderReport({ root: '/ws', violations, unchecked: [], facts: [], rules }, { maxLines: 8, rulesCount: 8 }).split('\n')
  assert.ok(tight.length <= 8, `实际 ${tight.length} 行`)
  assert.ok(tight.some((line) => line.startsWith('使用者反馈')), '再挤也要留标题')
})

// -------------------------------------------------------------------- ④ order

test('④ 顺序：结论 → 违规 → 未核 → 使用者反馈（标题 + 条目），没有摘要行', () => {
  const report = {
    root: 'D:\\ws',
    violations: [{ check: '工作区根', detail: 'notes.md' }, { check: 'git 分支', detail: 'task/x' }],
    unchecked: [{ check: 'pnpm run check', detail: '跑超时了' }],
    facts: ['这条不该出现（有违规时不给事实）'],
    rules: { status: 'ok', items: ['一', '二', '三'], total: 9, label: RULES_LABEL },
  }
  const lines = renderReport(report, { rulesCount: 3 }).split('\n')
  assert.deepEqual(lines, [
    'charter 工作区自检（D:\\ws）：2 项违规',
    '✗ 工作区根：notes.md',
    '✗ git 分支：task/x',
    '? pnpm run check：未核（跑超时了）',
    TITLE(3),
    '• 一',
    '• 二',
    '• 三',
  ])
  assert.ok(lines.length <= MAX_LINES)
})

test('④ 没有 rules 字段的报告（老调用方 / 注入替身）不多出一行"未核"', () => {
  const text = renderReport({ root: '/ws', violations: [], unchecked: [], facts: ['工作区根 3/3 项在白名单'] })
  assert.ok(!text.includes('使用者反馈'), text)
  assert.equal(text.split('\n').length, 2)
})

// ------------------------------------------------------------------ parser units

test('解析：只认 - / * / + / 1. / 2、 开头的行；标题、引用、表格、散句都不算', () => {
  assert.equal(stripRuleMarker('- 一条规矩'), '一条规矩')
  assert.equal(stripRuleMarker('* 一条规矩'), '一条规矩')
  assert.equal(stripRuleMarker('+ 一条规矩'), '一条规矩')
  assert.equal(stripRuleMarker('1. 一条规矩'), '一条规矩')
  assert.equal(stripRuleMarker('2、一条规矩'), '一条规矩')
  assert.equal(stripRuleMarker('3) 一条规矩'), '一条规矩')
  assert.equal(stripRuleMarker('# 标题'), '')
  assert.equal(stripRuleMarker('> 引用里的说明'), '')
  assert.equal(stripRuleMarker('| 表格 | 单元格 |'), '')
  assert.equal(stripRuleMarker('```'), '')
  assert.equal(stripRuleMarker('- 只写标题后缀：'), '只写标题后缀：', '（不做语义判断，格式对就算一条）')
  assert.equal(stripRuleMarker('-'), '')
  assert.equal(stripRuleMarker('- '), '')
  assert.equal(stripRuleMarker('一句没有标记的散文'), '')
  assert.equal(stripRuleMarker(''), '')

  const { items, total } = parseFeedbackRules([
    '# 标题',
    '',
    '> 说明',
    '- 甲',
    '散句',
    '| 表 |',
    '2. 乙',
    '',
    '- 丙',
  ].join('\n'))
  assert.deepEqual(items, ['甲', '乙', '丙'])
  assert.equal(total, 3)
})

test('解析：内部空白收成单空格、超 40 字截断（截断符也算在 40 字里）', () => {
  assert.equal(stripRuleMarker('-   a\t\tb   c  '), 'a b c')
  const { items } = parseFeedbackRules(`- ${'字'.repeat(100)}`)
  assert.equal(items[0].length, MAX_RULE_CHARS)
  assert.ok(items[0].endsWith('…'))

  // BOM：`trim()` 顺手就把它吃掉了，所以裸解析也认得出来；reader 里仍再剥一次（双保险）
  const { items: withBom } = parseFeedbackRules('\ufeff- 带 BOM 的第一条')
  assert.deepEqual(withBom, ['带 BOM 的第一条'])
})

test('读取：BOM 文件的第一条不许被吃掉；扫描行数有上限', async () => {
  const root = await makeTmp()
  try {
    const file = path.join(root, 'rules.md')
    await writeFile(file, `\ufeff- 第一条\n- 第二条\n`, 'utf8')
    const verdict = await loadFeedbackRules({ root, repos: [root], file, count: 3 })
    assert.equal(verdict.status, 'ok')
    assert.deepEqual(verdict.items, ['第一条', '第二条'], 'BOM 剥掉后第一条仍然是条目')

    const { total } = parseFeedbackRules(Array.from({ length: 900 }, () => '- x').join('\n'))
    assert.equal(total, 400, '扫描行数有上限（MAX_RULES_SCAN）')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
