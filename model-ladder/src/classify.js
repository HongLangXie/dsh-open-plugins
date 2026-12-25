/**
 * 难度判定：**纯函数、可单测、可解释**（model-ladder 的"大脑"）。
 *
 * 输入 `{ text, toolCalls }`，输出 `{ tier, reason, ... }`，档位是五档之一：
 *   mechanical（机械）/ simple（简单）/ normal（常规）/ complex（复杂）/ hard（疑难）。
 *
 * 判据是**机械的**，不猜意图、不调模型问"你觉得这活难吗"：
 *   1. 文本长度（字符数，中文一个字算一个）；
 *   2. 关键词命中（机械类 / 复杂类）；
 *   3. 已经调用了多少次工具（只上调、不下调）。
 *
 * 冲突时的次序（重要的设计决定，别随手改）：
 *   - **复杂关键词压过机械关键词**：`批量重构` 是重构，不是"批量改名"；
 *   - **疑难优先于一切**：命中 ≥2 个复杂关键词、或文本超长，先判疑难；
 *   - **机械档不吃工具调用次数的上调**：批量改名一百次也还是机械活；
 *   - 拿不到文本（空串）→ `normal`：**判不出来时别装懂**，常规档是"什么都能干"的那一档。
 */

import { DEFAULT_CLASSIFY } from './settings.js'

/**
 * 判一个任务属于哪一档。
 *
 * @param {{ text?: unknown, toolCalls?: unknown }} [input] 任务文本与已发生的工具调用次数
 * @param {object} [options] 阈值与关键词（`normalizeSettings().classify` 那一份）
 * @returns {{ tier: string, reason: string, chars: number, toolCalls: number, mechanicalHits: string[], complexHits: string[] }}
 *   判定结果与**理由**（理由会直接给模型看，所以每句都要说清"凭什么"）。
 */
export function classify(input = {}, options = DEFAULT_CLASSIFY) {
  const settings = options && typeof options === 'object' ? options : DEFAULT_CLASSIFY
  const rawText = typeof input?.text === 'string' ? input.text : ''
  const text = rawText.trim()
  const chars = countChars(text)
  const toolCalls = normalizeToolCalls(input?.toolCalls)
  const mechanicalHits = matchKeywords(text, settings.mechanicalKeywords)
  const complexHits = matchKeywords(text, settings.complexKeywords)
  const evidence = { chars, toolCalls, mechanicalHits, complexHits }

  // 0) 没有文本：不装懂。子智能体还没收到任务时也走这里（index.js 里另有说明）。
  if (!text) {
    return decision('normal', '没有任务文本（拿不到子任务描述），按常规档处理，不猜难度', evidence)
  }

  // 1) 疑难：多个复杂关键词（安全审计、并发+迁移），或文本本身超长（一次读全）。
  if (complexHits.length >= settings.hardMinKeywords) {
    return decision(
      'hard',
      `命中 ${complexHits.length} 个复杂关键词（${complexHits.join('、')}）→ 疑难档`,
      evidence,
    )
  }
  if (chars >= settings.hardMinChars) {
    return decision(
      'hard',
      `任务文本 ${chars} 字符 ≥ ${settings.hardMinChars} → 疑难档（一次要读全，别指望便宜模型）`,
      evidence,
    )
  }

  // 2) 机械：命中机械关键词，且**没有**复杂关键词。
  //    复杂关键词压过机械关键词：`批量重构` 是重构，不是批量改名。
  if (mechanicalHits.length > 0 && complexHits.length === 0) {
    const tier = 'mechanical'
    return withToolEscalation(
      decision(tier, `命中机械关键词（${mechanicalHits.join('、')}），且没有复杂关键词 → 机械档`, evidence),
      tier,
      evidence,
      settings,
    )
  }

  // 3) 复杂：一个复杂关键词就够（用户自己说"重构/并发/协议"，那不会是小活）。
  if (complexHits.length > 0) {
    return withToolEscalation(
      decision('complex', `命中复杂关键词（${complexHits.join('、')}）→ 复杂档`, evidence),
      'complex',
      evidence,
      settings,
    )
  }

  // 4) 只按长度分：超出复杂下限 → 复杂；≤ 简单上限 → 简单；中间 → 常规。
  if (chars >= settings.complexMinChars) {
    return withToolEscalation(
      decision('complex', `任务文本 ${chars} 字符 ≥ ${settings.complexMinChars} → 复杂档`, evidence),
      'complex',
      evidence,
      settings,
    )
  }
  if (chars <= settings.simpleMaxChars) {
    return withToolEscalation(
      decision('simple', `任务文本 ${chars} 字符 ≤ ${settings.simpleMaxChars}，且没有关键词命中 → 简单档`, evidence),
      'simple',
      evidence,
      settings,
    )
  }
  return withToolEscalation(
    decision(
      'normal',
      `任务文本 ${chars} 字符，超过简单上限 ${settings.simpleMaxChars}、未到复杂下限 ${settings.complexMinChars}，且没有关键词命中 → 常规档`,
      evidence,
    ),
    'normal',
    evidence,
    settings,
  )
}

/**
 * 工具调用次数只能**上调**档位：
 *   - ≥ `hardToolCalls` → 疑难；
 *   - ≥ `complexToolCalls` → 至少复杂。
 * 机械档**不受影响**（批量改名再多次也还是机械重复，不该为它升到贵模型）。
 */
function withToolEscalation(result, tier, evidence, settings) {
  if (tier === 'mechanical') return result
  const { toolCalls } = evidence
  if (toolCalls >= settings.hardToolCalls && tier !== 'hard') {
    return {
      ...result,
      tier: 'hard',
      reason: `${result.reason}；工具调用 ${toolCalls} 次 ≥ ${settings.hardToolCalls} → 上调到疑难档`,
    }
  }
  if (toolCalls >= settings.complexToolCalls && (tier === 'simple' || tier === 'normal')) {
    return {
      ...result,
      tier: 'complex',
      reason: `${result.reason}；工具调用 ${toolCalls} 次 ≥ ${settings.complexToolCalls} → 上调到复杂档`,
    }
  }
  return result
}

function decision(tier, reason, evidence) {
  return {
    tier,
    reason,
    chars: evidence.chars,
    toolCalls: evidence.toolCalls,
    mechanicalHits: [...evidence.mechanicalHits],
    complexHits: [...evidence.complexHits],
  }
}

/** 命中了哪些关键词（用 `includes` 而不是正则：配置里给的关键词可能是任意字符，不该被当正则解释）。 */
function matchKeywords(text, keywords) {
  if (!text || !Array.isArray(keywords) || keywords.length === 0) return []
  return keywords.filter((keyword) => typeof keyword === 'string' && keyword && text.includes(keyword))
}

/** 按**码点**数，不是 UTF-16 长度：中文与 emoji 都算 1 个字符，阈值才符合直觉。 */
function countChars(text) {
  return Array.from(text).length
}

function normalizeToolCalls(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}
