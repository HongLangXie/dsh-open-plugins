/**
 * crash-guard 的**纯判据**单测：`planHeal` / `pickBestBackup`，不碰文件系统。
 *
 * 真实文件系统上的写回、幂等、`last.json` 与端到端回归在 `heal-once.test.mjs`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BUNDLES_MIN, LOOP_WINDOW_MS, PATCH_MIN_BYTES, pickBestBackup, planHeal } from '../src/heal.js'

const MANIFEST = {
  enabled: [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    'dsh-plugin-alpha',
    'dsh-plugin-beta',
  ],
}

// ---------------------------------------------------------------------------
// 纯判据
// ---------------------------------------------------------------------------

test('planHeal：健康 profile 不需要自愈', () => {
  const plan = planHeal({
    profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-plugin-alpha', 'dsh-plugin-beta'] },
    manifest: MANIFEST,
    patch: { size: 40000 },
  })
  assert.equal(plan.needed, false)
  assert.deepEqual(plan.reasons, [])
})

test('planHeal：bundle 数低于下限 + patch 小 + 有崩溃证据 → 需要自愈（崩溃保护招牌症状）', () => {
  const plan = planHeal({
    profile: { bundles: ['@deepseek-ai/dsh-base'] },
    manifest: MANIFEST,
    patch: { size: 661 },
    recentCrash: true,
  })
  assert.equal(plan.needed, true)
  assert.match(plan.reasons.join(' '), new RegExp(`只剩 1 个 bundle`))
})

test('planHeal：清单里该装的缺失 + patch 小 + 有崩溃证据 → 需要自愈并点名', () => {
  const plan = planHeal({
    profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-plugin-alpha'] },
    manifest: MANIFEST,
    patch: { size: 661 },
    recentCrash: true,
  })
  assert.equal(plan.needed, true)
  assert.match(plan.reasons.join(' '), /dsh-plugin-beta/)
})

test('planHeal：patch 小但 bundles 完整 → 不动（问题 3：合法的小 patch 不许被旧备份覆盖）', () => {
  const plan = planHeal({
    profile: { bundles: MANIFEST.enabled },
    manifest: MANIFEST,
    patch: { size: 67 },
    recentCrash: true,
  })
  assert.equal(plan.needed, false)
  assert.match(plan.reasons.join(' '), /bundles 完整/)
})

test('planHeal：restoreBundles 只收「清单里该有 + profile 真的装着」的包', () => {
  const plan = planHeal({
    profile: { bundles: ['@deepseek-ai/dsh-base'], deps: ['dsh-plugin-alpha'] },
    manifest: MANIFEST,
    patch: { size: 40000 },
  })
  // beta 在清单里但 profile 没装 → 不写回（否则 bundles 会出现装不出来的包）
  assert.deepEqual(plan.restoreBundles, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    'dsh-plugin-alpha',
  ])
})

test('planHeal：installed 里真的有 → 写回', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base'],
      deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
      installed: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
    },
    manifest: MANIFEST,
    patch: { size: 40000 },
  })
  assert.deepEqual(plan.restoreBundles, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    'dsh-plugin-alpha',
    'dsh-plugin-beta',
  ])
})

test('planHeal：deps 里有但 installed 里没有 → 不写回（本次修复的核心）', () => {
  // 2026-11-21 真事故的形状：link:/file: 源目录被删，deps 声明还在、node_modules 里解析不到。
  // 这种包写回 bundles 会让宿主加载失败，等于亲手制造下一次崩溃。
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base'],
      deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
      installed: ['dsh-plugin-alpha'],
    },
    manifest: MANIFEST,
    patch: { size: 40000 },
  })
  assert.deepEqual(plan.restoreBundles, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    'dsh-plugin-alpha',
  ])
  assert.ok(!plan.restoreBundles.includes('dsh-plugin-beta'), '装不出来的包不许写回')
})

test('planHeal：官方包即使不在 deps / installed 里也照样写回', () => {
  const plan = planHeal({
    profile: { bundles: ['@deepseek-ai/dsh-base'], deps: [], installed: [] },
    manifest: MANIFEST,
    patch: { size: 40000 },
  })
  assert.deepEqual(plan.restoreBundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
})

test('planHeal：不传 installed → 退回旧行为（deps 里有就写回）', () => {
  const plan = planHeal({
    profile: { bundles: ['@deepseek-ai/dsh-base'], deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'] },
    manifest: MANIFEST,
    patch: { size: 40000 },
  })
  assert.deepEqual(plan.restoreBundles, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    'dsh-plugin-alpha',
    'dsh-plugin-beta',
  ])
})

test('pickBestBackup：只认明确更大的备份，空壳不算（崩溃保护写的 .bak-* 也可能是空壳）', () => {
  const files = [
    { name: 'cordis.patch.yml.bak-shell', size: 661, mtimeMs: 300 },
    { name: 'cordis.patch.yml.bak-good', size: 36049, mtimeMs: 100 },
    { name: 'cordis.patch.yml.bak-old-good', size: 29977, mtimeMs: 200 },
  ]
  const best = pickBestBackup(files)
  assert.equal(best.name, 'cordis.patch.yml.bak-old-good', '可用备份里取最新的那份')
  assert.equal(pickBestBackup([{ name: 'x', size: 10, mtimeMs: 1 }]), null)
  assert.equal(pickBestBackup([]), null)
})

// ---------------------------------------------------------------------------
// 2026-11-21 审计：三条判据（bundles 少 + patch 小/坏 + 崩溃证据）与崩溃循环熔断
// ---------------------------------------------------------------------------

test('planHeal：bundles 少 + patch 小 + 有崩溃证据 → 自愈', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base'],
      deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
      installed: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
    },
    manifest: MANIFEST,
    patch: { size: 661 },
    recentCrash: true,
  })
  assert.equal(plan.needed, true)
  assert.equal(plan.loopBreak, false)
  assert.deepEqual(plan.restoreBundles, [...MANIFEST.enabled])
})

test('planHeal：bundles 少 + patch 完整 → 不动（问题 2：使用者主动关闭）', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
      deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
    },
    manifest: MANIFEST,
    patch: { size: 36049 },
    // 就算有崩溃日志，patch 完整也不是崩溃保护干的（它两件事一起做）
    recentCrash: true,
  })
  assert.equal(plan.needed, false)
  assert.match(plan.reasons.join(' '), /使用者主动关闭，不动/)
})

test('planHeal：bundles 少 + patch.broken=true + 有崩溃证据 → 自愈', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base'],
      deps: ['dsh-plugin-alpha'],
      installed: ['dsh-plugin-alpha'],
    },
    manifest: MANIFEST,
    patch: { size: 40000, broken: true },
    recentCrash: true,
  })
  assert.equal(plan.needed, true)
  assert.match(plan.reasons.join(' '), /结构损坏/)
})

test('planHeal：bundles 少 + patch 小 + 没有崩溃证据 → 不动（两份真机备份同形，分不开）', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
      deps: ['dsh-plugin-alpha'],
    },
    manifest: MANIFEST,
    patch: { size: 216 },
    recentCrash: false,
  })
  assert.equal(plan.needed, false)
  assert.match(plan.reasons.join(' '), /缺少崩溃证据/)
  assert.match(plan.reasons.join(' '), /使用者主动关闭，不动/)
})

test('planHeal：上次自愈 5 分钟前且有动作 → 只恢复官方包（崩溃循环熔断）', () => {
  const now = Date.parse('2026-11-21T12:00:00.000Z')
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base'],
      deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
      installed: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
    },
    manifest: MANIFEST,
    patch: { size: 661 },
    recentCrash: true,
    lastHeal: {
      at: new Date(now - 5 * 60 * 1000).toISOString(),
      actions: ['bundles +2（dsh-plugin-alpha, dsh-plugin-beta）'],
    },
    now,
  })
  assert.equal(plan.needed, true)
  assert.equal(plan.loopBreak, true)
  assert.deepEqual(plan.restoreBundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
  assert.match(plan.reasons.join(' '), /只恢复官方包/)
})

test('planHeal：上次自愈 30 分钟前 → 正常全量恢复', () => {
  const now = Date.parse('2026-11-21T12:00:00.000Z')
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base'],
      deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
      installed: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
    },
    manifest: MANIFEST,
    patch: { size: 661 },
    recentCrash: true,
    lastHeal: { at: new Date(now - 30 * 60 * 1000).toISOString(), actions: ['bundles +2'] },
    now,
  })
  assert.equal(plan.loopBreak, false)
  assert.deepEqual(plan.restoreBundles, [...MANIFEST.enabled])
})

test('planHeal：lastHeal 为 null → 正常全量恢复', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base'],
      deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
      installed: ['dsh-plugin-alpha', 'dsh-plugin-beta'],
    },
    manifest: MANIFEST,
    patch: { size: 661 },
    recentCrash: true,
    lastHeal: null,
  })
  assert.equal(plan.loopBreak, false)
  assert.deepEqual(plan.restoreBundles, [...MANIFEST.enabled])
})

test('planHeal：上次自愈没有动作（无需动作）→ 不熔断', () => {
  const now = Date.parse('2026-11-21T12:00:00.000Z')
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base'],
      deps: ['dsh-plugin-alpha'],
      installed: ['dsh-plugin-alpha'],
    },
    manifest: MANIFEST,
    patch: { size: 661 },
    recentCrash: true,
    lastHeal: { at: new Date(now - 60 * 1000).toISOString(), actions: [] },
    now,
  })
  assert.equal(plan.loopBreak, false)
})

test('BUNDLES_MIN / PATCH_MIN_BYTES / LOOP_WINDOW_MS 是本文件写死的判据值', () => {
  assert.equal(BUNDLES_MIN, 3)
  assert.equal(PATCH_MIN_BYTES, 6000)
  assert.equal(LOOP_WINDOW_MS, 10 * 60 * 1000)
})

// ---------------------------------------------------------------------------
// 2026-11-26 真机事故：崩溃保护摘完 profile 后，宿主把 patch 重写回"完整"，
// 只剩 bundles 断崖（63 → 4）。旧判据因此永远判"使用者主动关闭"。
// ---------------------------------------------------------------------------

test('planHeal：bundles 断崖式减少 + patch 已被宿主重写回完整 + 崩溃证据 → 自愈', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-plugin-alpha', 'dsh-plugin-beta'],
      deps: ['dsh-plugin-alpha', 'dsh-plugin-beta', 'dsh-plugin-gamma', 'dsh-plugin-delta'],
      installed: ['dsh-plugin-alpha', 'dsh-plugin-beta', 'dsh-plugin-gamma', 'dsh-plugin-delta'],
    },
    manifest: {
      enabled: [
        '@deepseek-ai/dsh-base',
        '@deepseek-ai/dsh-web-app',
        'dsh-plugin-alpha',
        'dsh-plugin-beta',
        'dsh-plugin-gamma',
        'dsh-plugin-delta',
      ],
    },
    // 宿主重写后的 patch：19 KB / 8 条，看起来"完整"
    patch: { size: 19582, entries: 8 },
    recentCrash: true,
    bestBundles: 63,
  })
  assert.equal(plan.needed, true)
  assert.match(plan.reasons.join(' '), /断崖式减少/)
  assert.match(plan.reasons.join(' '), /已被宿主重写回/)
  assert.deepEqual(plan.restoreBundles, [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-web-app',
    'dsh-plugin-alpha',
    'dsh-plugin-beta',
    'dsh-plugin-gamma',
    'dsh-plugin-delta',
  ])
})

test('planHeal：crashSinceSnapshot 单独成立也算崩溃证据（48 分钟后才重启）', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
      deps: ['dsh-plugin-alpha'],
      installed: ['dsh-plugin-alpha'],
    },
    manifest: MANIFEST,
    patch: { size: 661 },
    recentCrash: false,
    crashSinceSnapshot: true,
    bestBundles: 63,
  })
  assert.equal(plan.needed, true)
})

test('planHeal：bundles 断崖式减少但没有崩溃证据 → 不动（不推翻使用者意图）', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
      deps: ['dsh-plugin-alpha'],
      installed: ['dsh-plugin-alpha'],
    },
    manifest: MANIFEST,
    patch: { size: 19582, entries: 8 },
    recentCrash: false,
    crashSinceSnapshot: false,
    bestBundles: 63,
  })
  assert.equal(plan.needed, false)
  assert.match(plan.reasons.join(' '), /缺少崩溃证据/)
})

test('planHeal：小 profile（备份 < 10 个）关掉一半不算断崖', () => {
  const plan = planHeal({
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'],
      deps: ['dsh-plugin-alpha'],
      installed: ['dsh-plugin-alpha'],
    },
    manifest: MANIFEST,
    patch: { size: 19582, entries: 8 },
    recentCrash: true,
    bestBundles: 6,
  })
  assert.equal(plan.needed, false)
  assert.match(plan.reasons.join(' '), /不是断崖式减少/)
})

test('planHeal：bundles 完整 + patch 条目少 → 不动（不是崩溃保护，它两件事一起做）', () => {
  const plan = planHeal({
    profile: { bundles: MANIFEST.enabled, deps: ['dsh-plugin-alpha', 'dsh-plugin-beta'] },
    manifest: MANIFEST,
    patch: { size: 19582, entries: 8 },
    recentCrash: true,
    bestBundles: 63,
  })
  // bundles 完整 = 没有"该装却没装"的包，条目少只是使用者精简过配置，不构成自愈理由
  assert.equal(plan.needed, false)
  assert.deepEqual(plan.reasons, [])
})
