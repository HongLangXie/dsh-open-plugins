/**
 * 只读工具 `model_ladder`：注册、返回值装配、纯文本渲染。
 *
 * 拆自 `index.js`（装配那一半）：五档表 + 价格 + 本次判定，给模型自查、也给人核对。
 * 它与"换模型"没有任何耦合——工具读的是同一批纯函数（`classify` / `resolveTier` / `judgeTier`），
 * 注册失败也只警告、不影响选模型（见 `index.js` 的 `warnOnce` 语义）。
 */
import { classify } from './classify.js'
import { judgeTier } from './gate.js'
import { resolveTier } from './ladder.js'
import { TIER_ORDER } from './settings.js'
import { describe } from './util.js'

/** 注册只读工具 `model_ladder`：五档表 + 价格 + 本次判定。 */
export function registerTool(ctx, { settings, memory, warnOnce, channelContext }) {
  const tool = {
    name: 'model_ladder',
    description:
      '查看 model-ladder 的五档模型阶梯、各档价格，以及"某段任务文本会被判到哪一档"。' +
      '只读、不发起模型请求。想确认自己这次被派到的活值不值得用贵模型、或核对判定规则时用它。',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: '要判定的任务文本（不传时：能拿到调用者的子任务就用它，否则按空文本处理）',
        },
        toolCalls: {
          type: 'number',
          description: '已经发生的工具调用次数（只会上调档位，不会下调）',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          denyAbove: { type: 'number' },
          fallbackTier: { type: 'string' },
          textSource: { type: 'string' },
          decision: {
            type: 'object',
            properties: {
              tier: { type: 'string' },
              reason: { type: 'string' },
              applied: { type: 'boolean' },
              fallback: { type: 'boolean' },
              inherit: { type: 'boolean' },
              // 渠道是怎么来的：'candidates'（候选链命中）/ 'fallback-provider'（兜底）/
              // 'provider'（这一档自己定的）/ 'inherit'（继承主智能体）。
              source: { type: 'string' },
              // 可空字段只写说明、不写 type（插件规范第六节：output.schema 不许联合类型）：
              entry: { description: 'string｜两档都被闸门拒时为 null' },
              reasoningEffort: { description: 'string｜实际会发出的 effort；该档不要求或路由不支持时为 null' },
              effortRequested: { description: 'string｜这一档配置里要求的 effort；没要求时为 null' },
              effortNote: { description: 'string｜要求了 effort 但没发出的原因；正常发出或没要求时为 null' },
              // 候选链逐条被跳过的原因（**全量、不截断**）：只有这样"候选全不可用"才可诊断。
              skippedChannels: {
                type: 'array',
                description: '候选链里被跳过的渠道与原因（全量）',
                items: { type: 'string' },
              },
              gateReason: { description: 'string｜没有被拒时为 null' },
              channelNote: { description: 'string｜这一档没有候选链时为 null' },
            },
            required: ['tier', 'reason', 'applied', 'fallback'],
          },
          tiers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                tier: { type: 'string' },
                label: { type: 'string' },
                provider: { type: 'string' },
                model: { type: 'string' },
                reasoningEffort: { description: 'string｜实际会发出的 effort；不要求或该路由不支持时为 null' },
                effortRequested: { description: 'string｜该档要求的 effort；没要求时为 null' },
                effortNote: { description: 'string｜要求了却发不出去的原因；否则为 null' },
                inputPrice: { description: 'number｜价格未知时为 null' },
                outputPrice: { description: 'number｜价格未知时为 null' },
                costPerMillion: { description: 'number｜价格未知时为 null' },
                allowed: { type: 'boolean' },
                gateReason: { description: 'string｜该档可用时为 null' },
                inherit: { type: 'boolean' },
                selected: { type: 'boolean' },
              },
              required: ['tier', 'label', 'provider', 'model', 'allowed', 'selected'],
            },
          },
        },
        required: ['denyAbove', 'fallbackTier', 'textSource', 'decision', 'tiers'],
      },
      render(args, value) {
        return [{ type: 'text', text: renderToolText(value) }]
      },
    },
    // 返回值必须 JSON 可序列化、且**不许出现 undefined**（插件规范第六节）：可空字段一律写 null。
    async execute(args, exec) {
      // 渠道状态读不出来也照常出结果（`readChannelState` 自己不抛，这里再兜一层）。
      let context = {}
      try {
        context = await channelContext()
      } catch {
        context = {}
      }
      return buildToolValue({ settings, memory, args, exec, context })
    },
  }

  try {
    const dispose = ctx.tools.register(tool)
    return typeof dispose === 'function' ? dispose : undefined
  } catch (error) {
    // 注册失败（例如 schema 不被宿主接受）不该让整个插件挂掉：选模型仍然要工作。
    warnOnce('tool-failed', `注册工具 model_ladder 失败（选模型不受影响）：${describe(error)}`)
    return undefined
  }
}

function buildToolValue({ settings, memory, args, exec, context = {} }) {
  const given = typeof args?.text === 'string' ? args.text : undefined
  const remembered = given === undefined ? memory.recall(exec?.agent) : undefined
  const text = given ?? remembered ?? ''
  const toolCalls = Number.isFinite(args?.toolCalls) ? Math.max(0, Math.floor(args.toolCalls)) : 0

  const verdict = classify({ text, toolCalls }, settings.classify)
  const choice = resolveTier(settings, verdict.tier, context)
  const entry = choice.entry
  const source = choice.source ?? 'provider'

  return {
    denyAbove: settings.denyAbove,
    fallbackTier: settings.fallbackTier,
    textSource: given !== undefined ? 'argument' : (remembered !== undefined ? 'agent-task' : 'empty'),
    decision: {
      tier: verdict.tier,
      reason: verdict.reason,
      applied: choice.applied,
      fallback: choice.fallback,
      inherit: choice.inherit === true,
      source,
      entry: entry ? `${entry.provider}/${entry.model}` : null,
      reasoningEffort: entry?.reasoningEffort ?? null,
      // 这一档**要求**的 effort 与实际**会发**的 effort 是两件事：不支持时后者是 null，并给出一句为什么。
      effortRequested: settings?.ladder?.[choice.tier]?.reasoningEffort ?? null,
      effortNote: choice.effortNote ?? null,
      // 候选链逐条被跳过的原因（全量）：没有这句，"候选全不可用"就是个黑箱。
      skippedChannels: (choice.skipped ?? []).map((item) => `${item?.provider ?? '?'}：${item?.why ?? '不可用'}`),
      gateReason: choice.gateReason ?? null,
      // 候选链/兜底才有这一句：**为什么**用了这条渠道（工具输出里必须看得见）。
      channelNote: source === 'candidates' || source === 'fallback-provider' ? choice.reason : null,
    },
    tiers: TIER_ORDER.map((tier) => {
      const judgment = judgeTier(settings, tier, context)
      const rowEntry = judgment.entry
      return {
        tier,
        label: rowEntry?.label ?? tier,
        provider: rowEntry?.provider ?? '',
        model: rowEntry?.model ?? '',
        reasoningEffort: rowEntry?.reasoningEffort ?? null,
        // 要求的 effort 与"实际会发的"分开显示：不一致时 `effortNote` 说明为什么。
        effortRequested: judgment.effortRequested ?? null,
        effortNote: judgment.effortNote ?? null,
        inputPrice: judgment.price ? judgment.price.input : null,
        outputPrice: judgment.price ? judgment.price.output : null,
        costPerMillion: judgment.cost ?? null,
        allowed: judgment.allowed,
        gateReason: judgment.allowed ? null : judgment.reason,
        inherit: judgment.inherit === true,
        selected: choice.applied && tier === choice.tier,
      }
    }),
  }
}

/** 档位的中文名：只用于渲染那句"采用哪一档"，与判定结果无关。 */
const TIER_NAMES = Object.freeze({ mechanical: '机械', simple: '简单', normal: '常规', complex: '复杂', hard: '疑难' })

function tierName(tier) {
  return TIER_NAMES[tier] ?? String(tier ?? '?')
}

function renderToolText(value) {
  if (!value || typeof value !== 'object') return 'model_ladder：还没有结果'
  const decision = value.decision ?? {}
  // 继承档的 `reason` 是给程序判的标记（'inherit'），给人看要换成一句话。
  const reason = decision.reason === 'inherit'
    ? '该档是继承档：沿用主智能体的路由'
    : (decision.reason ?? '')
  const lines = [
    `判定：${decision.tier ?? '?'} 档（${reason}）`,
  ]
  if (decision.inherit === true) {
    // 继承 = **正确结果**，既不是"没得选"（被闸门拒），也不是回落：
    // 因此这里单独分一支，别让它掉进下面的"采用：无"。
    lines.push(
      `采用：**${tierName(decision.tier)}档：继承主智能体**` +
      '（不覆盖 provider/model/effort，不做路由覆盖）→ 保持宿主原配置',
    )
  } else if (decision.applied) {
    const suffix = decision.fallback ? ' ← 被闸门拒后回落' : ''
    lines.push(`采用：${decision.entry}${decision.reasoningEffort ? `（reasoningEffort: ${decision.reasoningEffort}）` : ''}${suffix}`)
  } else {
    lines.push(`采用：无（${decision.gateReason ?? '两档都被价格闸门拒'}）→ 保持宿主原配置`)
  }
  // 候选链档位：把"为什么是这条渠道"直接写出来（跳过谁、为什么），否则换渠道是黑箱。
  if (decision.channelNote) lines.push(`渠道：${decision.channelNote}`)
  // effort 没发出去时必须说清是哪条路由不声明支持（否则"复杂档带 high"就成了默认假话）。
  if (decision.effortNote) lines.push(`reasoningEffort：${decision.effortNote}`)
  // 候选链逐条被跳过的原因（全量）：这是"候选全不可用"唯一可诊断的出口。
  if (Array.isArray(decision.skippedChannels) && decision.skippedChannels.length) {
    lines.push(`跳过：${decision.skippedChannels.join('；')}`)
  }
  lines.push('', '档位 / 模型 / 价格(输入→输出 $/百万) / 闸门')
  for (const row of value.tiers ?? []) {
    const inherit = row.inherit === true
    // 继承档没有自己的 provider/model/价格：留空会读成"配错了"，这里显式写清楚。
    const route = inherit ? '—（继承主智能体）' : `${row.provider}/${row.model}`
    const price = inherit
      ? '—'
      : row.costPerMillion === null
        ? '价格未知'
        : `$${row.inputPrice}→$${row.outputPrice}`
    // 要求了 effort 却发不出去时，闸门那一列要写明（否则行上显示"可用"会让人以为 high 真发出去了）。
    const effort = row.effortNote ? `，${row.effortNote}` : ''
    const gate = inherit ? '继承' : row.allowed ? `可用${effort}` : `拒：${row.gateReason}`
    lines.push(`${row.selected ? '▶' : ' '} ${row.tier.padEnd(10)} ${route}  ${price}  ${gate}`)
  }
  lines.push('', `价格闸门 denyAbove = $${value.denyAbove}/百万 token；回落档 = ${value.fallbackTier}`)
  return lines.join('\n')
}
