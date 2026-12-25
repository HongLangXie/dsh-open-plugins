/**
 * 提取判据：五道闸门 + 四类硬丢弃。
 *
 * 这是整个插件最需要守住的地方——**记错一条比少记十条更糟**：
 * 错的方向会进系统提示词，然后每个会话都照着错的方向做事。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  bigrams,
  classifySentence,
  extractFromMessage,
  isUserAuthored,
  messageText,
  similarity,
  splitSentences,
  stripIdentifiers,
} from '../src/extract.js'

test('splitSentences：按句号/问号/感叹号/分号/换行切，太短太长的丢掉', () => {
  const out = splitSentences('第一句话在这里说完了。第二句话在这里也说完了！太短。\n第三句话在这里同样说完了；')
  assert.deepEqual(out, ['第一句话在这里说完了', '第二句话在这里也说完了', '第三句话在这里同样说完了'])
})

test('splitSentences：短于 6 字的片段被丢掉（"太短"这种不成句）', () => {
  assert.deepEqual(splitSentences('太短。'), [])
  assert.deepEqual(splitSentences('应该先看结论。'), ['应该先看结论'])
})

test('splitSentences：去掉行首的列表标记与引用符', () => {
  assert.deepEqual(splitSentences('- 不要拿可疑的提交当根因\n> 应该先确认开关'), [
    '不要拿可疑的提交当根因',
    '应该先确认开关',
  ])
})

test('stripIdentifiers：剥掉提交号、路径、文件名、行号、日期、串口、宏名、带单位数字', () => {
  const text = '提交 4f3f4a70a 里 D:\\work\\a.js 第 12 行 2026-12-08 COM28 CONFIG_YANDEX_APPS 跑了 300ms'
  const out = stripIdentifiers(text)
  assert.equal(out.includes('4f3f4a70a'), false)
  assert.equal(out.includes('D:\\work'), false)
  assert.equal(out.includes('a.js'), false)
  assert.equal(out.includes('12'), false)
  assert.equal(out.includes('2026-12-08'), false)
  assert.equal(out.includes('COM28'), false)
  assert.equal(out.includes('CONFIG_YANDEX_APPS'), false)
  assert.equal(out.includes('300ms'), false)
})

test('classifySentence：规范性语式 + 无细节 → 收', () => {
  const cases = [
    '排查类任务不要拿可疑的提交直接当根因，应该先确认它在当前板型配置里是否真的生效',
    '以后示例里的称呼统一用「小助手」',
    '我习惯先看结论再看过程',
    '一律不要用 git add -A',
    '你并没有真的去读那个文件',
  ]
  for (const sentence of cases) {
    const verdict = classifySentence(sentence)
    assert.equal(verdict.accept, true, `应当收：${sentence}（reason=${verdict.reason}）`)
  }
})

test('classifySentence：纯情绪 → 丢（等他说出方向再记）', () => {
  assert.equal(classifySentence('我不满意').reason, 'emotion-only')
  assert.equal(classifySentence('这不行！').reason, 'emotion-only')
})

test('classifySentence：插件自身的问题 → 丢（进 RULES.md 不进记忆库）', () => {
  assert.equal(classifySentence('这个插件报错了，应该修一下').reason, 'plugin-issue')
  assert.equal(classifySentence('那个工具不生效，必须重启').reason, 'plugin-issue')
})

test('classifySentence：没有规范性语式 → 丢（这是"这轮干了什么"）', () => {
  assert.equal(classifySentence('我把那个文件改好了然后跑了一遍测试').reason, 'not-normative')
  assert.equal(classifySentence('今天排查了蓝牙问题').reason, 'not-normative')
})

test('classifySentence：细节占比过高 → 丢（剥完标识符就不成句了）', () => {
  const verdict = classifySentence('应该改 D:\\a\\b\\c.js 第 12 行 2026-12-08 那个 4f3f4a70a 提交')
  assert.equal(verdict.accept, false)
  assert.ok(['detail-only', 'too-much-detail', 'cue-lost-after-strip'].includes(verdict.reason), verdict.reason)
})

test('classifySentence：叙述"我做了什么" → 丢', () => {
  assert.equal(classifySentence('我已经改了那个开关，应该没问题了').reason, 'narrates-what-was-done')
})

test('classifySentence：空句子 → 丢', () => {
  assert.equal(classifySentence('').reason, 'empty')
  assert.equal(classifySentence('   ').reason, 'empty')
})

test('similarity：包含度——短句是长句的一部分就算重复', () => {
  assert.ok(similarity('报数字', '报数字不报形容词') >= 0.6)
  assert.ok(similarity('报数字不报形容词', '报数字') >= 0.6)
  assert.ok(similarity('先拆后做', '报数字不报形容词') < 0.3)
})

test('similarity：空串返回 0，不抛', () => {
  assert.equal(similarity('', '甲'), 0)
  assert.equal(similarity('甲', ''), 0)
  assert.equal(similarity('', ''), 0)
})

test('bigrams：中文按二元组切，去空白', () => {
  assert.deepEqual([...bigrams('甲乙丙')], ['甲乙', '乙丙'])
  assert.equal(bigrams('甲').size, 0)
})

test('extractFromMessage：一条消息里只挑出方向句，任务细节被丢掉', () => {
  const message = [
    '帮我把 D:\\work\\a.js 第 12 行改一下。',
    '以后示例里的称呼统一用「小助手」。',
    '这个插件报错了，应该修一下。',
    '我不满意。',
  ].join('\n')
  const { accepted, rejected } = extractFromMessage(message, [])
  assert.equal(accepted.length, 1)
  assert.equal(accepted[0].text, '以后示例里的称呼统一用「小助手」')
  assert.equal(accepted[0].duplicateOf, null)
  assert.ok(rejected.length >= 2)
})

test('extractFromMessage：与已有记忆太像 → 标 duplicateOf，不新增', () => {
  const existing = [{ id: 'abc', text: '报数字不报形容词' }]
  const { accepted } = extractFromMessage('以后报数字不报形容词。', existing)
  assert.equal(accepted.length, 1)
  assert.equal(accepted[0].duplicateOf, 'abc')
})

test('extractFromMessage：同一句重复出现只收一次', () => {
  const { accepted } = extractFromMessage('应该先看结论。应该先看结论。', [])
  assert.equal(accepted.length, 1)
})

test('isUserAuthored：必须同时是 kind=user 且带 clientTimeZone（客户端上下文）', () => {
  // 使用者亲手打的：带 clientTimeZone。
  assert.equal(isUserAuthored({ data: { source: { kind: 'user', rpcId: 'x', clientTimeZone: 'Etc/GMT-8' } } }), true)
  // guard-check 的自动自检：kind 也是 user，但没有 clientTimeZone。
  assert.equal(isUserAuthored({ data: { source: { kind: 'user', rpcId: 'guard-check-1796311072' } } }), false)
  // 子智能体任务：只有 kind。
  assert.equal(isUserAuthored({ data: { source: { kind: 'user' } } }), false)
  // 其它 kind 一律不算。
  assert.equal(isUserAuthored({ data: { source: { kind: 'agent-instructions', clientTimeZone: 'Etc/GMT-8' } } }), false)
  assert.equal(isUserAuthored({ data: { source: { kind: 'tool', clientTimeZone: 'Etc/GMT-8' } } }), false)
  assert.equal(isUserAuthored({ data: {} }), false)
  assert.equal(isUserAuthored(undefined), false)
})

test('isUserAuthored：role 不是 user 时不算', () => {
  assert.equal(isUserAuthored({ data: { role: 'assistant', source: { kind: 'user', clientTimeZone: 'Etc/GMT-8' } } }), false)
})

test('classifySentence：弱线索（以后/下次/我习惯）只在句首才算', () => {
  // 句首 → 收。
  assert.equal(classifySentence('以后示例里的称呼统一用「小助手」').accept, true)
  assert.equal(classifySentence('下次先看结论再看过程').accept, true)
  assert.equal(classifySentence('我习惯先看结论').accept, true)
  // 句中 → 丢（这是陈述，不是规矩）。
  const verdict = classifySentence('是的话我会根据以后的实际体验结果去判断这个能力')
  assert.equal(verdict.accept, false)
  assert.equal(verdict.reason, 'not-normative')
})

test('classifySentence：强线索不受位置限制', () => {
  assert.equal(classifySentence('这个方案应该先看结论').accept, true)
  assert.equal(classifySentence('你并没有真的去读那个文件').accept, true)
})

test('classifySentence：guard-check 的自检指令不会被当成规矩', () => {
  // 这句话有"不要…不要…"的强线索，但来源过滤会先挡掉；这里只验判据本身不误收整段。
  const verdict = classifySentence('不要调用任何工具，不要读写文件，不要改动任何东西')
  // 它确实命中强线索，所以判据层会收——**真正的防线是 isUserAuthored**。
  // 这条测试锁住"防线在哪一层"，防止以后有人把来源过滤删掉。
  assert.equal(verdict.accept, true)
})

test('messageText：字符串正文与内容块数组都能取', () => {
  assert.equal(messageText({ data: { content: '甲' } }), '甲')
  assert.equal(messageText({ data: { content: [{ type: 'text', text: '甲' }, { type: 'text', text: '乙' }] } }), '甲乙')
  assert.equal(messageText({ data: { message: { content: '丙' } } }), '丙')
  assert.equal(messageText({}), '')
})
