/**
 * `cordis.patch.yml` 的**结构校验**（零依赖，不解析 YAML 语义）。
 *
 * ## 为什么"看起来像"不够
 *
 * 宿主启动时要求这个文件是**顶层 YAML 数组、且每个元素是 mapping**，否则直接抛
 * `must be a top-level YAML array of loader patch entries` / `entry N ... must be a mapping`
 * —— 后果是 **DSH 完全打不开**，连"关掉所有插件"都救不了（坏的是 patch 文件本身）。
 *
 * 旧判据只看"首行有效内容是不是 `-` 或 `[`"，于是下面这些都会通过并被写进 profile：
 *
 *   - `---`（YAML 文档分隔符）
 *   - `- foo` / `- foo\n- bar`（列表，但元素是标量不是 mapping）
 *   - `[1,2,3]`（数组，但元素是数字）
 *   - markdown 列表
 *   - **被截断的真实 patch**（尾部停在半截）
 *
 * 自愈把这种文件写回 profile = 亲手制造下一次"打不开"。
 *
 * ## 只回答"形状"，不回答"内容够不够"
 *
 * `[]` 是**合法形状**（宿主自己的 profile 模板就是它，`Array.isArray([])` 为真、
 * 零个元素无需校验），所以这里给 `ok:true, entries:0`。
 * "0 个条目要不要接受"是**调用方**的事：
 *
 *   - `restorePatch`（恢复候选）→ 必须额外拒绝 0 条目（恢复成空配置 = 配置全丢）；
 *   - `judgeHealth`（健康快照）→ 同样不该把空配置存成"健康"；
 *   - `doctor`（体检）→ 必须接受，否则会对能正常打开的 profile 报假警报。
 *
 * ## 只做结构判断，不解析值
 *
 * 这个文件允许 `!!js` 表达式（宿主文档明写），所以**不解析任何值**：
 * 只判断"顶层是不是列表 / 每个条目是不是 mapping / 有没有 id|insert|merge /
 * 引号与括号是否闭合"。`!!js >` 这类块标量的内容整段跳过
 * （它属于上一个 key 的值，里面的引号与括号不算结构）。
 */

/** 宿主只认这几种 patch 形状（每个条目至少要有其中一个键）。 */
const PATCH_KEYS = new Set(['id', 'insert', 'merge'])

/** 统一构造失败结果（`entries` 恒为 0：形状都不合法，谈不上条目数）。 */
function fail(reason) {
  return { ok: false, reason, entries: 0 }
}

/** 行首缩进宽度（空格与制表符各算 1）。 */
function indentOf(line) {
  let width = 0
  while (width < line.length && (line[width] === ' ' || line[width] === '\t')) width += 1
  return width
}

/**
 * 从一行内容里读出 mapping 的 key，并记到条目上。
 *
 * 嵌套序列项（`    - id: xxx`）先剥掉前导 `- ` 再读 key —— 宿主认的是 mapping 里的键，
 * 不是"这一行以什么开头"。
 *
 * @param {{ hasMapping: boolean, hasPatchKey: boolean }} entry
 * @param {string} content 已 trim 的一行
 */
function noteKey(entry, content) {
  const text = /^-\s/.test(content) ? content.slice(1).trim() : content
  const match = /^([^\s:#][^:]*?)\s*:(\s|$)/.exec(text)
  if (!match) return
  entry.hasMapping = true
  if (PATCH_KEYS.has(match[1].trim())) entry.hasPatchKey = true
}

/** 这一行是不是块标量的开头（`key: |` / `key: >` / `key: !!js >`）。 */
function isBlockStart(trimmed) {
  return /(?:^|[:\s])[|>][+-]?\s*$/.test(trimmed)
}

/** 这一行是不是"悬空的 key"（`  config:` 后面什么都没有）。 */
function isDanglingKey(trimmed) {
  if (!trimmed) return false
  return /^[^\s:#][^:]*:\s*$/.test(trimmed)
}

/**
 * 扫一行里的引号与 `[]{}` 配对（跳过注释与字符串内部）。
 *
 * 状态跨行保留：YAML 的引号标量可以跨行，所以"这一行没闭合"不等于"文件没闭合"，
 * 只有扫到文件末尾还没闭合才算错。
 *
 * @param {string} line
 * @param {{ stack: string[], quote: string | null, escaped: boolean }} state
 * @returns {string | null} 出错原因；没问题返回 null
 */
function scanLine(line, state) {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]

    if (state.quote === '"') {
      if (state.escaped) {
        state.escaped = false
        continue
      }
      if (ch === '\\') {
        state.escaped = true
        continue
      }
      if (ch === '"') state.quote = null
      continue
    }

    if (state.quote === "'") {
      if (ch === "'") {
        // YAML 单引号里用 '' 表示一个单引号
        if (line[i + 1] === "'") {
          i += 1
          continue
        }
        state.quote = null
      }
      continue
    }

    if (ch === '#') {
      // YAML 注释：`#` 在行首或前面是空白时才开始注释
      if (i === 0 || /\s/.test(line[i - 1])) return null
      continue
    }

    if (ch === '"' || ch === "'") {
      state.quote = ch
      continue
    }

    if (ch === '[' || ch === '{') {
      state.stack.push(ch)
      continue
    }

    if (ch === ']' || ch === '}') {
      const open = state.stack.pop()
      if (!open) return `多余的 ${ch}`
      if ((ch === ']' && open !== '[') || (ch === '}' && open !== '{')) return `括号不配对（${open} … ${ch}）`
    }
  }
  return null
}

/**
 * 在"行内数组"文本里找到与开头 `[` 配对的 `]`。
 *
 * @param {string} text 从首个有效行开始的全文
 * @returns {{ end?: number, error?: string }}
 */
function findFlowArrayEnd(text) {
  const state = { stack: [], quote: null, escaped: false }
  let inComment = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]

    if (inComment) {
      if (ch === '\n') inComment = false
      continue
    }

    if (state.quote === '"') {
      if (state.escaped) state.escaped = false
      else if (ch === '\\') state.escaped = true
      else if (ch === '"') state.quote = null
      continue
    }

    if (state.quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1
        else state.quote = null
      }
      continue
    }

    if (ch === '#') {
      if (i === 0 || /\s/.test(text[i - 1])) inComment = true
      continue
    }

    if (ch === '"' || ch === "'") {
      state.quote = ch
      continue
    }

    if (ch === '[' || ch === '{') {
      state.stack.push(ch)
      continue
    }

    if (ch === ']' || ch === '}') {
      const open = state.stack.pop()
      if (!open) return { error: `多余的 ${ch}` }
      if ((ch === ']' && open !== '[') || (ch === '}' && open !== '{')) return { error: `括号不配对（${open} … ${ch}）` }
      if (!state.stack.length) return { end: i }
    }
  }

  if (state.quote) return { error: `有未闭合的引号（${state.quote}）` }
  return { error: '有未闭合的括号（[）' }
}

/**
 * 按顶层逗号切开行内数组的内容（尊重引号与嵌套括号）。
 *
 * @param {string} body `[` 与 `]` 之间的文本
 * @returns {string[]} 每个元素（已 trim，空元素被丢掉）
 */
function splitFlowElements(body) {
  const parts = []
  let current = ''
  let depth = 0
  let quote = null
  let escaped = false

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]

    if (quote === '"') {
      current += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
      continue
    }

    if (quote === "'") {
      current += ch
      if (ch === "'") {
        if (body[i + 1] === "'") {
          current += body[i + 1]
          i += 1
        } else {
          quote = null
        }
      }
      continue
    }

    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }

    if (ch === '[' || ch === '{') {
      depth += 1
      current += ch
      continue
    }

    if (ch === ']' || ch === '}') {
      depth -= 1
      current += ch
      continue
    }

    if (ch === ',' && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }

    current += ch
  }

  parts.push(current)
  return parts.map((part) => part.trim()).filter((part) => part.length > 0)
}

/**
 * 校验"行内数组"形状（`[]` / `[{...}, {...}]`）。
 *
 * `[]` 是合法形状（宿主模板就是它）→ `ok:true, entries:0`；
 * `[1,2,3]` 的元素不是 mapping → 拒绝（宿主会抛 `entry N ... must be a mapping`）。
 *
 * @param {string[]} lines
 * @param {number} firstIndex 首个有效行的下标
 * @returns {{ ok: boolean, reason: string, entries: number }}
 */
function checkFlowArray(lines, firstIndex) {
  const text = lines.slice(firstIndex).join('\n')
  const found = findFlowArrayEnd(text)
  if (found.error) return fail(found.error)

  const body = text.slice(1, found.end)
  const elements = splitFlowElements(body)

  for (let index = 0; index < elements.length; index += 1) {
    const element = elements[index]
    if (!element.startsWith('{') || !element.endsWith('}')) {
      return fail(`第 ${index + 1} 个元素不是 mapping（${JSON.stringify(element.slice(0, 40))}）`)
    }
    const inner = element.slice(1, -1)
    if (!/(?:^|[,{\s])(id|insert|merge)\s*:/.test(inner)) {
      return fail(`第 ${index + 1} 个元素没有 id / insert / merge 键`)
    }
  }

  // `]` 之后只允许空行与注释
  const rest = text.slice(found.end + 1)
  for (const raw of rest.split(/\r?\n/)) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    return fail(`顶层数组之后还有内容（${JSON.stringify(trimmed.slice(0, 40))}）`)
  }

  return { ok: true, reason: '', entries: elements.length }
}

/**
 * 判断一段文本的**形状**能不能安全写进 `cordis.patch.yml`。
 *
 * 判据（按顺序，任一条不满足就 `ok:false`）：
 *
 * 1. 空文件 / 只有注释 → 拒绝；
 * 2. 去掉 BOM、跳过空行与 `#` 注释后，**第一个有效行必须以 `- ` 或 `-` 开头**
 *    （`---` / 任何标量开头都拒绝）；以 `[` 开头的走行内数组分支：
 *    `[]` 通过（0 条目），元素不是 mapping 的拒绝；
 * 3. 顶层每个 `- ` 行开启一个条目，**每个条目至少要有一行 `key: value`**
 *    （`- id: xxx` / `- insert:` / `- merge:`，或紧随其后的缩进行里有 `key:`）；
 *    纯标量条目（`- foo`）拒绝；
 * 4. **截断检测**：最后一个非空行不能是悬空的 key，引号与 `[]{}` 必须闭合；
 * 5. 每个条目至少要有一个 `id:` / `insert:` / `merge:` 键。
 *
 * @param {string} text
 * @returns {{ ok: boolean, reason: string, entries: number }}
 *   `entries` 是顶层列表项数（`[]` 为 0）。**要不要接受 0 条目由调用方决定**：
 *   恢复/健康快照必须拒绝，体检必须接受。
 */
export function isValidPatchList(text) {
  if (typeof text !== 'string') return fail('内容不是字符串')
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)

  // 1. 找第一个有效行（跳过空行与注释）
  let firstIndex = -1
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    firstIndex = i
    break
  }
  if (firstIndex === -1) return fail('文件为空或只有注释')

  const firstLine = lines[firstIndex]
  const firstTrimmed = firstLine.trim()

  // 2a. 行内数组：`[]` 合法（0 条目），`[1,2,3]` 元素不是 mapping → 拒绝
  if (firstTrimmed.startsWith('[')) return checkFlowArray(lines, firstIndex)

  // 2b. 顶层必须是块列表：`-` 后面要么是空白要么直接结束（`---` 不算）
  if (!/^-(?:\s|$)/.test(firstTrimmed)) {
    return fail(`顶层不是 YAML 列表（首行有效内容是 ${JSON.stringify(firstTrimmed.slice(0, 40))}）`)
  }

  const baseIndent = indentOf(firstLine)
  const entries = []
  const balance = { stack: [], quote: null, escaped: false }
  let blockIndent = -1
  let lastStructural = ''

  for (let i = firstIndex; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()

    // 块标量内部：整段跳过（里面的引号/括号属于值，不是结构）
    if (blockIndent >= 0) {
      if (!trimmed) continue
      if (indentOf(line) > blockIndent) continue
      blockIndent = -1
    }
    if (!trimmed) continue
    if (trimmed.startsWith('#')) continue

    const indent = indentOf(line)
    const balanceError = scanLine(line, balance)
    if (balanceError) return fail(`第 ${i + 1} 行：${balanceError}`)

    // 3. 顶层列表项：开启一个新条目
    if (indent === baseIndent && /^-(\s|$)/.test(trimmed)) {
      const body = trimmed.slice(1).trim()
      const entry = { line: i + 1, hasMapping: false, hasPatchKey: false }
      entries.push(entry)
      if (body) noteKey(entry, body)
      lastStructural = trimmed
      if (isBlockStart(trimmed)) blockIndent = indent
      continue
    }

    // 条目内部的缩进行：mapping 内容
    if (indent > baseIndent) {
      const entry = entries[entries.length - 1]
      if (!entry) return fail(`第 ${i + 1} 行：列表项之前出现了缩进内容`)
      noteKey(entry, trimmed)
      lastStructural = trimmed
      if (isBlockStart(trimmed)) blockIndent = indent
      continue
    }

    return fail(`第 ${i + 1} 行：顶层出现了非列表项内容（${JSON.stringify(trimmed.slice(0, 40))}）`)
  }

  // 4. 截断检测：引号 / 括号 / 悬空 key
  if (balance.quote) return fail(`有未闭合的引号（${balance.quote}）`)
  if (balance.stack.length) return fail(`有未闭合的括号（${balance.stack.join('')}）`)
  if (isDanglingKey(lastStructural)) {
    return fail(`文件尾部停在悬空的 key 上（${JSON.stringify(lastStructural)}），疑似被截断`)
  }

  if (!entries.length) return fail('没有任何列表项')

  // 3 + 5. 每个条目必须是 mapping，且带宿主认的键
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (!entry.hasMapping) {
      return fail(`第 ${index + 1} 个列表项（第 ${entry.line} 行）是纯标量，不是 mapping`)
    }
    if (!entry.hasPatchKey) {
      return fail(`第 ${index + 1} 个列表项（第 ${entry.line} 行）没有 id / insert / merge 键`)
    }
  }

  return { ok: true, reason: '', entries: entries.length }
}
