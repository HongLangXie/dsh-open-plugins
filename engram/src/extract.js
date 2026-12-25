/**
 * 自动学习：从使用者自己的话里提取「方向」，不是「这轮干了什么」。
 *
 * 这是整个插件最需要克制的地方。需求是：不记录本轮出了什么错、哪行代码写错了、
 * 错误的代码是怎么修复的，而是记录"打算按某种方案去做，但使用者希望采用哪一类方案"——
 * 记方向，而不是记细节。
 *
 * 所以判据是**五道闸门，全过才收**（设计文档 第二节）：
 *   1. 来源必须是使用者自己说的话（`source.kind === 'user'`）；
 *   2. 必须是规范性语式（应该 / 不要…要… / 以后 / 我习惯 / 一律 …）；
 *   3. 剥掉具体标识符（提交号、文件名、行号、日期、错误码、设备号）之后**仍然是完整规则**；
 *   4. 是"怎么做"而不是"做了什么"；
 *   5. 与已有条目不够像（否则交给去重，不新增）。
 *
 * 宁可少记，不要记错：任何一道闸门拿不准就丢。
 */

/**
 * 规范性语式，分两档。
 *
 * **强线索**：出现即说明"在讲规矩"，位置不限。
 * **弱线索**：日常对话里到处都是（"以后""下次""我习惯"），**必须出现在句首**才算——
 * 否则像"到时候再根据实际体验结果判断"这类普通陈述句会被当成规矩记下来。
 *
 * 这条是真 bug 修出来的：弱线索不限位置时，一句普通陈述被写进了记忆库。
 */
const STRONG_CUES = [
  /不是[^。！？\n]{0,40}而是/,
  /应该/,
  /不要[^。！？\n]{0,40}要/,
  /别(再|总|老是|把|拿|用|自己|为了)/,
  /一律/,
  /必须/,
  /禁止/,
  /优先/,
  /宁可[^。！？\n]{0,40}也不要/,
  /你(并没有|没有|不该|不该再)/,
  /我说过/,
  /不符合/,
  /(^|[^a-z])(always|never|should|must|don't|do not)([^a-z]|$)/i,
]

/** 弱线索：只在句首有效。 */
const WEAK_CUES_AT_START = [
  /^(以后|下次|往后|今后)/,
  /^记住/,
  /^我(习惯|要求|希望|要的是|不喜欢|更愿意)/,
]

/** 兼容旧名字（测试与文档里用过）。 */
const NORMATIVE_CUES = [...STRONG_CUES, ...WEAK_CUES_AT_START]

/**
 * 这句话里有没有"在讲规矩"的语式。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function hasNormativeCue(text) {
  const value = String(text ?? '')
  if (STRONG_CUES.some((pattern) => pattern.test(value))) return true
  return WEAK_CUES_AT_START.some((pattern) => pattern.test(value))
}

/** 具体标识符：出现得越多，越说明这是"细节"而不是"方向"。 */
const IDENTIFIER_PATTERNS = [
  /\b[0-9a-f]{7,40}\b/g, // 提交号 / 哈希
  /[A-Za-z]:\\[^\s，。；]*/g, // Windows 绝对路径
  /(?:^|\s)\/(?:[\w.-]+\/)+[\w.-]*/g, // POSIX 路径
  /\b[\w-]+\.(?:js|mjs|cjs|ts|tsx|json|md|yml|yaml|py|c|h|cpp|txt|log|zip|png|jpg)\b/g, // 文件名
  /第\s*\d+\s*[行条个]/g, // 行号 / 序号
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})?/g, // 日期时间
  /\bCOM\d+\b/gi, // 串口
  /\b[A-Z][A-Z0-9_]{3,}\b/g, // 错误码 / 宏名（全大写）
  /\b\d+(?:\.\d+)?\s*(?:ms|s|秒|分钟|MB|KB|GB|字节|字符|行)\b/g, // 带单位的数字
]

/** 插件自身的问题：不进记忆库，进 `RULES.md` 候选（使用者明确要求）。 */
const PLUGIN_ISSUE = /(插件|工具|这个功能|它)([^。！？\n]{0,20})(报错|崩|不好用|有问题|不生效|没生效|失效|卡住|失败)/

/** 纯情绪、没有方向：等他说出方向再记。 */
const EMOTION_ONLY = /^(我不满意|这不行|不对|错了|不行|太差|不好)[。！？!?]*$/

/**
 * 句子长度下限。
 *
 * 6 个汉字已经能是一条完整的方向（「应该先看结论」正好 6 个），
 * 再短就多半是「太短」「不行」这类碎片，交给情绪闸门处理。
 */
const MIN_SENTENCE_CHARS = 6
/** 上限：超过 200 字的多半是整段叙述，不是一句方向。 */
const MAX_SENTENCE_CHARS = 200

/**
 * 把一段话切成候选句子。
 *
 * 长消息里往往只有一句是方向，其余都是任务细节——所以按句判，不按整条消息判。
 *
 * @param {unknown} raw
 * @returns {Array<string>}
 */
export function splitSentences(raw) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n')
  return text
    .split(/[。！？!?\n；;]+/)
    .map((part) => part.replace(/^[\s\-*+>]+/, '').trim())
    .filter((part) => part.length >= MIN_SENTENCE_CHARS && part.length <= MAX_SENTENCE_CHARS)
}

/**
 * 剥掉具体标识符，返回剩下的文本。
 *
 * @param {string} text
 * @returns {string}
 */
export function stripIdentifiers(text) {
  let out = String(text ?? '')
  for (const pattern of IDENTIFIER_PATTERNS) out = out.replace(pattern, ' ')
  return out.replace(/\s+/g, ' ').trim()
}

/**
 * 判一条句子是不是「方向」。
 *
 * @param {string} sentence
 * @returns {{ accept: boolean, reason: string, text?: string }}
 */
export function classifySentence(sentence) {
  const text = String(sentence ?? '').trim()
  if (!text) return { accept: false, reason: 'empty' }
  if (EMOTION_ONLY.test(text)) return { accept: false, reason: 'emotion-only' }
  if (PLUGIN_ISSUE.test(text)) return { accept: false, reason: 'plugin-issue' }

  // 闸门 2：规范性语式。
  if (!hasNormativeCue(text)) return { accept: false, reason: 'not-normative' }

  // 闸门 3：剥掉标识符之后还得是完整规则。
  const stripped = stripIdentifiers(text)
  if (stripped.length < MIN_SENTENCE_CHARS) return { accept: false, reason: 'detail-only' }
  if (stripped.length < text.length * 0.6) return { accept: false, reason: 'too-much-detail' }
  if (!hasNormativeCue(stripped)) return { accept: false, reason: 'cue-lost-after-strip' }

  // 闸门 4：讲的是做法/顺序/边界，不是本轮结果。
  if (/^(我|我们)(已经|刚刚|刚才)?(做|改|修|跑|试|提交|删|加)了/.test(stripped)) {
    return { accept: false, reason: 'narrates-what-was-done' }
  }

  return { accept: true, reason: 'ok', text: stripped }
}

/**
 * 字符二元组集合。中文没有空格，按词切不可靠，二元组是最稳的近似。
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function bigrams(text) {
  const clean = String(text ?? '').replace(/\s+/g, '')
  const out = new Set()
  for (let i = 0; i + 1 < clean.length; i++) out.add(clean.slice(i, i + 2))
  return out
}

/**
 * 包含度相似：`|A∩B| / min(|A|,|B|)`。
 *
 * 用包含度而不是 Jaccard，是因为"短句是长句的一部分"应该算重复——
 * 先用较短的标签式说法、后来扩展成更完整表述时，后者应视为前者的细化，不该并存两条。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} 0..1
 */
export function similarity(a, b) {
  const left = bigrams(a)
  const right = bigrams(b)
  if (left.size === 0 || right.size === 0) return 0
  let hit = 0
  for (const gram of left) if (right.has(gram)) hit++
  return hit / Math.min(left.size, right.size)
}

/**
 * 从一条使用者消息里提取候选方向。
 *
 * @param {unknown} content 消息正文
 * @param {Array<{ id: string, text: string }>} existing 已有记忆（用于闸门 5）
 * @param {{ threshold?: number }} [options]
 * @returns {{ accepted: Array<{ text: string, duplicateOf: string | null }>, rejected: Array<{ text: string, reason: string }> }}
 */
export function extractFromMessage(content, existing = [], { threshold = 0.6 } = {}) {
  const accepted = []
  const rejected = []
  const seen = new Set()

  for (const sentence of splitSentences(content)) {
    const verdict = classifySentence(sentence)
    if (!verdict.accept) {
      rejected.push({ text: sentence, reason: verdict.reason })
      continue
    }
    const text = verdict.text
    if (seen.has(text)) continue
    seen.add(text)

    // 闸门 5：与已有记忆太像就不新增（调用方负责提升权重）。
    let duplicateOf = null
    for (const entry of existing) {
      if (similarity(text, entry.text) >= threshold) {
        duplicateOf = entry.id
        break
      }
    }
    accepted.push({ text, duplicateOf })
  }

  return { accepted, rejected }
}

/**
 * 这条消息是不是使用者**亲手打的**。
 *
 * 只查 `source.kind === 'user'` 是不够的——**别的插件也用这个 kind 往会话里投消息**。
 * 真机上实测到三种来源，形状不同：
 *
 * | 来源 | `source` |
 * | :--- | :--- |
 * | 使用者亲手打的 | `{ kind: 'user', rpcId: '<uuid>', clientTimeZone: 'Etc/GMT-8' }` |
 * | `guard-check` 的自动自检 | `{ kind: 'user', rpcId: 'guard-check-1796311072' }` |
 * | 子智能体任务 | `{ kind: 'user' }` |
 *
 * 所以判据是**两个都成立**：`kind === 'user'` **且** 带 `clientTimeZone`。
 * 后者只有"人在客户端里发消息"才会带——它是宿主 `user/message` 的客户端上下文。
 *
 * 这条是真 bug 修出来的：只查 `kind` 时，`guard-check` 的自检指令
 * （「不要调用任何工具，不要读写文件，不要改动任何东西」）被当成使用者的规矩写进了记忆库。
 *
 * @param {object | undefined} event `user/message` 事件
 * @returns {boolean}
 */
export function isUserAuthored(event) {
  const source = event?.data?.source
  if (source?.kind !== 'user') return false
  const role = event?.data?.role
  if (role !== undefined && role !== 'user') return false
  // 客户端上下文：只有人在客户端里发消息才带。
  const zone = source?.clientTimeZone
  return typeof zone === 'string' && zone.trim().length > 0
}

/**
 * 从 `user/message` 事件里取正文。
 *
 * @param {object | undefined} event
 * @returns {string}
 */
export function messageText(event) {
  const content = event?.data?.content ?? event?.data?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('')
  return ''
}
