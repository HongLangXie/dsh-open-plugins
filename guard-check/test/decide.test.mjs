// decide.js: the action rules, fed with plain objects. No fs, no network, no clock.
import assert from 'node:assert/strict'
import test from 'node:test'

import { decide, decideAll, updateAllowed, isBroken, inCooldown, authorSilenceDays, describePlan, DEFAULTS } from '../src/decide.js'

const now = new Date('2026-11-12T10:00:00Z')
const row = (over = {}) => ({
  name: 'pkg',
  spec: '^1.0.0',
  kind: 'npm',
  installedVersion: '1.0.8',
  latestVersion: '1.0.37',
  publishedAt: '2026-11-12T08:00:00Z',
  daysSincePublish: 0,
  outdated: true,
  error: null,
  ...over,
})
const healthy = { ok: true, problems: [] }
const broken = { ok: false, problems: ['入口 index.js 不存在'], structural: true }

test('updateAllowed：patch 随便、minor 看档位、major 只在 any 放行', () => {
  assert.equal(updateAllowed('1.0.8', '1.0.37', 'patch'), true)
  assert.equal(updateAllowed('1.0.8', '1.1.0', 'patch'), false)
  assert.equal(updateAllowed('1.0.8', '1.1.0', 'minor'), true)
  assert.equal(updateAllowed('1.0.8', '2.0.0', 'minor'), false)
  assert.equal(updateAllowed('1.0.8', '2.0.0', 'any'), true)
  // 0.x 的次版本按大改算：semver 里它本来就可能破坏兼容
  assert.equal(updateAllowed('0.28.0', '0.32.0', 'minor'), false)
  assert.equal(updateAllowed('0.28.0', '0.32.0', 'any'), true)
  assert.equal(updateAllowed('0.28.0', '0.28.9', 'patch'), true)
  // 非 semver 标签没法判档位：只有 any 认
  assert.equal(updateAllowed('2026-10', '2026-11', 'minor'), false)
  assert.equal(updateAllowed('2026-10', '2026-11', 'any'), true)
})

test('isBroken 只认显式的 ok:false；没探过不算坏', () => {
  assert.equal(isBroken(broken), true)
  assert.equal(isBroken(healthy), false)
  assert.equal(isBroken(undefined), false)
})

test('有新版 → 更新；超范围 / 关了自动更新 → 待人工', () => {
  assert.equal(decide({ row: row(), health: healthy, now }).action, 'update')
  assert.equal(decide({ row: row(), health: healthy, now }).version, '1.0.37')
  assert.equal(decide({ row: row({ latestVersion: '2.0.0' }), health: healthy, now, settings: { updateScope: 'minor' } }).action, 'report')
  assert.equal(decide({ row: row(), health: healthy, now, settings: { autoUpdate: false } }).action, 'report')
})

test('上次失败 → 退避期内不再试，过期后允许再试', () => {
  const actions = { packages: { pkg: { lastResult: 'failed', lastAttemptAt: '2026-11-10T00:00:00Z', lastError: 'pnpm exited 1' } } }
  const blocked = decide({ row: row(), health: healthy, actions, now })
  assert.equal(blocked.action, 'wait-retry')
  assert.match(blocked.reason, /pnpm exited 1/)
  const later = decide({ row: row(), health: healthy, actions, now: new Date('2026-11-18T00:00:00Z') })
  assert.equal(later.action, 'update')
  assert.equal(inCooldown({ lastResult: 'ok', lastAttemptAt: '2026-11-10T00:00:00Z' }, now), false)
})

test('每轮更新名额有上限', () => {
  const plan = decide({ row: row(), health: healthy, now, counters: { updates: 3 }, settings: { maxUpdates: 3 } })
  assert.equal(plan.action, 'wait-retry')
  assert.match(plan.reason, /名额/)
})

test('已损坏 + 作者 7 天没发布 → 自建填补', () => {
  const plan = decide({ row: row({ outdated: false, daysSincePublish: 9 }), health: broken, now })
  assert.equal(plan.action, 'replace')
  assert.match(plan.reason, /9 天/)
})

test('已损坏 + 作者刚发过 → 先等作者；边界 7 天算「久」', () => {
  assert.equal(
    decide({ row: row({ outdated: false, daysSincePublish: 2 }), health: broken, now }).action,
    'wait-author',
  )
  assert.equal(
    decide({ row: row({ outdated: false, daysSincePublish: 7 }), health: broken, now }).action,
    'replace',
  )
})

test('本地压缩包坏了：没有上游可拉，只能报给人工', () => {
  const plan = decide({ row: row({ kind: 'file-tarball', outdated: false, error: '本地压缩包' }), health: broken, now })
  assert.equal(plan.action, 'report')
})

test('关掉自建填补 / 名额用尽 → 不动手', () => {
  assert.equal(
    decide({ row: row({ outdated: false, daysSincePublish: 30 }), health: broken, now, settings: { autoReplace: false } }).action,
    'report',
  )
  assert.equal(
    decide({
      row: row({ outdated: false, daysSincePublish: 30 }),
      health: broken,
      now,
      counters: { replacements: 1 },
      settings: { maxReplacements: 1 },
    }).action,
    'wait-retry',
  )
})

test('自己的插件、正常、上游未知三条出口', () => {
  assert.equal(decide({ row: row({ kind: 'own-local', outdated: false }), health: healthy, now }).action, 'ok')
  assert.equal(decide({ row: row({ outdated: false }), health: healthy, now }).action, 'ok')
  const unknown = decide({ row: row({ outdated: false, error: 'ENOTFOUND' }), health: healthy, now })
  assert.equal(unknown.action, 'report')
  assert.match(unknown.reason, /上游未知/)
})

test('decideAll：坏包排前面、名额按顺序发、计数对得上', () => {
  const rows = [
    row({ name: 'alpha', outdated: false, daysSincePublish: 30 }),
    row({ name: 'beta', latestVersion: '1.0.9', daysSincePublish: 1 }),
    row({ name: 'gamma', outdated: false, daysSincePublish: null }),
  ]
  const health = { alpha: broken, beta: healthy, gamma: healthy }
  const { plans, counts } = decideAll({ rows, health, now, settings: { maxUpdates: 1, maxReplacements: 1 } })
  assert.deepEqual(plans.map((p) => p.name), ['alpha', 'beta', 'gamma'])
  assert.equal(plans[0].action, 'replace')
  assert.equal(plans[1].action, 'update')
  assert.equal(plans[2].action, 'ok')
  assert.equal(counts.replacements, 1)
  assert.equal(counts.updates, 1)
})

test('authorSilenceDays：查不到发布时间给 null（当「没人可等」）', () => {
  assert.equal(authorSilenceDays({ daysSincePublish: 3 }, now), 3)
  assert.equal(authorSilenceDays({ daysSincePublish: null }, now), null)
  assert.equal(authorSilenceDays(null, now), null)
})

test('describePlan 给人话', () => {
  assert.match(describePlan({ action: 'update', reason: '1.0.8 → 1.0.37' }), /^更新：/)
  assert.match(describePlan({ action: 'replace', reason: 'x' }), /^自建填补：/)
  assert.equal(DEFAULTS.staleDays, 7)
})

test('结构坏才许自建：包目录缺失先让装回来，端口类探针失败只报告', () => {
  const missing = decide({
    row: row({ outdated: false, daysSincePublish: 30 }),
    health: { ok: false, structural: true, missing: true, problems: ['iface：包目录不存在'] },
    now,
  })
  assert.equal(missing.action, 'report')
  assert.match(missing.reason, /先把它装回来/)

  const runtime = decide({
    row: row({ outdated: false, daysSincePublish: 30 }),
    health: { ok: false, structural: false, problems: ['x：127.0.0.1:9777 没在监听'] },
    now,
  })
  assert.equal(runtime.action, 'report')
  assert.match(runtime.reason, /结构完好/)
})

test('宿主已拒绝更新的包，不再去下载预审（否则白烧 7 天冷却）', () => {
  const plan = decide({ row: row({ hostRefusal: 'not installed from a registry' }), health: healthy, now })
  assert.equal(plan.action, 'report')
  assert.match(plan.reason, /宿主不允许更新/)
})

test('七天冷却内不重复起自建会话（replacedRecently 真被接线）', () => {
  const actions = { packages: { pkg: { lastResult: 'ok', lastAttemptAt: '2026-11-10T00:00:00Z', replacedAt: '2026-11-10T00:00:00Z' } } }
  const plan = decide({ row: row({ outdated: false, daysSincePublish: 30 }), health: broken, actions, now })
  assert.equal(plan.action, 'wait-retry')
  assert.match(plan.reason, /已经起过自建会话/)
})

test('跳过名单里的包只报"有新版本"，不动手（例如自己就是 shell 引擎的包）', () => {
  const skip = decide({ row: row(), health: healthy, now, settings: { skipPackages: ['pkg'] } })
  assert.equal(skip.action, 'report')
  assert.match(skip.reason, /跳过名单/)
  assert.match(skip.reason, /1\.0\.37/)
  // 名单外照旧
  assert.equal(decide({ row: row(), health: healthy, now, settings: { skipPackages: ['other'] } }).action, 'update')
})

test('非 registry 源（github:/本地包）不能走升级通道 → 判「删或重做」，不再白试 npm', () => {
  const gh = decide({ row: row({ kind: 'github', latestVersion: '0.8.1', installedVersion: '0.7.7' }), health: healthy, now })
  assert.equal(gh.action, 'dispose')
  assert.match(gh.reason, /删掉重装或自己重做/)
})
