/**
 * 候选链（"按实际情况挑渠道"）的行为测试。
 *
 * 需求：**按实际情况自动推荐先用哪个渠道，不可用时再用下一个。**
 * 所以这里验的不是"函数能跑"，而是四条口径：
 *   ① 四档（机械/简单/常规/复杂）默认都带候选链（codearts → trae → buddy），`provider` 只当兜底；
 *   ② 运行时按 `state.json` 的 enabled + expiresAt 取**第一个可用**的；
 *   ③ 候选链全不可用 → 回落 `provider`；兜底也被闸门拒 → **保持原配置**（不跳回落档）；
 *   ④ 常规/复杂档都先走渠道（同一个 deepseek-v4.1-flash）；渠道全不可用时兜底是
 *      `commandcode` + 无前缀 model，价格表里没有 → `applied: false` → 不改路由。
 *
 * 时间全部注入（`NOW`），不读真实磁盘、不读真实时钟。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createFailureBlacklist } from '../src/channels.js'
import { applyChoice, judgeTier, priceOf, resolveTier } from '../src/ladder.js'
import { DEFAULT_LADDER, normalizeLadder, normalizeSettings } from '../src/settings.js'

/** 2026-10-22 12:30 +08:00。 */
const NOW = Date.UTC(2026, 9, 22, 4, 30)
const HOUR = 3600_000
const DAY = 24 * HOUR
const FLASH = 'deepseek-v4.1-flash'

const account = (expiresAt, enabled = true) => ({ enabled, expiresAt })
/** 三条渠道都还在有效期内。 */
const allUsable = Object.freeze({
  codearts: account(NOW + DAY),
  trae: account(NOW + 13 * DAY),
  buddy: account(NOW + 27 * DAY),
})
const context = (state = allUsable, extra = {}) => ({ channelState: state, now: NOW, ...extra })

// ───────────────────────── 配置归一 ─────────────────────────

test('默认阶梯：机械/简单档带候选链（最省 → 次省 → 备份），provider 只当兜底', () => {
  for (const tier of ['mechanical', 'simple']) {
    const entry = normalizeSettings().ladder[tier]
    assert.deepEqual(entry.candidates, ['codearts', 'trae', 'buddy'], `${tier} 档必须有候选链`)
    assert.equal(entry.provider, 'trae', `${tier} 档兜底 provider 仍是 trae（候选链全不可用时用它）`)
    assert.equal(entry.model, FLASH)
    assert.match(entry.label, /codearts → trae → buddy/, '标签要写清候选顺序，工具里看得见')
    // 候选链里的渠道必须都在价格白名单里，否则运行时会被闸门拒掉
    for (const provider of entry.candidates) {
      assert.ok(`${provider}/${FLASH}` in normalizeSettings().prices, `${provider}/${FLASH} 必须在价格白名单里`)
    }
  }
  // 常规/复杂：**也带**候选链（先走渠道，模型是同一个 Flash）；provider 仍是 commandcode（只当兜底）
  for (const tier of ['normal', 'complex']) {
    const entry = normalizeSettings().ladder[tier]
    assert.deepEqual(entry.candidates, ['codearts', 'trae', 'buddy'], `${tier} 档也要先走渠道`)
    assert.equal(entry.provider, 'commandcode', `${tier} 档兜底 provider 仍是 commandcode`)
    assert.equal(entry.model, FLASH, `${tier} 档用渠道侧的无前缀 model`)
  }
  // 疑难档仍是继承档
  assert.equal(normalizeSettings().ladder.hard.inherit, true)
  assert.equal('candidates' in normalizeSettings().ladder.hard, false, '继承档连候选链都不该有')
})

test('normalizeLadder：candidates 过滤空值、去重；非数组当没写', () => {
  const ladder = normalizeLadder({ mechanical: { candidates: ['codearts', ' codearts ', '', '  ', 'trae', 42] } })
  assert.deepEqual(ladder.mechanical.candidates, ['codearts', 'trae'])
  // 非数组 = "没写" → 沿用默认候选链
  assert.deepEqual(normalizeLadder({ mechanical: { candidates: 'codearts' } }).mechanical.candidates, ['codearts', 'trae', 'buddy'])
  assert.deepEqual(normalizeLadder({ mechanical: { candidates: [] } }).mechanical.candidates, [], '显式空数组 = 明确不要候选链')
})

test('normalizeLadder：显式写 provider 就等于"自己定渠道"，候选链让位', () => {
  const ladder = normalizeLadder({ mechanical: { provider: 'buddy' } })
  assert.equal(ladder.mechanical.provider, 'buddy')
  assert.deepEqual(ladder.mechanical.candidates, [], '指定了渠道就不该再被换成候选链里的别的渠道')
  assert.equal(resolveTier(normalizeSettings({ ladder: { mechanical: { provider: 'buddy' } } }), 'mechanical', context()).provider, 'buddy')
})

// ───────────────────────── 运行时挑渠道 ─────────────────────────

test('resolveTier：三条都可用 → 命中候选链第一个（codearts，最省）', () => {
  const settings = normalizeSettings()
  const choice = resolveTier(settings, 'mechanical', context())
  assert.equal(choice.applied, true)
  assert.equal(choice.fallback, false)
  assert.equal(choice.source, 'candidates')
  assert.equal(choice.provider, 'codearts')
  assert.equal(choice.entry.provider, 'codearts')
  assert.equal(choice.entry.model, FLASH)
  assert.equal(choice.entry.reasoningEffort, undefined, '机械档不要求 effort')
  assert.match(choice.reason, /候选链命中/)
  assert.match(choice.reason, /codearts/)
})

test('resolveTier：codearts 过期（token 每天刷新）→ 退到第二个 trae', () => {
  const settings = normalizeSettings()
  const state = { ...allUsable, codearts: account(NOW - HOUR) }
  const choice = resolveTier(settings, 'mechanical', context(state))
  assert.equal(choice.applied, true)
  assert.equal(choice.source, 'candidates')
  assert.equal(choice.entry.provider, 'trae')
  assert.equal(choice.entry.model, FLASH)
  assert.equal(priceOf(settings, 'mechanical').input, 0, '档位自己配的 price 仍按 provider=trae 算')
})

test('resolveTier：buddy 被禁用 / 只有一个可用 → 命中那一个', () => {
  const settings = normalizeSettings()
  const onlyBuddy = { buddy: account(NOW + 27 * DAY) }
  assert.equal(resolveTier(settings, 'simple', context(onlyBuddy)).entry.provider, 'buddy')
  const disabledCodearts = { ...allUsable, codearts: account(NOW + DAY, false) }
  assert.equal(resolveTier(settings, 'simple', context(disabledCodearts)).entry.provider, 'trae')
})

test('resolveTier：全过期 → 回落到 entry.provider（兜底 trae）', () => {
  const settings = normalizeSettings()
  const expired = {
    codearts: account(NOW - HOUR),
    trae: account(NOW - DAY),
    buddy: account(NOW - DAY),
  }
  const choice = resolveTier(settings, 'mechanical', context(expired))
  assert.equal(choice.applied, true, '兜底 provider 仍在白名单里 → 照常可用')
  assert.equal(choice.source, 'fallback-provider')
  assert.equal(choice.provider, 'trae')
  assert.equal(choice.entry.provider, 'trae')
  assert.match(choice.reason, /候选链没有可用渠道/)
  assert.match(choice.reason, /兜底 provider trae/)
  assert.match(choice.reason, /额度已过期/)
})

test('resolveTier：没有 state.json（另一台机器没装 our-free-model）→ 兜底 provider，插件照常工作', () => {
  const settings = normalizeSettings()
  const choice = resolveTier(settings, 'mechanical', { channelState: {}, now: NOW })
  assert.equal(choice.applied, true)
  assert.equal(choice.entry.provider, 'trae')
  assert.equal(choice.source, 'fallback-provider')
  // 连上下文都不给（老调用方式）也必须照常工作
  const noContext = resolveTier(settings, 'mechanical')
  assert.equal(noContext.applied, true)
  assert.equal(noContext.entry.provider, 'trae')
  assert.equal(noContext.source, 'fallback-provider')
})

test('resolveTier：兜底 provider 也被闸门拒 → applied=false（保持原配置，不跳回落档）', () => {
  // 候选链只留 codearts，模型换成白名单里没有的：候选与兜底都过不了闸门
  const withChain = normalizeSettings({ ladder: { mechanical: { candidates: ['codearts'], model: 'unknown/model' } } })
  assert.deepEqual(withChain.ladder.mechanical.candidates, ['codearts'], '候选链要留着才测得到这条路径')

  const choice = resolveTier(withChain, 'mechanical', context())
  assert.equal(choice.applied, false)
  assert.equal(choice.fallback, false, '不许跳到 normal 档（那会把"用最省的"变成"用付费的"）')
  assert.equal(choice.entry, null)
  assert.equal(choice.source, 'candidates')
  assert.match(choice.reason, /保持宿主原配置不动/)
  assert.match(choice.reason, /不在价格白名单里/)
})

test('resolveTier：候选链全过期 + 兜底那条路也没过闸门 → applied=false，且理由里点名兜底 provider', () => {
  // buddy 过期 → 兜底 trae；但 trae 上没有 deepseek-v4-pro 的白名单行 → 闸门拒
  const settings = normalizeSettings({ ladder: { mechanical: { candidates: ['buddy'], model: 'deepseek/deepseek-v4-pro' } } })
  assert.equal(settings.ladder.mechanical.provider, 'trae')
  const choice = resolveTier(settings, 'mechanical', context({ buddy: account(NOW - HOUR) }))
  assert.equal(choice.applied, false)
  assert.equal(choice.fallback, false)
  assert.equal(choice.source, 'fallback-provider')
  assert.equal(choice.provider, 'trae')
  assert.match(choice.reason, /兜底 provider trae.*也没过闸门/)
  assert.match(choice.reason, /trae\/deepseek\/deepseek-v4-pro 不在价格白名单里/)
})

test('失败拉黑：10 分钟内的渠道在选择时被跳过，换下一条', () => {
  const settings = normalizeSettings()
  const failures = createFailureBlacklist({ now: () => NOW })
  const isBlacklisted = (provider, at) => failures.isBlacklisted(provider, at)
  assert.equal(resolveTier(settings, 'mechanical', context(allUsable, { isBlacklisted })).entry.provider, 'codearts')

  failures.fail('codearts')
  const afterCodearts = resolveTier(settings, 'mechanical', context(allUsable, { isBlacklisted }))
  assert.equal(afterCodearts.entry.provider, 'trae')
  assert.equal(afterCodearts.source, 'candidates')

  failures.fail('trae')
  assert.equal(resolveTier(settings, 'mechanical', context(allUsable, { isBlacklisted })).entry.provider, 'buddy')

  failures.fail('buddy')
  const allDown = resolveTier(settings, 'mechanical', context(allUsable, { isBlacklisted }))
  assert.equal(allDown.source, 'fallback-provider')
  assert.equal(allDown.entry.provider, 'trae', '候选链全被拉黑 → 兜底 provider')
})

// ───────────────────────── 常规/复杂档也走渠道 ─────────────────────────

test('常规档：有可用渠道（codearts）→ 命中 codearts 的免费 Flash，不走付费路由', () => {
  const settings = normalizeSettings()
  const choice = resolveTier(settings, 'normal', context())
  assert.equal(choice.applied, true)
  assert.equal(choice.fallback, false)
  assert.equal(choice.source, 'candidates')
  assert.equal(choice.provider, 'codearts')
  assert.equal(choice.entry.provider, 'codearts')
  assert.equal(choice.entry.model, FLASH, '渠道侧是无前缀 id')
  assert.equal(choice.entry.reasoningEffort, undefined, '常规档不要求 effort')
  assert.deepEqual(choice.price, { input: 0, output: 0 }, '渠道是额度型 0 价')
  assert.match(choice.reason, /候选链命中/)
  assert.match(choice.reason, /codearts/)
})

test('复杂档：要 high → 只挑**声明支持它**的渠道（三条里只有 buddy 声明），并真的带上 high', () => {
  const settings = normalizeSettings()
  const choice = resolveTier(settings, 'complex', context())
  assert.equal(choice.applied, true)
  assert.equal(choice.source, 'candidates')
  assert.equal(choice.entry.provider, 'buddy', 'codearts/trae 没声明 high，只有 buddy 声明了')
  assert.equal(choice.entry.model, FLASH)
  assert.equal(choice.entry.reasoningEffort, 'high', '声明支持就真的发出去')
  assert.equal(choice.effortSkipped, false)
  // 跳过的两条要写明"为什么不选它"（不是黑箱）
  assert.deepEqual(choice.skipped.map((item) => item.provider), ['codearts', 'trae'])
  for (const item of choice.skipped) assert.match(item.why, /未声明支持 reasoningEffort high/)
  assert.match(choice.reason, /候选链命中 buddy/)
  assert.match(choice.reason, /带 reasoningEffort high/)

  // buddy 也不可用：退回"按可用性"的第一条（codearts，最省不变），但**不发** high，并把原因写出来
  const noBuddy = { ...allUsable, buddy: account(NOW - HOUR) }
  const second = resolveTier(settings, 'complex', context(noBuddy))
  assert.equal(second.applied, true)
  assert.equal(second.entry.provider, 'codearts', '没有支持 high 的渠道时，最省优先的排序不变')
  assert.equal(second.entry.reasoningEffort, undefined, '不支持就不发：宁可不加，也不发一个上游不认的档位')
  assert.equal(second.effortSkipped, true)
  assert.match(second.effortNote, /codearts\/deepseek-v4\.1-flash 未声明支持 reasoningEffort high/)
  assert.match(second.reason, /本次不发该字段/)
  // applyChoice 里 effort 被真的删掉（不是写个 undefined 进去）
  const applied = applyChoice({ provider: 'x', model: 'y', reasoningEffort: 'medium' }, second.entry)
  assert.equal('reasoningEffort' in applied, false)
})

test('回归：常规/复杂档候选链全不可用（没有 state.json）→ applied=false，不改路由', () => {
  const settings = normalizeSettings()
  const noState = { channelState: {}, now: NOW }
  for (const tier of ['normal', 'complex']) {
    const choice = resolveTier(settings, tier, noState)
    assert.equal(choice.applied, false, `${tier} 档不许改路由`)
    assert.equal(choice.fallback, false, '不许跳回落档')
    assert.equal(choice.entry, null)
    assert.equal(choice.source, 'fallback-provider')
    assert.equal(choice.provider, 'commandcode', '兜底 provider 仍是 commandcode')
    assert.match(choice.reason, /保持宿主原配置不动/)
    // 兜底那条路由（commandcode + 无前缀 model）故意不在价格白名单里 → 闸门拒
    assert.match(choice.reason, /commandcode\/deepseek-v4\.1-flash 不在价格白名单里/)
  }

  // 疑难档仍是继承：一个字段都不覆盖
  const hard = resolveTier(settings, 'hard', context())
  assert.equal(hard.applied, false)
  assert.equal(hard.inherit, true)
  assert.equal(hard.reason, 'inherit')
  assert.equal(hard.entry, null)
  assert.equal(hard.source, 'inherit')
})

test('回归：显式把某档换成 codearts 时，闸门放行且不会被候选链改掉', () => {
  const settings = normalizeSettings({ ladder: { mechanical: { provider: 'codearts', model: FLASH } } })
  assert.deepEqual(settings.ladder.mechanical.candidates, [])
  const choice = resolveTier(settings, 'mechanical', context())
  assert.equal(choice.applied, true)
  assert.equal(choice.fallback, false)
  assert.equal(choice.source, 'provider')
  assert.equal(choice.entry.provider, 'codearts')
  assert.deepEqual(priceOf(settings, 'mechanical'), { input: 0, output: 0 })
})

test('judgeTier 带上下文时，表里显示的是运行时真正会用的那条渠道', () => {
  const settings = normalizeSettings()
  const expired = { ...allUsable, codearts: account(NOW - HOUR) }
  const row = judgeTier(settings, 'mechanical', context(expired))
  assert.equal(row.allowed, true)
  assert.equal(row.provider, 'trae', '档位表里的 provider 列必须是"现在会用"的那条')
  assert.equal(row.entry.provider, 'trae')
  assert.equal(row.source, 'candidates')
  assert.deepEqual(row.price, { input: 0, output: 0 })

  // 不给上下文时仍按档位自己配的 provider（老行为）
  assert.equal(judgeTier(settings, 'mechanical').provider, 'trae')
  assert.equal(judgeTier(settings, 'mechanical').source, 'fallback-provider')
  // 默认档的 provider 兜底正好也是 trae，两种口径此时一致
  assert.equal(DEFAULT_LADDER.mechanical.provider, 'trae')
})
