/**
 * 阶梯解析：怎么从"判定的档位"走到"一个能用的 provider/model"，以及闸门。
 *
 * 挑路与价格/能力闸门已经拆到 `gate.js`（`priceKey` / `judgeRoute` / `selectRoute` / `judgeTier`）；
 * 本文件是同一模块的另一半：**回落决策**（`resolveTier`）、**把选择写进请求配置**（`applyChoice`）、
 * **作用域判定**（`isSubagent`）与**任务文本缓存**（`textOfMessages` / `createTaskMemory`）。
 *
 * 三条硬约束（都是"失败一律放行"的落地）：
 *   1. **价格闸门**：模型不在 `prices` 白名单里（价格未知）→ 不采用；
 *      价格（输入/输出取大者）超过 `denyAbove` → 不采用；
 *   2. **拒绝就回落**：看中的档被拒 → 用 `fallbackTier`（默认常规档）；
 *      回落档也被拒 → **什么都不改**（把宿主原配置原样交回去，绝不让请求失败）；
 *   3. **顶层会话不动**：本模块的 `isSubagent()` 判不出来就返回 false —— 宁可这次没生效，
 *      也不要把使用者的主会话换成便宜模型。
 *
 * 第四件事是**候选链**（使用者口径：「按实际情况推荐先用哪个，不行的话再用哪个」）：
 * 一档可以带 `candidates: ['codearts', 'trae', 'buddy']`，运行时按
 * `<DSH_HOME>/channel-pack/state.json` 的 `enabled` + `expiresAt` 挑第一条能用的；
 * 一条都不行就回落到该档的 `provider`（兜底）；兜底也被闸门拒 → 保持原配置。
 * 这一层的判定全部集中在 `gate.js` 的 `selectRoute()`，`now` / `channelState` / 拉黑回调都由调用方注入。
 *
 * 第五件事是**能力闸门**（`reasoningEffort`，0.2.2）：一个可选字段不该让请求失败，也不该在工具输出
 * 里说假话，所以 effort **只发给声明支持它的路由**（表见 `settings.js` 的 `DEFAULT_EFFORTS`）：要求它
 * 时候选链先挑支持的那条；一条都没有 → 路由照旧、只是不发，并把原因写进 `skipped`/`effortNote`/`reason`。
 */
import { describeSkipped } from './channels.js'
import { judgeRoute, judgeTier, selectRoute } from './gate.js'

/** 候选链那句话：命中哪条、跳过了什么、为什么；末尾附 effort 的结论（不发就要说清原因）。 */
function routeReason(tier, route, gateText) {
  let line
  if (route.source === 'candidates') {
    // 命中的那条也要说清"跳过了谁"：否则"为什么不是最省的 codearts"在新任务里就是看不出来的。
    const skipped = describeSkipped(route.skipped)
    const because = skipped ? `（跳过：${skipped}）` : ''
    line = `${tier} 档：候选链命中 ${route.detail}${because}（${gateText}）`
  } else if (route.source === 'fallback-provider') {
    const skipped = describeSkipped(route.skipped)
    const because = skipped ? `：${skipped}` : ''
    line = `${tier} 档：候选链没有可用渠道${because}，回落到兜底 provider ${route.detail}（${gateText}）`
  } else {
    line = `${tier} 档可用：${gateText}`
  }
  // effort 的结论必须写在明面上：要么"带上了"，要么"没带、因为这条路由没声明支持"。
  if (route.effortSkipped) return `${line}；${route.effortNote}`
  return route.effort ? `${line}；带 reasoningEffort ${route.effort}` : line
}

/**
 * 从"判定的档"解析出**最终要用**的那一档（含回落）。
 *
 * `applied: false` 是**正常结果**（不是错误），且有三种含义，调用方都按"原样返回 original"处理：
 *   1. 两档都被闸门拒了（`reason` 是一句说明，`gateReason` 是闸门理由）；
 *   2. 目标档是**继承档**（`reason === 'inherit'`）：疑难档不覆盖路由，与主智能体同模型；
 *   3. 目标档是**候选链档**、且候选链与兜底 provider 都没过闸门：不跳回落档，直接保持原配置
 *      （候选链的存在就是为了"用最省的那条"，落回付费的常规档违背这个初衷）。
 *
 * @param {object} settings
 * @param {string} tier 判定出来的档位
 * @param {{ channelState?: object, now?: number, isBlacklisted?: Function }} [context]
 * @returns {{ applied: boolean, inherit?: boolean, tier: string, fallback: boolean, entry: object | null, price: object | null, cost: number | null, source?: string, provider?: string | null, skipped: object[], effortSkipped: boolean, effortNote: string | null, reason: string, gateReason: string | null }}
 */
export function resolveTier(settings, tier, context = {}) {
  const entry = settings?.ladder?.[tier]
  if (entry?.inherit === true) {
    // 继承不是"被闸门拒"，也不是"回落"：它的正确结果就是**不覆盖路由**。
    // `gateReason` 在 index.js 里被当作"没采用的原因"渲染给模型看，所以这里写一句人话，
    // 免得工具输出显示成"两档都被价格闸门拒"。`reason: 'inherit'` 是给程序判的。
    return {
      applied: false,
      inherit: true,
      tier,
      fallback: false,
      entry: null,
      price: null,
      cost: null,
      source: 'inherit',
      provider: null,
      skipped: [],
      effortSkipped: false,
      effortNote: null,
      reason: 'inherit',
      gateReason: `${tier} 档：继承主智能体（与顶层同模型），不做路由覆盖`,
    }
  }
  const route = selectRoute(settings, entry, context)
  const wanted = judgeRoute(settings, tier, route.provider, route.model)
  if (wanted.allowed) {
    return {
      applied: true,
      tier,
      fallback: false,
      // 路由换成"运行时挑出来的那条渠道"，其余字段（model/effort/label）沿用该档配置；
      // effort 用**实际会发**的那个值（没声明支持 → undefined → applyChoice 会删掉该字段）。
      entry: { ...entry, provider: route.provider, model: route.model, reasoningEffort: route.effort },
      price: wanted.price,
      cost: wanted.cost,
      source: route.source,
      provider: route.provider,
      skipped: route.skipped,
      effortSkipped: route.effortSkipped,
      effortNote: route.effortNote,
      reason: routeReason(tier, route, wanted.reason),
      gateReason: null,
    }
  }
  if (route.source !== 'provider') {
    // 候选链档位：不跳 `fallbackTier`（理由见上面的函数注释第 3 条）。
    // 理由里**点名每一条为什么不行**（`skipped`），否则"候选全不可用"读起来是黑箱。
    const skippedText = describeSkipped(route.skipped)
    const because = skippedText ? `：${skippedText}` : ''
    const why = route.source === 'candidates'
      ? (route.provider
        ? `候选链命中的 ${route.detail} 没过闸门`
        : `候选链没有可用渠道${because}，且该档没有兜底 provider`)
      : `候选链没有可用渠道${because}，兜底 provider ${route.detail} 也没过闸门`
    return {
      applied: false,
      tier,
      fallback: false,
      entry: null,
      price: null,
      cost: null,
      source: route.source,
      provider: route.provider ?? null,
      skipped: route.skipped,
      effortSkipped: false,
      effortNote: null,
      reason: `${tier} 档：${why}（${wanted.reason}）：保持宿主原配置不动`,
      gateReason: route.provider ? wanted.reason : (skippedText ? `候选链没有可用渠道：${skippedText}` : wanted.reason),
    }
  }
  const fallbackTier = settings?.fallbackTier
  if (!fallbackTier || fallbackTier === tier) {
    return {
      applied: false,
      tier,
      fallback: false,
      entry: null,
      price: null,
      cost: null,
      source: 'provider',
      provider: route.provider ?? null,
      skipped: [],
      effortSkipped: false,
      effortNote: null,
      reason: `${tier} 档被拒（${wanted.reason}），且没有别的回落档可用：保持宿主原配置不动`,
      gateReason: wanted.reason,
    }
  }
  const fallback = judgeTier(settings, fallbackTier, context)
  // 回落档本身也可能是继承档（例如把 fallbackTier 配成 hard）：那同样**不覆盖**，
  // 绝不能把 `{ inherit: true }` 当成"一个可用的模型"交给 applyChoice（那会把 provider/model 写成 undefined）。
  if (fallback.inherit === true) {
    return {
      applied: false,
      inherit: true,
      tier: fallbackTier,
      fallback: true,
      entry: null,
      price: null,
      cost: null,
      source: 'inherit',
      provider: null,
      skipped: [],
      effortSkipped: false,
      effortNote: null,
      reason: `${tier} 档被拒（${wanted.reason}），回落档 ${fallbackTier} 是继承档：保持宿主原配置不动`,
      gateReason: wanted.reason,
    }
  }
  if (fallback.allowed) {
    return {
      applied: true,
      tier: fallbackTier,
      fallback: true,
      entry: fallback.entry,
      price: fallback.price,
      cost: fallback.cost,
      source: fallback.source ?? 'provider',
      provider: fallback.provider ?? null,
      // 回落档自己也可能"要求了 effort 但这条路由不支持"：结论照原样带出来，别在这里丢掉。
      skipped: fallback.skipped ?? [],
      effortSkipped: false,
      effortNote: fallback.effortNote ?? null,
      reason: `${tier} 档被拒（${wanted.reason}），回落到 ${fallbackTier} 档：${fallback.reason}`,
      gateReason: wanted.reason,
    }
  }
  return {
    applied: false,
    tier: fallbackTier,
    fallback: true,
    entry: null,
    price: null,
    cost: null,
    source: 'provider',
    provider: null,
    skipped: fallback.skipped ?? [],
    effortSkipped: false,
    effortNote: null,
    reason: `${tier} 档被拒（${wanted.reason}），回落档 ${fallbackTier} 也被拒（${fallback.reason}）：保持宿主原配置不动`,
    gateReason: wanted.reason,
  }
}

/**
 * 把选中的档写进请求配置。
 *
 * 关键细节：这一档**不要求** reasoningEffort 时必须**删掉**继承来的值。
 * 子智能体默认继承父级的 `reasoningEffort`（父级可能是 high）；不删的话
 * "便宜档"会带着父级的 high 一起发出去，等于既用便宜模型又付了思考的钱。
 *
 * @param {object} config `agent/request` 里 `next()` 给的原配置（宿主已 deepFreeze，不能改它，只能复制）
 * @param {{ provider: string, model: string, reasoningEffort?: string }} entry
 * @returns {object} 新配置（原配置不动）
 */
export function applyChoice(config, entry) {
  // 防御：继承档不覆盖路由，原样交回（正常路径由 resolveTier 拦掉，不会走到这里）。
  if (entry?.inherit === true) return config
  const base = config && typeof config === 'object' ? config : {}
  const next = { ...base, provider: entry.provider, model: entry.model }
  if (entry.reasoningEffort === undefined || entry.reasoningEffort === null) {
    delete next.reasoningEffort
  } else {
    next.reasoningEffort = entry.reasoningEffort
  }
  return next
}

/**
 * 这个 agent 是不是"被派出去的子智能体"。
 *
 * 权威判据是 `session.header.origin === 'subagent'`（宿主自己也这么判），深度用 `delegationDepth`。
 * **不要用 `parentSession`**：fork 出来的顶层会话也带它。
 * 判不出来一律返回 false：**宁可这次没生效，也不要动使用者的主会话**。
 *
 * @param {object | undefined} agent
 * @returns {boolean}
 */
export function isSubagent(agent) {
  const header = agent?.session?.header ?? agent?.header
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  const depth = header.delegationDepth
  return typeof depth === 'number' && Number.isFinite(depth) && depth > 0
}

/**
 * 从 `agent/pre-step` 的 `messages` 里抠出任务文本。
 *
 * 只看 `role === 'user'` 的文本块。子智能体的首条 user 消息就是子任务描述
 * （宿主在末尾追加的那段 "Your parent agent id is …" 也算在内——它是静态的，
 * 对长度判定的影响只有几十个字符，不值得为此写死宿主文案）。
 *
 * @param {unknown} messages
 * @returns {string | undefined} 拼好的文本；没有可用文本时返回 `undefined`
 */
export function textOfMessages(messages) {
  if (!Array.isArray(messages)) return undefined
  const parts = []
  for (const message of messages) {
    if (!message || message.role !== 'user') continue
    const content = message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim())
      }
    }
  }
  return parts.length ? parts.join('\n') : undefined
}

/**
 * 按 agent 记住"这个子任务是什么"。
 *
 * 用 `WeakMap` 以 agent 对象本身为键：agent 一旦被回收，记录跟着走，
 * 不需要额外的清理事件，也不会因为会话 id 复用而串档（这是本插件唯一的状态）。
 *
 * 为什么"新的一轮"要覆盖旧文本：continuable 子智能体会收到后续任务，
 * 那时它已经是另一件活了；不覆盖就会一直用第一次的难度（便宜档啃大活）。
 */
export function createTaskMemory() {
  const texts = new WeakMap()
  return {
    /** 记住/替换这个 agent 的任务文本；空文本忽略（不要用"没有文本"覆盖已知文本）。 */
    remember(agent, text) {
      if (!agent || typeof agent !== 'object') return
      const value = typeof text === 'string' ? text.trim() : ''
      if (!value) return
      texts.set(agent, value)
    },
    /** 取出这个 agent 的任务文本；从没记过返回 `undefined`。 */
    recall(agent) {
      if (!agent || typeof agent !== 'object') return undefined
      return texts.get(agent)
    },
    /** 主动忘掉（agent/disposed 时调用；WeakMap 自己也会回收，这里只是让语义显式）。 */
    forget(agent) {
      try {
        if (agent && typeof agent === 'object') texts.delete(agent)
      } catch {
        // 释放失败不影响宿主。
      }
    },
  }
}

// 价格/能力闸门与挑路搬到了 `gate.js`；这里 re-export 保持本模块的导出面不变
// （`index.js` 与 `test/` 都从 `./src/ladder.js` 取这些名字）。
export {
  effortsForRoute,
  judgeRoute,
  judgeTier,
  priceForRoute,
  priceKey,
  priceOf,
  supportsEffort,
} from './gate.js'
