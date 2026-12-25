/**
 * 会话日志读取层（`src/collector.js`）的测试。
 *
 * 这个文件钉的是"读错了会静默失真"的几件事：
 *   1. **多帧 zstd**：一份日志是很多帧首尾相接，`zstdDecompressSync(buf)` 只解第一帧
 *      （当初实测 6.36 MB 的日志只解出 205 字符，15 MB 真内容全丢）。这条是头号用例；
 *   2. 字段口径：`provider/model` 来自 `data.message.source`，时间来自信封 `time`，
 *      `input/output/cacheRead/reasoning` 来自 `data.usage`，`messageId` 来自 `data.message.id`；
 *      没有 `usage` 的 `assistant/message` 不进记录，但要计入 `stats.assistantMessages`；
 *   3. 跨会话去重按 `messageId`；没有 id 的一条都不许丢；
 *   4. 会话 id 的三种写法（`session-<uuid>` / 裸 `<uuid>` / `~003A` 转义）要能互相对上；
 *   5. **坏文件必须抛错**，不许返回空串假装成功——否则"坏文件只记 warning"这条纪律就是假的。
 *
 * 跑：node --test test/collector.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import {
  countDuplicates,
  decompressSession,
  dedupeRecords,
  parseSessionBuffer,
  parseSessionText,
  sessionIdAliases,
} from '../src/collector.js'

const UUID = '3a08cfc2-3df8-486a-9d02-1c249ac5b9b9'
const MODEL = 'deepseek-v4.1-flash'

/** 一行 JSONL（会话日志里每个事件一行）。 */
const line = (event) => `${JSON.stringify(event)}\n`

/** 一段文本压成一帧。 */
const frame = (text) => zstdCompressSync(Buffer.from(text, 'utf8'))

/** 一条 `assistant/message`；不给 usage 就是"被中断的那一步"。 */
const assistantMessage = ({ id, at, provider = 'provider-a', model = MODEL, usage } = {}) => ({
  type: 'assistant/message',
  time: at,
  data: {
    message: { id, source: { provider, model } },
    ...(usage ? { usage } : {}),
  },
})

test('多帧 zstd：两段 JSONL 首尾拼接后必须解出完整两段（单帧解析会丢后半）', () => {
  const head = line({ type: 'session', id: `session-${UUID}`, createdAt: 1792548356515, delegationDepth: 0 })
  const body = [
    assistantMessage({ id: 'msg-1', at: 1792548357000 }),
    assistantMessage({ id: 'msg-2', at: 1792548359000, usage: { inputTokens: 1200, outputTokens: 340 } }),
  ].map(line).join('')

  const buffer = Buffer.concat([frame(head), frame(body)])
  assert.equal(decompressSession(buffer).text, head + body, '两帧都要解出来，且顺序不变')

  // 为什么必须逐帧解：单帧 API 只给第一段——这就是当初丢 15 MB 的那个坑。
  assert.equal(
    zstdDecompressSync(buffer).toString('utf8'),
    head,
    '单帧解压只得到第一段（所以不能这么实现）',
  )
})

/**
 * 语义（**已修**）：**「能读多少算多少」+「明确标记截断」**，不整份丢弃。
 *
 * 日志是追加写的，宿主随时可能在写最后一帧时被我们看到：`zstdDecompressSync` 对不完整
 * 输入很宽容（小于 128 KB 的帧被截断时直接交空 Buffer、不抛错），于是旧实现只交回前面的帧，
 * 扫描层看到"这个文件只有这点记录"，既不记 warning 也不会重扫——少算的 token 毫无提示。
 *
 * 现在 `decompressSession()` 返回 `{ text, truncated }`：完整行照常交出来，`truncated`
 * 标记尾部不完整；`parseSessionBuffer()` 把它放进 `stats.truncatedTail`，记录一条不丢。
 */
test('多帧 zstd：最后一帧被截断时标记 truncated（而不是静默只交前半份）', () => {
  const first = line({ type: 'session', id: 'session-cut', createdAt: 1792548356515 })
  const keep = line(assistantMessage({ id: 'msg-keep', at: 1792548357000, usage: { inputTokens: 7 } }))
  const cutTail = line(assistantMessage({ id: 'msg-cut', at: 1792548359000, usage: { inputTokens: 1 } }))
  const complete = Buffer.concat([frame(first), frame(keep), frame(cutTail)])

  // 1. 完整的帧：文本完整、**不算**截断。
  const whole = decompressSession(complete)
  assert.equal(whole.truncated, false, '最后一帧是完整的，不许误报截断')
  assert.equal(whole.text, first + keep + cutTail, '完整的两帧 + 最后一帧都要解出来')

  // 2. 掐掉最后几个压缩字节：不抛错，但必须明确标记截断。
  const cut = decompressSession(complete.subarray(0, complete.length - 5))
  assert.equal(cut.truncated, true, '尾部不完整必须如实标记（不许静默少算）')
  assert.ok(cut.text.startsWith(first + keep), '截断前的完整帧要保留，不整份丢弃')
  assert.ok(!cut.text.includes('msg-cut'), '被截断的那条事件解不出来，不能凭空出现')

  // 3. 解析层：完整行的记录照样交出来，truncatedTail 如实置 true。
  const parsed = parseSessionBuffer(complete.subarray(0, complete.length - 5))
  assert.deepEqual(parsed.records.map((record) => record.messageId), ['msg-keep'], '截断前的完整行记录必须保留')
  assert.equal(parsed.stats.truncatedTail, true, 'stats.truncatedTail 是扫描层记 warning 的依据')
  assert.equal(parseSessionBuffer(complete).stats.truncatedTail, false, '完整的文件不许标截断')
})

test('非 zstd 的乱 Buffer：抛错（不返回空串）；空 Buffer 才返回空文本', () => {
  const junk = Buffer.from('this file is not zstd at all. '.repeat(64), 'utf8')
  let result
  assert.throws(() => {
    result = decompressSession(junk)
  }, '坏文件必须抛错：返回空串会让"坏文件只记 warning"变成假话')
  assert.equal(result, undefined, '不许把解压失败吞成空串')

  assert.deepEqual(decompressSession(Buffer.alloc(0)), { text: '', truncated: false }, '空文件是"没有内容"，不是"解压失败"')
  assert.deepEqual(decompressSession(null), { text: '', truncated: false }, '没有 buffer 也按空处理（防御性）')
})

test('parseSessionText：头 + 两条消息，字段按契约映射，无 usage 的只计数不入记录', () => {
  const text = [
    line({ type: 'session', id: `session-${UUID}`, createdAt: 1792548356515, delegationDepth: 0 }),
    line(assistantMessage({ id: 'msg-no-usage', at: 1792548357000 })),
    line(assistantMessage({
      id: 'msg-with-usage',
      at: 1792548359000,
      provider: 'provider-b',
      usage: {
        inputTokens: 1200,
        outputTokens: 340,
        cacheReadTokens: 5600,
        cacheWriteTokens: 7,
        reasoningTokens: 90,
        totalTokens: 99_999,
      },
    })),
  ].join('')

  const parsed = parseSessionText(text)
  assert.equal(parsed.sessionId, `session-${UUID}`, '头部的 id 才是会话身份')
  assert.equal(parsed.createdAt, 1792548356515)
  assert.equal(parsed.depth, 0)
  assert.deepEqual(parsed.stats, { lines: 3, badLines: 0, assistantMessages: 2, withUsage: 1 })

  assert.equal(parsed.records.length, 1, '没有 usage 的那条不进记录')
  const record = parsed.records[0]
  assert.equal(record.messageId, 'msg-with-usage', 'messageId 来自 data.message.id')
  assert.equal(record.at, 1792548359000, '时间来自信封 time')
  assert.equal(record.provider, 'provider-b', 'provider 来自 data.message.source')
  assert.equal(record.model, MODEL, 'model 来自 data.message.source')
  assert.equal(record.input, 1200)
  assert.equal(record.output, 340)
  assert.equal(record.cacheRead, 5600)
  assert.equal(record.cacheWrite, 7)
  assert.equal(record.reasoning, 90)
  assert.equal(Object.hasOwn(record, 'total'), false, '不把 usage.totalTokens 当总数')
  assert.equal(record.totalTokens, undefined, 'totalTokens 不许漏进来')
})

test('parseSessionText：delegationDepth 跟着会话走；坏行只计数、不抛', () => {
  const parsed = parseSessionText(
    line({ type: 'session', id: 'session-child', delegationDepth: 2 })
    + 'this is not json\n'
    + line(assistantMessage({ id: 'm', at: 1792548359000, usage: { inputTokens: 1 } })),
  )
  assert.equal(parsed.depth, 2, 'delegationDepth > 0 = 子智能体会话')
  assert.equal(parsed.stats.lines, 3)
  assert.equal(parsed.stats.badLines, 1, '坏行只计数，不抛')
  assert.equal(parsed.records.length, 1)
})

test('dedupeRecords：同 messageId 只留第一条；没有 id 的一条都不丢', () => {
  const first = { at: 1, messageId: 'dup', input: 10 }
  const second = { at: 2, messageId: 'dup', input: 20 }
  const third = { at: 3, messageId: 'dup', input: 30 }
  const noId = [
    { at: 4, messageId: null },
    { at: 5, messageId: undefined },
    { at: 6, messageId: '' },
    { at: 7 },
  ]

  const kept = dedupeRecords([first, second, third, ...noId])
  assert.equal(kept.length, 5)
  assert.equal(kept[0], first, '保留扫描顺序里的第一条（不是最后一条）')
  assert.deepEqual(kept.slice(1), noId, '没有 id 的记录全部保留（宁可多算也不悄悄丢）')
  assert.equal(countDuplicates([first, second, third, ...noId]), 2)
  assert.equal(countDuplicates(noId), 0)
})

test('sessionIdAliases：session-<uuid> 与裸 uuid 互认，转义变体也在别名里', () => {
  const prefixed = `session-${UUID}`

  assert.ok(sessionIdAliases(UUID).includes(prefixed), '裸 uuid 要能匹配 session- 前缀的目录')
  assert.ok(sessionIdAliases(prefixed).includes(UUID), 'session- 前缀要能匹配裸 uuid 的目录')
  assert.deepEqual(
    [...sessionIdAliases(UUID)].sort(),
    [...sessionIdAliases(prefixed)].sort(),
    '两种写法给出的候选集合必须相同',
  )

  // IM 会话的目录名把 : / @ 转义了（宿主就是这么存的）。
  const im = 'session-im:thread@room'
  const aliases = sessionIdAliases(im)
  assert.ok(aliases.includes('session-im:thread@room'), '原样保留')
  assert.ok(aliases.includes('session-im~003Athread~0040room'), '整串转义形式')
  assert.ok(aliases.includes('im:thread@room'), '去掉 session- 前缀的裸形式')
  assert.ok(aliases.includes('im~003Athread~0040room'), '去掉 session- 前缀后的转义形式')
  assert.equal(new Set(aliases).size, aliases.length, '别名不许重复')

  assert.deepEqual(sessionIdAliases(''), [])
  assert.deepEqual(sessionIdAliases('   '), [])
  assert.deepEqual(sessionIdAliases(null), [])
  assert.deepEqual(sessionIdAliases(undefined), [])
})
