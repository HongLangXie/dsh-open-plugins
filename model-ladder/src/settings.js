/**
 * 配置与默认值（model-ladder）。
 *
 * 口径（需求）：**子智能体按任务难度选模型**——优先使用最新版 DeepSeek Flash，
 * 没有时使用便宜或免费的，**不使用贵的**。
 *
 * 所以默认阶梯是"便宜优先、贵档有闸门"：
 *   mechanical / simple / normal / complex
 *                      → **候选链** codearts → trae → buddy（都是 deepseek-v4.1-flash，
 *                        按"最省 → 次省 → 备份"排，运行时按渠道真实可用性挑第一条能用的）
 *                        （渠道的 deepseek-v4.1-flash 与 commandcode 的
 *                         deepseek/deepseek-v4.1-flash 是同一个模型，质量一样，所以四档都先走渠道）
 *   hard               → **继承主智能体**（`{ inherit: true }`：provider/model/effort 一律不覆盖）
 *
 * 四档 `provider` 仍是 `commandcode`（只是兜底），`model` 写**无前缀**的 `deepseek-v4.1-flash`：
 *   - 候选链命中渠道时按无前缀 model 发请求（渠道侧的模型 id 就是这个）；
 *   - 候选全不可用时，兜底路由是 `commandcode/deepseek-v4.1-flash`，而价格白名单里**没有**这一行
 *     → 闸门判 `applied: false`（**不改路由**，保持宿主原配置）→ 自然落回顶层/父级的
 *     `commandcode` + `deepseek/deepseek-v4.1-flash`。这是**刻意设计**，不要去补那一行价格。
 *
 * ## 候选链（`candidates`）与兜底（`provider`）
 *
 * 需求口径：**按实际情况自动推荐先用哪个渠道，不可用时再用下一个。**
 * 所以一档可以写成"候选链优先，provider 兜底"：
 *
 * ```js
 * { candidates: ['codearts', 'trae', 'buddy'], provider: 'trae', model: 'deepseek-v4.1-flash' }
 * ```
 *
 * 规矩（**必须遵守，否则"智能挑渠道"会挑到一条根本用不了的渠道**）：
 *   - 候选链按**便宜/额度优先级**排（最省在前），运行时用 `<DSH_HOME>/channel-pack/state.json`
 *     的 `enabled` + `expiresAt` 过滤，取**第一个可用**的；
 *   - 候选链里只许放**已接入**的渠道：没接入的 provider 没有账号，选了也发不出请求，
 *     运行时会被记成"未接入"并跳过（`src/channels.js`）；
 *   - 候选链全不可用时回落到同一档的 `provider`（保持旧行为兼容）；兜底也被价格闸门拒了
 *     就**什么都不改**（保持宿主原配置）；
 *   - 显式写了 `provider` 就等于"这一档由配置显式指定渠道"，此时**不再套用候选链**
 *     （否则你以为指定了 codearts，运行时却被换成了别的）。
 *
 * 渠道 provider（trae / codearts / buddy …）走的是各产品自己的 API，与品牌无关：
 *   - `codearts`：benefit 每日免费额度，token 每天刷新（UTC+8 自然日重置），**最省**；
 *   - `trae`：签到积分 +100/天，额度到期 2026-11-04，**次省**；
 *   - `buddy`：登录额度型，到期 2026-11-18，**备份**。
 * 三条渠道的价格都按"额度型 0 价"登记在白名单里——**一行都不能少**，缺一行就会被闸门
 * 当成"价格未知"拒掉（文档承诺的"换渠道"也就成了空话）。
 * 依据（2026-10-22 查实）：`<DSH_HOME>/channel-pack/token-ledger.json` 里有
 * `direct|trae|trae-17dd8894|deepseek-v4.1-flash`，**requests 2 / errors 0**——该组合实测可跑；
 * `deepseek-v4.1-flash` 虽不在 TRAE 的静态兜底表里，但由**远端目录下发**，不因此失效。
 * 那两次成功是**带着完整 159 个工具**跑的，所以"工具数上限"在这条渠道上不是问题。
 *
 * 疑难档不再"升到更贵的模型"——使用者口径：疑难问题就用和主智能体一样的模型，
 * 而不是上升使用更高模型作为子智能体。继承档**不过价格闸门**（它本来就不换模型）。
 *
 * 闸门有两条，任一不过就**不用这一档**：
 *   1. 模型必须在价格白名单 `prices` 里（键是 `provider/model`）；
 *   2. 它的价格不超过 `denyAbove`（美元/百万 token，取 input 与 output 的较大者）。
 * 被拒之后怎么走要看这一档是不是候选链档：
 *   - **候选链档（机械/简单/常规/复杂）**：候选链与兜底都被拒就**什么都不改**，不跳回落档——
 *     候选链的存在就是为了"用最省的那条"，落回付费的常规档违背这个初衷。
 *     （常规/复杂档的兜底正是这样用的：`commandcode/deepseek-v4.1-flash` 没有价格行 →
 *      `applied:false` → 不改路由 → 仍然是顶层/父级那条 commandcode 路由。）
 *
 * ⚠️ **第三道闸门是"能力"闸门**（`reasoningEffort`，不是价格）：一个可选字段不该让请求失败，
 *    也不该在工具输出里说假话，所以 `reasoningEffort` **只发给声明支持它的路由**：
 *      - 声明表是 `DEFAULT_EFFORTS`（键同 `prices`：`provider/model`），逐条读适配器源码得到；
 *      - **没登记 = 没声明支持**（不是"支持全部"）：要求 `high` 的复杂档遇到它就**不发** effort；
 *      - 要求 effort 时，候选链**先挑声明支持它的那一条**（所以默认复杂档命中 buddy，
 *        因为三家渠道里只有 buddy 声明了 high；codearts 只声明 on/off，trae 没声明）；
 *      - 一条支持的都没有 → 路由照旧（最省优先不能被一个可选字段改写），只是不带 effort，
 *        并把"为什么不发"写进 `reason`（可诊断，不许静默降级）。
 *
 * ⚠️ `deepseek-v4.1-flash-free` 实测**不可用**（网关回 "free tier can only be used from
 *    within OpenCode"），所以它**不在**默认阶梯里，也不在默认白名单里。要加自家模型，
 *    必须同时补 `prices` 一行，否则会被闸门当成"价格未知"拒掉。
 *
 * 规矩（同 delegate）：默认值写在插件里，profile 只写差异；读配置一律走 `config?.字段 ?? 默认值`。
 */

/** 五档，从便宜到贵。顺序即"从低到高"，判定与展示都用它。 */
export const TIER_ORDER = Object.freeze(['mechanical', 'simple', 'normal', 'complex', 'hard'])

/** 解释段的段名与段位：紧跟 preface 常设指令（10）与 delegate（11），远在工具指导（≥1000）之前。 */
export const NOTICE_SECTION = 'model-ladder:notice'
export const DEFAULT_NOTICE_ORDER = 12

/** 价格闸门默认值（美元 / 百万 token）：pro 档的 output 是 1.98，刚好过闸（供手动配置时参考）。 */
export const DEFAULT_DENY_ABOVE = 2.0

/** 未知/被拒时回落到哪一档。 */
export const DEFAULT_FALLBACK_TIER = 'normal'

/**
 * 默认阶梯：五档 → `{ candidates?, provider, model, reasoningEffort, label }`，疑难档例外。
 *
 * 机械/简单/常规/复杂四档都带 `candidates`（候选链），`provider` 只是"候选链全不可用时的兜底"；
 * 兜底 provider 仍是 `commandcode`，但 `model` 写无前缀 id —— 于是兜底那条路由查不到价格、
 * 闸门直接 `applied: false`（不改路由），落回顶层/父级原来的 commandcode 模型。
 * 疑难档没有候选链，永远继承。
 *
 * `reasoningEffort: undefined` 表示**不要求**（沿用宿主/模型自己的默认）；机械/简单档直接不写
 * 这个键，效果相同（归一化后都是 undefined，`applyChoice` 还会把继承来的 effort 删掉）。
 * 复杂档才显式要 high：它花的是"想清楚"的钱，不是"换更贵模型"的钱。
 *
 * 疑难档用 `{ inherit: true }`：**不覆盖路由**，原样继承主智能体的 provider/model/effort。
 * 这是使用者定的口径——疑难问题就用和主智能体一样的模型，而不是升到更贵的模型。
 */
export const DEFAULT_LADDER = Object.freeze({
  mechanical: Object.freeze({
    // 候选链：最省 → 次省 → 备份。只放**已接入**的渠道（运行时按 state.json 过滤可用性）。
    candidates: Object.freeze(['codearts', 'trae', 'buddy']),
    // 兜底：候选链一条都用不了时用它（同时保持"不写 candidates 时的旧行为"）。
    provider: 'trae',
    model: 'deepseek-v4.1-flash',
    label: '机械：按可用性自动选渠道（codearts → trae → buddy）',
  }),
  simple: Object.freeze({
    candidates: Object.freeze(['codearts', 'trae', 'buddy']),
    provider: 'trae',
    model: 'deepseek-v4.1-flash',
    label: '简单：按可用性自动选渠道（codearts → trae → buddy，同上）',
  }),
  normal: Object.freeze({
    // 候选链：先走白嫖渠道（渠道侧与 commandcode 是同一个 deepseek-v4.1-flash）。
    candidates: Object.freeze(['codearts', 'trae', 'buddy']),
    // 兜底：候选链全不可用时用它。model 是无前缀 id，价格表里查不到
    // → 闸门判 applied:false（不改路由），保持顶层/父级的 commandcode 模型。
    provider: 'commandcode',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: undefined,
    label: '常规：3–10 文件、跨 2 个模块、要写测试',
  }),
  complex: Object.freeze({
    candidates: Object.freeze(['codearts', 'trae', 'buddy']),
    // 同上：兜底 commandcode + 无前缀 model → 查不到价格 → applied:false，不改路由。
    provider: 'commandcode',
    model: 'deepseek-v4.1-flash',
    reasoningEffort: 'high',
    label: '复杂：>10 文件、跨模块重构、协议/并发/状态机',
  }),
  hard: Object.freeze({
    // 不写 provider/model：疑难档原样沿用主智能体的路由（与顶层同模型，不额外升档）。
    inherit: true,
    label: '疑难：继承主智能体（与顶层同模型，不额外升档）',
  }),
})

/**
 * 价格白名单（美元 / 百万 token，输入 / 输出）。
 *
 * 它同时承担两件事：**价格表**（工具展示、闸门比价）与**白名单**（不认识的价格 = 不放行）。
 * 价格会变，所以工具与系统提示词里都**不写死数字**（提示词里写死会打断前缀缓存，
 * 而且价格一调就成了假话）；数字只在这里与工具返回值里出现。
 */
export const DEFAULT_PRICES = Object.freeze({
  // 机械/简单档：TRAE 渠道（签到积分 +100/天，额度到期 2026-11-04）。**额度型，不按 token 计价**，
  // 所以两栏都写 0：0 的含义是"不触发价格闸门"，不是"真的免费"。
  'trae/deepseek-v4.1-flash': Object.freeze({ input: 0, output: 0 }),
  // CodeArts 渠道：deepseek-v4.1-flash 走 benefit 每日免费额度（按 UTC+8 自然日重置），额度型 0 价。
  // 它是"最省"的那条渠道，手动把机械/简单档换成 codearts 时必须先在这里有一行，否则闸门会拒。
  'codearts/deepseek-v4.1-flash': Object.freeze({ input: 0, output: 0 }),
  // 备份档：Buddy 渠道（同属登录额度型，同样 0 价；额度有效期到 2026-11-18）。
  // 默认阶梯不再用它，但保留白名单行——手动把机械/简单档切回 buddy 时不会被闸门拒掉。
  'buddy/deepseek-v4.1-flash': Object.freeze({ input: 0, output: 0 }),
  // Kilo 匿名池：2026-10-22 实测 5/5 失败（上游 tools 上限 128，DSH 发 159 个 → 400）。
  // 不作为任何默认档位。
  'our-free-model/kilo-auto/free': Object.freeze({ input: 0, output: 0 }),
  'commandcode/deepseek/deepseek-v4.1-flash': Object.freeze({ input: 0.15, output: 0.6 }),
  // ⚠️ 默认阶梯**不再使用** v4-pro（疑难档改为继承主智能体）；这一行保留，仅供手动改配置时
  // 比价/放行参考——要显式把某档换成 pro，仍需要它在白名单里，否则会被价格闸门拒掉。
  'commandcode/deepseek/deepseek-v4-pro': Object.freeze({ input: 0.66, output: 1.98 }),
})

/**
 * 各条路由**声明支持**的 `reasoningEffort`（键与 `prices` 同构：`provider/model`）。
 *
 * 语义（与 `prices` 一样是"白名单"式）：
 *   - **登记了** = 该路由声明支持列表里的这些档位，其余档位不发；
 *   - **没登记** = **没声明支持**（不是"支持全部"）→ 那一档要求的 effort 一律不发。
 *   这么定是因为"发一个上游不认的档位"轻则被静默忽略（工具输出就成了假话），重则被当成非法请求拒掉。
 *
 * 值逐条来自适配器源码（2026-10-23 查实，不是猜的）：
 *   - `codearts`：适配器 `resolveModel()` 只声明 `on` / `off`，`stream()` 只对 `off` 做事
 *     （`reasoningEffort === 'off'` → `thinking.type = 'disabled'`），low/medium/high 被**静默忽略**
 *     —— 这正是"复杂档把 high 发给了 codearts"那个问题的根源；
 *   - `buddy`：产品兜底目录的 `reasoningEfforts` 是 low / high / max（1M ctx / 128k 输出）；
 *   - `commandcode` 的 `deepseek/deepseek-v4.1-flash`：provider 的 `KNOWN_EFFORTS` 是
 *     off / low / high / max（适配器还会再过滤一次未声明的档位）。
 *
 * ⚠️ **`trae/deepseek-v4.1-flash` 故意不在这里**：trae 的目录没有该模型的 `reasoningEfforts`，
 *    而适配器把 `reasoning_effort` **盲转发**（不校验）。"没声明"就不发——要放行请在
 *    profile 的 `efforts` 里显式写一行（例如 `"trae/deepseek-v4.1-flash": ["low", "high", "max"]`）。
 */
export const DEFAULT_EFFORTS = Object.freeze({
  'codearts/deepseek-v4.1-flash': Object.freeze(['on', 'off']),
  'buddy/deepseek-v4.1-flash': Object.freeze(['low', 'high', 'max']),
  'commandcode/deepseek/deepseek-v4.1-flash': Object.freeze(['off', 'low', 'high', 'max']),
})

/**
 * 难度判定阈值与关键词（纯机械，见 src/classify.js）。
 *
 * - `simpleMaxChars`：≤ 它算"简单"（1–2 文件、读一个文件写摘要）；
 * - `complexMinChars`：≥ 它算"复杂"（大段材料、要跨模块）；
 * - `hardMinChars`：≥ 它算"疑难"（一次读全超过这一档，别指望一个便宜模型啃完）；
 * - `hardMinKeywords`：命中这么多个复杂关键词也算"疑难"（安全审计、并发+迁移）；
 * - `complexToolCalls` / `hardToolCalls`：已经调用了这么多次工具，只**上调**档位。
 */
export const DEFAULT_CLASSIFY = Object.freeze({
  simpleMaxChars: 200,
  complexMinChars: 1200,
  hardMinChars: 4000,
  hardMinKeywords: 2,
  complexToolCalls: 24,
  hardToolCalls: 60,
  mechanicalKeywords: Object.freeze(['改名', '格式化', '缩进', '批量', '重命名', '加注释']),
  complexKeywords: Object.freeze(['重构', '架构', '设计', '并发', '竞态', '迁移', '审计', '安全', '协议', '性能']),
})

/**
 * 系统提示词段正文（**纯静态文案**）。
 *
 * ⚠️ prompt caching 的前提是请求前缀**逐字节相同**，所以这一段：
 *   - 不许有随轮次变化的数字（本轮跑了多久、调了几次工具、判到哪一档……）；
 *   - 不许写价格（价格会变，写死就成假话）；
 *   - 只由配置（`notice: false`）决定出不出现，不随这一轮的任务变化。
 * 本档的具体判定与数字一律走 `model_ladder` 工具的返回值（tool result，不在前缀里）。
 */
export const DEFAULT_NOTICE = [
  '## 子智能体模型阶梯（model-ladder 插件）',
  '',
  '- 子智能体按**任务难度**自动选模型（默认阶梯：机械/简单走免费档，常规/复杂走便宜的 Flash 档，复杂档加高推理；**疑难档沿用主智能体的模型**，不额外升档）；',
  '- **顶层会话的模型一律不动**（这条只作用于被派出去的子智能体）；',
  '- 想看规则、价格与"某个任务会被判到哪一档"，调用 `model_ladder` 工具（可传 `text` 与 `toolCalls` 自查）。',
].join('\n')

/**
 * @param {object} [config] profile 传来的配置（可能是 undefined）
 * @returns {object} 归一化后的配置：缺字段一律用默认值，非法值也回默认。
 */
export function normalizeSettings(config = {}) {
  const raw = config && typeof config === 'object' ? config : {}
  return {
    enabled: raw.enabled !== false,
    ladder: normalizeLadder(raw.ladder),
    prices: normalizePrices(raw.prices),
    // 各条路由声明支持哪些 reasoningEffort；没登记 = 没声明支持 → 不发该档要求的 effort。
    efforts: normalizeEfforts(raw.efforts),
    // 价格未知的模型默认**不放行**（白名单语义）；确实要用自家模型时先在 prices 里补一行。
    allowUnpriced: raw.allowUnpriced === true,
    fallbackTier: normalizeTier(raw.fallbackTier, DEFAULT_FALLBACK_TIER),
    denyAbove: nonNegativeNumber(raw.denyAbove, DEFAULT_DENY_ABOVE),
    classify: normalizeClassify(raw.classify),
    notice: raw.notice !== false,
    noticeOrder: finiteNumber(raw.noticeOrder, DEFAULT_NOTICE_ORDER),
    noticeText: nonEmptyString(raw.noticeText) ?? DEFAULT_NOTICE,
  }
}

/** 把一个档名归一成五档之一；不认识就用 `fallback`。 */
export function normalizeTier(value, fallback) {
  return typeof value === 'string' && TIER_ORDER.includes(value) ? value : fallback
}

/**
 * 阶梯归一：逐档、逐字段合并默认值。
 *
 * 允许只写差异（例如 `{ complex: { reasoningEffort: 'medium' } }`），也允许整档换模型；
 * 但**换了模型就必须同时在 `prices` 里登记价格**，否则闸门会拒掉它。
 *
 * `{ inherit: true }` 是**继承档**：不覆盖 provider / model / reasoningEffort，原样用主智能体的路由。
 * 继承档**不需要**（也不应该有）provider / model，所以归一化时跳过那两项的校验与合并。
 * 写了 provider 或 model 就等于"这一档要指定模型"，即退出继承（除非显式 `inherit: true`）。
 *
 * `candidates` 是**候选链**（字符串数组，过滤空值、去重）：运行时按渠道真实可用性挑第一条能用的。
 * 只有在"没显式写 provider"时才沿用默认候选链——显式写了 provider 就等于自己定了渠道。
 */
export function normalizeLadder(raw) {
  const given = raw && typeof raw === 'object' ? raw : {}
  const out = {}
  for (const tier of TIER_ORDER) {
    const base = DEFAULT_LADDER[tier]
    const entry = given[tier] && typeof given[tier] === 'object' ? given[tier] : {}
    const provider = nonEmptyString(entry.provider)
    const model = nonEmptyString(entry.model)
    const candidatesGiven = normalizeCandidates(entry.candidates)
    // 显式 true 一定继承；显式 false 一定不继承；没写时看默认档——
    // 默认就是继承档、且自己没指定模型，才继续继承。
    const inherit = entry.inherit === true
      ? true
      : entry.inherit === false
        ? false
        : base.inherit === true && !provider && !model
    const label = nonEmptyString(entry.label) ?? base.label
    if (inherit) {
      // 继承档只保留"继承"这个语义；provider/model/effort 由主智能体决定，这里不抄一份假的。
      out[tier] = { inherit: true, label }
      continue
    }
    // 从继承档退出来、又没指定模型时，用常规档的具体路由兜底（默认阶梯里最便宜的可用档）。
    const route = base.inherit === true ? DEFAULT_LADDER.normal : base
    // 显式 provider = "这一档由配置显式指定渠道" → 候选链让位（否则"指定了 codearts 却被换成 trae"）。
    const candidates = provider
      ? []
      : (candidatesGiven ?? normalizeCandidates(route.candidates) ?? [])
    out[tier] = {
      inherit: false,
      // 空数组也保留：调用方只需判 `candidates.length`，不必再判"有没有这个键"。
      candidates,
      provider: provider ?? route.provider,
      model: model ?? route.model,
      // `null` 是"显式清掉"（沿用模型默认）；没写才是"用默认档里的值"。
      reasoningEffort: normalizeEffort(entry.reasoningEffort, route.reasoningEffort),
      label,
    }
  }
  return out
}

/** 候选链归一：只认字符串、去空、去重；不是数组就返回 `undefined`（= "没写"）。 */
function normalizeCandidates(value) {
  if (!Array.isArray(value)) return undefined
  const out = []
  for (const item of value) {
    const name = nonEmptyString(item)
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

/**
 * 价格表归一：默认白名单打底，profile 里的条目**逐条覆盖**（不是整体替换）。
 *
 * 理由：整表替换会让"只想新增一个自家模型"变成"必须把三档价格抄一遍"，
 * 抄漏一条的症状是那一档被闸门拒掉、悄悄回落到常规档——很难看出来。
 */
export function normalizePrices(raw) {
  const out = {}
  for (const [key, price] of Object.entries(DEFAULT_PRICES)) {
    out[key] = { input: price.input, output: price.output }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, price] of Object.entries(raw)) {
    if (!price || typeof price !== 'object') continue
    const input = nonNegativeNumber(price.input, undefined)
    const output = nonNegativeNumber(price.output, undefined)
    if (input === undefined && output === undefined) continue
    out[key] = {
      input: input ?? 0,
      output: output ?? 0,
    }
  }
  return out
}

/**
 * 能力表归一：默认几行打底，profile 里的条目**逐条覆盖**（与 `prices` 同一口径）。
 *
 * 只认字符串数组（去空、去重）；非法值（非数组 / 全不是字符串）**跳过这一条**，
 * 保留默认行——这样"只想新增 trae 那一行"不会把 codearts/buddy 的声明一起抹掉。
 * `[]` 是**合法值**：显式声明"这条路由哪个档位都不支持"（与"没登记"区分开）。
 */
export function normalizeEfforts(raw) {
  const out = {}
  for (const [key, list] of Object.entries(DEFAULT_EFFORTS)) out[key] = [...list]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue
    const levels = []
    for (const item of list) {
      if (typeof item !== 'string') continue
      const level = item.trim()
      if (level && !levels.includes(level)) levels.push(level)
    }
    out[key] = levels
  }
  return out
}

/** 判定阈值归一：非法值回落默认，关键词数组允许用户整组替换（空数组 = 这类关键词不生效）。 */
export function normalizeClassify(raw) {
  const given = raw && typeof raw === 'object' ? raw : {}
  return {
    simpleMaxChars: positiveInt(given.simpleMaxChars, DEFAULT_CLASSIFY.simpleMaxChars),
    complexMinChars: positiveInt(given.complexMinChars, DEFAULT_CLASSIFY.complexMinChars),
    hardMinChars: positiveInt(given.hardMinChars, DEFAULT_CLASSIFY.hardMinChars),
    hardMinKeywords: positiveInt(given.hardMinKeywords, DEFAULT_CLASSIFY.hardMinKeywords),
    complexToolCalls: positiveInt(given.complexToolCalls, DEFAULT_CLASSIFY.complexToolCalls),
    hardToolCalls: positiveInt(given.hardToolCalls, DEFAULT_CLASSIFY.hardToolCalls),
    mechanicalKeywords: keywordList(given.mechanicalKeywords, DEFAULT_CLASSIFY.mechanicalKeywords),
    complexKeywords: keywordList(given.complexKeywords, DEFAULT_CLASSIFY.complexKeywords),
  }
}

/** `reasoningEffort`：字符串 = 要求；`null` = 显式清掉；其余（含未写） = 用默认。 */
function normalizeEffort(value, fallback) {
  if (value === null) return undefined
  if (typeof value === 'string' && value.trim()) return value.trim()
  return fallback
}

function keywordList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback]
  return value
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim())
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function finiteNumber(value, fallback) {
  return Number.isFinite(value) ? value : fallback
}

function positiveInt(value, fallback) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function nonNegativeNumber(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback
}
