/**
 * 压缩与整合：记忆多了要能合并去重、滚动归档，不能无限膨胀。
 *
 * 两条判据（都刻意保守——宁可两条并存，也不要合错）：
 * 1. **合并**：两条相似度 ≥ `consolidateThreshold`（默认 0.75）且**没有各自独有的判别词**时，
 *    保留权重高的那条，另一条进归档。两侧各带自己的判别词 = 适用条件不同，两条都留。
 * 2. **归档**：条目数超过 `maxTotalEntries` 时，从权重最低、最久没更新的开始归档。
 *
 * 归档是**只增不删**的 `archive.md`：合并掉的原文永远能查回来。
 */
import { bigrams, similarity } from './extract.js'
import { normalizeEntry } from './parse.js'

/**
 * 判别词：标识符、数字、引号里的字面量。
 *
 * 引号先当分隔符剥掉、再切词——这样 `` `BEGIN IMMEDIATE` `` 会切成 `begin` / `immediate`
 * 两个词，而不是整段当一个词。切细了判据更准：一侧多出任何一个词就说明适用条件不同。
 */
const DISCRIMINATOR = /[A-Za-z_][A-Za-z0-9_]{2,}|\d+/g
const QUOTE_CHARS = /[`「」"'“”]/g

/**
 * 取一条记忆的判别词集合。
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function discriminators(text) {
  const out = new Set()
  const matches = String(text ?? '').replace(QUOTE_CHARS, ' ').match(DISCRIMINATOR)
  if (matches) for (const match of matches) out.add(match.toLowerCase())
  return out
}

/**
 * 两条记忆是不是"同一件事的两种说法"。
 *
 * @param {string} a
 * @param {string} b
 * @param {number} threshold
 * @returns {boolean}
 */
export function isSameProposition(a, b, threshold) {
  if (similarity(a, b) < threshold) return false
  const left = discriminators(a)
  const right = discriminators(b)
  // 任一侧有对方没有的判别词 → 适用条件不同，不许合并。
  for (const token of left) if (!right.has(token)) return false
  for (const token of right) if (!left.has(token)) return false
  return true
}

/**
 * 规划一次整合。**只算不改**——调用方拿到计划再决定要不要落盘。
 *
 * @param {Array<{ id: string, text: string, weight?: number, updatedAt?: string | null }>} entries
 * @param {object} options
 * @param {number} options.threshold 合并阈值
 * @param {number} options.maxTotalEntries 总量上限
 * @returns {{ kept: Array<object>, merged: Array<{ from: object, into: object }>, archived: Array<object> }}
 */
export function planConsolidation(entries, { threshold, maxTotalEntries }) {
  const list = Array.isArray(entries)
    ? entries.filter((entry) => entry && typeof entry.text === 'string' && entry.text.trim())
    : []
  const ranked = [...list].sort((a, b) => {
    const weightDiff = (b.weight ?? 0) - (a.weight ?? 0)
    if (weightDiff !== 0) return weightDiff
    const aTime = Date.parse(a.updatedAt ?? '') || 0
    const bTime = Date.parse(b.updatedAt ?? '') || 0
    return bTime - aTime
  })

  const kept = []
  const merged = []
  for (const entry of ranked) {
    const target = kept.find((candidate) => isSameProposition(candidate.text, entry.text, threshold))
    if (target) {
      merged.push({ from: entry, into: target })
      continue
    }
    kept.push(entry)
  }

  const archived = []
  while (kept.length > maxTotalEntries) {
    // kept 已按权重/时间排好，末尾就是最该归档的。
    const victim = kept.pop()
    if (!victim) break
    archived.push(victim)
  }

  return { kept, merged, archived }
}

/**
 * 把整合计划落盘：写正式记忆 + 归档被合并/被挤出的原文。
 *
 * @param {object} options
 * @param {object} options.store
 * @param {{ kept: Array<object>, merged: Array<object>, archived: Array<object> }} options.plan
 * @param {string} [options.expectedRevision]
 * @returns {{ ok: boolean, code?: string, message?: string, kept?: number, merged?: number, archived?: number }}
 */
export function applyConsolidation({ store, plan, expectedRevision }) {
  const write = store.writeMemory(
    plan.kept.map((entry) => ({ text: entry.text, weight: entry.weight, source: entry.source })),
    { expectedRevision },
  )
  if (!write.ok) return write

  const texts = [...plan.merged.map((pair) => pair.from.text), ...plan.archived.map((entry) => entry.text)]
  store.appendArchive(texts)

  return {
    ok: true,
    kept: plan.kept.length,
    merged: plan.merged.length,
    archived: plan.archived.length,
  }
}

/**
 * 写入前的去重判定：这条新记忆是不是已经存在（或只是已有条目的细化）。
 *
 * @param {string} text
 * @param {Array<{ id: string, text: string }>} existing
 * @param {number} threshold
 * @returns {{ id: string, text: string } | null}
 */
export function findDuplicate(text, existing, threshold) {
  const needle = normalizeEntry(text)
  if (!needle) return null
  for (const entry of existing) {
    if (normalizeEntry(entry.text) === needle) return entry
    if (similarity(needle, entry.text) >= threshold) return entry
  }
  return null
}

/** 供测试与诊断：一条记忆的二元组数量（0 表示太短，检索会失效）。 */
export function gramCount(text) {
  return bigrams(text).size
}
