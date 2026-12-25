/**
 * 注入内容与消息形状的测试。
 *
 * ★ 这里守的是**本仓库出过两次的会话损坏事故**的根因：给会话注入消息必须带非空 `message.id`
 *   （宿主校验 `lacks an identified message` → 整份会话判损坏、历史打不开）。
 *   谁把 `id` 删掉，这个文件先红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MAX_LINES, buildCharterMessage, renderReport } from '../src/report.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

test('★ 注入的消息必须带 message.id（非空 UUID）', () => {
  const message = buildCharterMessage('charter 自检：合格')
  assert.equal(typeof message.id, 'string', 'id 必须是字符串')
  assert.ok(message.id.length > 0, 'id 不许为空')
  assert.match(message.id, UUID, 'id 要是 UUID')
  // 平台自己的用户消息形状（宿主按它校验）
  assert.equal(message.role, 'user')
  assert.deepEqual(message.source, { kind: 'user' })
  assert.equal(message.content[0].type, 'text')
  assert.equal(message.content[0].text, 'charter 自检：合格')
})

test('每次注入的 id 都不同（同一条文本也不行）', () => {
  const ids = new Set(Array.from({ length: 20 }, () => buildCharterMessage('同一段文本').id))
  assert.equal(ids.size, 20)
})

test('空文本也要构造出合法消息（缺内容 ≠ 缺 id）', () => {
  const message = buildCharterMessage('   ')
  assert.match(message.id, UUID)
  assert.ok(message.content[0].text.length > 0)
})

test('注入文本 ≤ 16 行：一行结论 + 每项违规一行（**不再附宪法摘要**，AGENTS.md 每轮都由宿主注入）', () => {
  const report = {
    root: 'D:\\DeepSeekHarness-plug-in',
    violations: [
      { check: '工作区根', detail: 'notes.md（文件不在白名单）' },
      { check: 'git 分支', detail: 'wt-charter 不止 master/work：task/charter' },
    ],
    unchecked: [],
    facts: [],
  }
  const text = renderReport(report)
  const lines = text.split('\n')
  assert.equal(lines.length, 3, text)
  assert.match(lines[0], /2 项违规/)
  assert.match(lines[1], /^✗ 工作区根：/)
  assert.match(lines[2], /^✗ git 分支：/)
  assert.ok(!/宪法/.test(text), '不许再附宪法摘要（与 AGENTS.md 重复）')
})

test('合格时每个自检项各给一行事实（未提交改动与插件装配也要看得见），不附摘要', () => {
  const text = renderReport({
    root: 'D:\\ws',
    violations: [],
    unchecked: [],
    facts: ['工作区根 3/3 项在白名单', 'git 1 个仓库 · 分支 master/work · 未提交改动 19 处'],
  })
  const lines = text.split('\n')
  assert.match(lines[0], /合格/)
  assert.equal(lines.length, 3)
  assert.ok(lines.slice(1).every((line) => line.startsWith('✓ ')))
  assert.ok(!/宪法/.test(text))

  // 4 项事实（白名单 / git / check / 插件装配）都要出现——降级成事实的那两条不能被 2 行上限吃掉
  const four = renderReport({
    root: 'D:\\ws',
    violations: [],
    unchecked: [],
    facts: ['工作区根 3/3 项在白名单', 'git 1 个仓库 · 分支 master/work · 未提交改动 19 处', 'pnpm run check：0 错（repo）', '插件装配 3/4 在本机 profile desktop（缺：dsh-plugin-x（没装配））'],
  }).split('\n')
  assert.equal(four.length, 5, four.join('\n'))
  assert.ok(four.some((line) => line.includes('未提交改动 19 处')))
  assert.ok(four.some((line) => line.includes('插件装配 3/4')))
})

test('未核项单列一行，且写明"未核"（超时不许算通过）', () => {
  const text = renderReport({
    root: '/ws',
    violations: [],
    unchecked: [{ check: 'pnpm run check', detail: '跑超时了（未核，**不算通过**）' }],
    facts: [],
  })
  assert.match(text, /\n\? pnpm run check：未核（/)
  assert.ok(!/✓/.test(text.split('\n')[0]))
})

test('★ 只有未核、没有违规时，结论行也不许写"合格"（合格 = 0 违规 且 0 未核）', () => {
  const lines = renderReport({
    root: '/ws',
    violations: [],
    unchecked: [{ check: 'pnpm run check', detail: '跑超时了' }, { check: 'git 状态', detail: '读不到' }],
    facts: [],
  }).split('\n')
  assert.equal(lines[0], 'charter 工作区自检（/ws）：2 项未核')
  assert.ok(!lines[0].includes('合格'), lines[0])
})

test('违规再多也不超上限：截断成一行提示（去掉摘要后正文多拿一行额度）', () => {
  const violations = Array.from({ length: 40 }, (_, index) => ({ check: '工作区根', detail: `junk-${index}.tmp` }))
  const text = renderReport({ root: '/ws', violations, unchecked: [], facts: [] })
  const lines = text.split('\n')
  assert.equal(lines.length, MAX_LINES, `实际 ${lines.length} 行`)
  assert.match(text, /已截断/)
  // 40 条违规、上限 16 行：正文拿到 16-1=15 行的额度，截断行占 1，所以显示 14、藏 26
  assert.match(text, /还有 26 行/)
  assert.ok(!/宪法/.test(text), '截断也不许把摘要塞回来')
})

test('maxLines 可收紧：结论与截断提示在该预算内', () => {
  const violations = Array.from({ length: 10 }, (_, index) => ({ check: 'x', detail: `y${index}` }))
  const lines = renderReport({ root: '/ws', violations, unchecked: [], facts: [] }, { maxLines: 5 }).split('\n')
  assert.equal(lines.length, 5)
  assert.match(lines[0], /10 项违规/)
  assert.match(lines.at(-1), /已截断/)
})

test('没有工作区根时结论行也不崩（root 可缺）', () => {
  const lines = renderReport({ violations: [], unchecked: [], facts: [] }).split('\n')
  assert.match(lines[0], /^charter 工作区自检：合格$/)
})
