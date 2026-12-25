/**
 * 路由与闸门：这一档**现在**会走哪条渠道、那条渠道能不能用。
 *
 * 本文件是 `ladder.js` 拆出来的一半（另一半仍叫 `ladder.js`：回落决策、落地到请求配置、
 * 作用域判定、任务文本缓存）。这里只回答两个问题：
 *   1. 单条路由的价格闸门：`priceForRoute()` / `judgeRoute()`；
 *   2. 一档该挑哪条路由（候选链优先、`provider` 兜底）以及它的闸门：`selectRoute()` / `judgeTier()`。
 *
 * 两条硬约束（都是"失败一律放行"的落地）：
 *   - **价格闸门**：模型不在 `prices` 白名单里（价格未知）→ 不采用；
 *     价格（输入/输出取大者）超过 `denyAbove` → 不采用；
 *   - **拒绝就回落**：这里只把"被拒"如实交出去，回落由 `ladder.js` 的 `resolveTier()` 决定
 *     （回落档也被拒 → 什么都不改）。
 *
 * 候选链（使用者口径：「按实际情况推荐先用哪个，不行的话再用哪个」）：
 * 一档可以带 `candidates: ['codearts', 'trae', 'buddy']`，运行时按
 * `<DSH_HOME>/channel-pack/state.json` 的 `enabled` + `expiresAt` 挑第一条能用的；
 * 一条都不行就回落到该档的 `provider`（兜底）；兜底也被闸门拒 → 保持原配置。
 * 这一层的判定全部集中在 `selectRoute()`，`now` / `channelState` / 拉黑回调都由调用方注入。
 *
 * **能力闸门**（`reasoningEffort`，0.2.2）：一个可选字段不该让请求失败，也不该在工具输出
 * 里说假话，所以 effort **只发给声明支持它的路由**（表见 `settings.js` 的 `DEFAULT_EFFORTS`）：要求它
 * 时候选链先挑支持的那条；一条都没有 → 路由照旧、只是不发，并把原因写进 `skipped`/`effortNote`/`reason`。
 *
 * 作用域判定（顶层会话不动）不在这里：见 `ladder.js` 的 `isSubagent()`。
 */
import { describeProvider, describeSkipped, explainPick } from './channels.js'

/** 价格表的键：`provider/model`（与 `settings.prices` 的写法一致）。 */
export function priceKey(provider, model) {
  return `${provider}/${model}`
}

/**
 * 取**某条路由**的价格；没登记就返回 `null`（= 价格未知，闸门按白名单拒）。
 *
 * @param {object} settings `normalizeSettings()` 的结果
 * @param {string} provider
 * @param {string} model
 * @returns {{ input: number, output: number } | null}
 */
export function priceForRoute(settings, provider, model) {
  if (!provider || !model) return null
  const price = settings?.prices?.[priceKey(provider, model)]
  if (!price || typeof price !== 'object') return null
  const input = Number.isFinite(price.input) ? price.input : 0
  const output = Number.isFinite(price.output) ? price.output : 0
  return { input, output }
}

/**
 * 取某一档的价格；没有登记就返回 `null`（= 价格未知，闸门按白名单拒）。
 *
 * 注意它看的是**这一档配的** provider/model（不看运行时挑出来的候选渠道）；
 * 要问"运行时实际会用哪条渠道、它多少钱"，用 `judgeTier(settings, tier, context)`。
 *
 * @param {object} settings
 * @param {string} tier 档名
 * @returns {{ input: number, output: number } | null}
 */
export function priceOf(settings, tier) {
  const entry = settings?.ladder?.[tier]
  if (!entry) return null
  // 继承档不换模型，也就没有"这一档的价格"（价格属于主智能体那边）。
  if (entry.inherit === true) return null
  return priceForRoute(settings, entry.provider, entry.model)
}

/**
 * 这一条路由**声明支持**哪些 `reasoningEffort`（键与 `prices` 同构：`provider/model`）。
 * 没登记返回 `[]` —— "没声明"**不等于**"支持全部"：要求 effort 的档位遇到它就不发（见 `DEFAULT_EFFORTS`）。
 * @param {object} settings @param {string} provider @param {string} model @returns {string[]}
 */
export function effortsForRoute(settings, provider, model) {
  if (!provider || !model) return []
  const list = settings?.efforts?.[priceKey(provider, model)]
  return Array.isArray(list) ? list : []
}

/**
 * 这条路由能不能发这个 effort。要求为空（`undefined` / 空串）= 不要求，恒为真。
 * 它**不参与价格闸门**，也不会让某一档变成"不采用"——只决定"这个可选字段发不发"。
 * @param {object} settings @param {string} provider @param {string} model
 * @param {string | null | undefined} effort @returns {boolean}
 */
export function supportsEffort(settings, provider, model, effort) {
  if (!effort) return true
  if (!provider || !model) return false
  return effortsForRoute(settings, provider, model).includes(effort)
}

/**
 * 单条路由的闸门：这个 provider/model 能不能用。
 *
 * @param {object} settings
 * @param {string} tier 档名（只用于拼理由）
 * @param {string} provider
 * @param {string} model
 * @returns {{ tier: string, allowed: boolean, provider: string, model: string, price: object | null, cost: number | null, reason: string }}
 */
export function judgeRoute(settings, tier, provider, model) {
  if (!provider || !model) {
    return {
      tier,
      allowed: false,
      provider: provider ?? '',
      model: model ?? '',
      price: null,
      cost: null,
      reason: `档位 "${tier}" 没配全 provider/model`,
    }
  }
  const price = priceForRoute(settings, provider, model)
  if (price === null) {
    const hint = settings?.allowUnpriced === true
      ? '（allowUnpriced 已打开，按"价格未知"放行）'
      : '（价格未知：要放行请先在 prices 里登记它，或打开 allowUnpriced）'
    return {
      tier,
      allowed: settings?.allowUnpriced === true,
      provider,
      model,
      price: null,
      cost: null,
      reason: `模型 ${priceKey(provider, model)} 不在价格白名单里${hint}`,
    }
  }
  // 取输入/输出的较大者：只要有一侧贵，这一档就算贵（输出通常是决定成本的那一侧）。
  const cost = Math.max(price.input, price.output)
  const denyAbove = Number.isFinite(settings?.denyAbove) ? settings.denyAbove : 0
  if (cost > denyAbove) {
    return {
      tier,
      allowed: false,
      provider,
      model,
      price,
      cost,
      reason: `模型 ${priceKey(provider, model)} 价格 $${formatUsd(cost)}/百万 token 超过闸门 $${formatUsd(denyAbove)}`,
    }
  }
  return {
    tier,
    allowed: true,
    provider,
    model,
    price,
    cost,
    reason: `模型 ${priceKey(provider, model)} 价格 $${formatUsd(cost)}/百万 token，在闸门 $${formatUsd(denyAbove)} 之内`,
  }
}

/**
 * 单档闸门：这一档**现在**会用哪条路由、能不能用。
 *
 * @param {object} settings
 * @param {string} tier
 * @param {{ channelState?: object, now?: number, isBlacklisted?: Function }} [context]
 * @returns {{ tier: string, allowed: boolean, entry: object | null, price: object | null, cost: number | null, reason: string }}
 */
export function judgeTier(settings, tier, context = {}) {
  const entry = settings?.ladder?.[tier]
  if (!entry) {
    return { tier, allowed: false, entry: null, price: null, cost: null, reason: `未知档位 "${String(tier)}"` }
  }
  // 继承档：**可用**，但它"可用"的含义是"不覆盖路由"，而不是"有一个具体模型可选"。
  // 因此不需要 provider/model，也不比价（价格属于主智能体那边）。
  if (entry.inherit === true) {
    return {
      tier,
      allowed: true,
      inherit: true,
      entry,
      price: null,
      cost: null,
      skipped: [],
      effortNote: null,
      effortRequested: null,
      reason: `档位 "${tier}" 继承主智能体：不覆盖 provider/model，沿用顶层会话的路由`,
    }
  }
  const route = selectRoute(settings, entry, context)
  if (!route.provider) {
    // 候选链一个都不可用、这一档又没有兜底 provider：理由必须说清每一条**为什么**不行，
    // 不能含糊成"没配全 provider/model"（那读起来像配置错误，其实是渠道状态问题）。
    const skippedText = describeSkipped(route.skipped)
    return {
      tier,
      allowed: false,
      entry,
      price: null,
      cost: null,
      source: route.source,
      provider: undefined,
      skipped: route.skipped,
      effortNote: route.effortNote,
      effortRequested: entry.reasoningEffort ?? null,
      reason: skippedText
        ? `档位 "${tier}" 的候选链一个都不可用（${skippedText}），且该档没有兜底 provider`
        : `档位 "${tier}" 没配全 provider/model`,
    }
  }
  const judged = judgeRoute(settings, tier, route.provider, route.model)
  return {
    tier,
    allowed: judged.allowed,
    // `reasoningEffort` 写**实际会发**的值：路由没声明支持就不再声称要 high（那是假话）。
    entry: { ...entry, provider: route.provider, model: route.model, reasoningEffort: route.effort },
    price: judged.price,
    cost: judged.cost,
    reason: judged.reason,
    // 给工具用：这条 provider 是"候选链挑出来的"还是"档位自己写的"。
    source: route.source,
    provider: route.provider,
    skipped: route.skipped,
    effortNote: route.effortNote,
    effortRequested: entry.reasoningEffort ?? null,
  }
}

/**
 * 决定这一档**用哪条路由**：候选链优先，`provider` 兜底；要求 effort 时**只在声明支持它的候选里先挑**。
 *
 * 返回值里除了路由，还带 effort 的最终结论与"跳过谁、为什么"：
 *   - `effort`：**实际要发**的 effort（这一档要求了、但选中的路由没声明支持 → `undefined`）；
 *   - `effortSkipped` / `effortNote`：为什么没发（给工具与日志用，不许静默降级）；
 *   - `skipped`：候选链逐条被跳过的原因（`未接入` / `已禁用` / `额度已过期` / `最近失败过` /
 *     `未声明支持 reasoningEffort X`）——"候选全不可用"必须可诊断。
 *
 * @param {object} settings `normalizeSettings()` 的结果
 * @param {object} entry 归一化后的档
 * @param {{ channelState?: object, now?: number, isBlacklisted?: Function }} [context]
 * @returns {{ provider: string | undefined, model: string | undefined, source: 'provider'|'candidates'|'fallback-provider', skipped: object[], detail: string, effort: string | undefined, effortSkipped: boolean, effortNote: string | null }}
 */
export function selectRoute(settings, entry, context = {}) {
  const model = entry?.model
  const requested = nonEmptyEffort(entry?.reasoningEffort)
  const candidates = Array.isArray(entry?.candidates)
    ? entry.candidates.filter((item) => typeof item === 'string' && item.trim())
    : []
  const at = Number.isFinite(context?.now) ? context.now : Date.now()
  const options = { isBlacklisted: context?.isBlacklisted }
  const settle = (provider, source, skipped, detail) => ({
    provider,
    model,
    source,
    skipped,
    detail,
    ...reconcileEffort(settings, provider, model, requested),
  })

  if (!candidates.length) {
    // 没有候选链：行为与加候选链之前**完全一致**（例如"这一档我自己定渠道"）。
    return settle(entry?.provider, 'provider', [], '')
  }
  if (requested) {
    // ① 这一档要 effort：先在**声明支持它**的候选里挑；不支持的跳过，并写清"为什么跳过它"。
    const capable = candidates.filter((provider) => supportsEffort(settings, provider, model, requested))
    const pick = explainPick(capable, context?.channelState, at, options)
    if (pick.provider) {
      const skipped = []
      for (const provider of candidates) {
        if (provider === pick.provider) break
        // 先看它是不是"根本没接/过期/被拉黑"，那比"没声明支持"更贴近事实。
        const why = unavailableWhy(provider, context, at, options) ?? `未声明支持 reasoningEffort ${requested}`
        skipped.push({ provider, why })
      }
      return settle(pick.provider, 'candidates', skipped, describeProvider(pick.provider))
    }
  }
  // ② 不要求 effort（或没有任何"可用且支持"的渠道）：按可用性挑第一条。
  //    挑中的路由若没声明支持该 effort，就**不发**这个字段（而不是为它换一条渠道）。
  const pick = explainPick(candidates, context?.channelState, at, options)
  if (pick.provider) {
    return settle(pick.provider, 'candidates', pick.skipped, describeProvider(pick.provider))
  }
  if (entry?.provider) {
    // 候选链全不可用 → 用兜底 provider（这是"另一台机器上没装 our-free-model"时的正常路径）。
    return settle(entry.provider, 'fallback-provider', pick.skipped, describeProvider(entry.provider))
  }
  // 候选链一个都不可用，这一档又没有兜底 provider：provider 留空，理由由调用方用 `skipped` 拼。
  return settle(undefined, 'candidates', pick.skipped, '')
}

/** 单个候选**现在**为什么不可用（可用时返回 `undefined`）。只用于拼诊断理由，不影响挑选。 */
function unavailableWhy(provider, context, at, options) {
  const single = explainPick([provider], context?.channelState, at, options)
  return single.provider ? undefined : single.skipped[0]?.why
}

/**
 * effort 协调：这一档要求的 `reasoningEffort`，只有**声明支持**它的路由才发。
 * 不支持就**不发**（`undefined` → `applyChoice` 会把继承来的值一起删掉），并给一句为什么。
 */
function reconcileEffort(settings, provider, model, requested) {
  if (!requested) return { effort: undefined, effortSkipped: false, effortNote: null }
  if (provider && supportsEffort(settings, provider, model, requested)) {
    return { effort: requested, effortSkipped: false, effortNote: null }
  }
  const route = provider ? `${provider}/${model}` : '该档没有可用路由'
  return {
    effort: undefined,
    effortSkipped: true,
    effortNote: `${route} 未声明支持 reasoningEffort ${requested} → 本次不发该字段`,
  }
}

/** 档位配置里的 effort：只认非空字符串（归一化后一般是字符串或 `undefined`）。 */
function nonEmptyEffort(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function formatUsd(value) {
  if (!Number.isFinite(value)) return '?'
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)))
}
