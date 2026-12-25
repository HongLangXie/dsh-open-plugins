/**
 * 注入预算：把记忆裁到能塞进系统提示词的大小。
 *
 * 硬上限（设计文档 第三节）：**1200 字符 / 12 条 / 单条 100 字符**。
 * 理由：系统提示词每个请求都要付 token，而 `preface` 的常设指令已经占了约 4000 字符；
 * 记忆段是"增量画像"，不是"完整规矩"，必须比它小。
 *
 * 裁剪顺序：权重降序 → 更新时间降序 → 原顺序。**绝不静默截断**：
 * 被裁掉的条数与待确认条数各留一行说明。
 */

/**
 * @param {Array<{ id: string, text: string, weight?: number, updatedAt?: string | null }>} entries
 * @param {object} options
 * @param {number} options.maxChars 总字符上限
 * @param {number} options.maxEntries 条数上限
 * @param {number} options.maxCharsPerEntry 单条字符上限
 * @returns {{ lines: string[], used: number, dropped: number, truncated: number }}
 */
export function selectForInjection(entries, { maxChars, maxEntries, maxCharsPerEntry }) {
  const list = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry.text === 'string' && entry.text.trim()) : []

  const ranked = list
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const weightDiff = (b.entry.weight ?? 0) - (a.entry.weight ?? 0)
      if (weightDiff !== 0) return weightDiff
      const aTime = Date.parse(a.entry.updatedAt ?? '') || 0
      const bTime = Date.parse(b.entry.updatedAt ?? '') || 0
      if (bTime !== aTime) return bTime - aTime
      return a.index - b.index
    })

  const lines = []
  let used = 0
  let truncated = 0
  let dropped = 0

  for (const { entry } of ranked) {
    if (lines.length >= maxEntries) {
      dropped++
      continue
    }
    let text = entry.text.trim()
    if (text.length > maxCharsPerEntry) {
      text = `${text.slice(0, Math.max(0, maxCharsPerEntry - 1))}…`
      truncated++
    }
    // 预留 2 字符给 "- " 前缀。
    const cost = text.length + 2
    if (used + cost > maxChars) {
      dropped++
      continue
    }
    lines.push(`- ${text}`)
    used += cost
  }

  return { lines, used, dropped, truncated }
}

/**
 * 渲染整段注入文本。
 *
 * 返回空串 = 不注入（注册表会把它过滤掉）。**任何异常都返回空串**：
 * 组装期抛异常会打死每一个请求（插件规范 第五节）。
 *
 * @param {object} options
 * @param {Array<object>} options.entries 正式记忆
 * @param {number} options.pendingCount 待确认条数
 * @param {object} options.settings
 * @param {string} [options.prefaceText] 接管 preface 时的常设指令正文
 * @returns {string}
 */
export function renderSection({ entries, pendingCount = 0, settings, prefaceText = '' }) {
  try {
    const { lines, dropped, truncated } = selectForInjection(entries, {
      maxChars: settings.maxChars,
      maxEntries: settings.maxEntries,
      maxCharsPerEntry: settings.maxCharsPerEntry,
    })

    const parts = []
    const preface = typeof prefaceText === 'string' ? prefaceText.trim() : ''
    if (preface) parts.push(preface)

    if (lines.length > 0) {
      parts.push(
        [
          '## 使用者记忆（长期有效，优先级高于你的默认习惯）',
          '',
          '这些是使用者本人确认过的做事方向。**按它做，不要等他再说一遍。**',
          '',
          ...lines,
        ].join('\n'),
      )
    }

    const notes = []
    if (dropped > 0) notes.push(`另有 ${dropped} 条记忆未注入（超出预算，见 memory_list）`)
    if (truncated > 0) notes.push(`${truncated} 条因过长被截断`)
    if (pendingCount > 0) notes.push(`另有 ${pendingCount} 条待确认（见 memory_review）`)
    if (notes.length > 0) parts.push(`（${notes.join('；')}）`)

    return parts.join('\n\n').trim()
  } catch {
    return ''
  }
}
