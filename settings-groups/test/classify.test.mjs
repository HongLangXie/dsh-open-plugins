/**
 * 分类纯函数的单测：每条判据都用假 `BundleInfo` 钉住。
 *
 * 假数据的形状照抄本机 `plugin_manager list_bundles` 的真实输出
 * （`availability` / `source` / `rows[].rowId|entryId|moduleName`），
 * 不是自己编的字段名——否则测试绿灯、真机上分类全错。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { classifyBundles, classifyKind, isThirdPartySource, keysForRow } from '../src/classify.js'

/** 固定的时间源：`generatedAt` 要能断言，不能每次跑都不一样。 */
const NOW = () => new Date('2026-11-03T06:00:00.000Z')

/** 造一个 profile 里的自写插件（本项目最常见的形态）。 */
function ownBundle(overrides = {}) {
  return {
    name: 'dsh-plugin-jira',
    official: false,
    availability: 'profile',
    version: '0.1.5',
    source: 'link:D:\\repo\\plugins\\jira',
    enabled: true,
    installed: true,
    rows: [{ rowId: 'jira', moduleName: 'dsh-plugin-jira', entryId: 'include:jira' }],
    overrides: [],
    ...overrides,
  }
}

/** 递归找 undefined：面板/网关要求普通 JSON，混一个 undefined 就判"有损"。 */
function undefinedPaths(value, at = '$', found = []) {
  if (value === undefined) found.push(at)
  else if (Array.isArray(value)) value.forEach((item, index) => undefinedPaths(item, `${at}[${index}]`, found))
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) undefinedPaths(item, `${at}.${key}`, found)
  }
  return found
}

// ---------------------------------------------------------------------------
// 1. 四类怎么判
// ---------------------------------------------------------------------------

test('availability=installation → official（不看 official 字段：实测 dsh-base 的 official 是 false）', () => {
  const base = {
    name: '@deepseek-ai/dsh-base',
    official: false,
    availability: 'installation',
    version: '0.2.1-rc.2',
    rows: [{ rowId: 'tool-plugin-manager', moduleName: '@deepseek-ai/dsh-plugin-manager/tools', entryId: 'include:tool-plugin-manager' }],
  }
  assert.equal(classifyKind(base), 'official')
  // official:true 的可选目录同样归 official
  assert.equal(classifyKind({ ...base, name: '@deepseek-ai/dsh-experimental-auto-review', official: true }), 'official')
})

test('availability=profile + source 以 link: 开头 → own（本项目 pnpm Junction 的形态）', () => {
  assert.equal(classifyKind(ownBundle()), 'own')
  assert.equal(classifyKind(ownBundle({ source: 'link:E:/somewhere/else' })), 'own')
})

test('availability=profile + source 是 <name>@<range> → thirdparty（含 scope）', () => {
  assert.equal(classifyKind(ownBundle({
    name: 'dsh-better-sidebar',
    source: 'dsh-better-sidebar@^0.28.0',
    rows: [{ rowId: 'better-sidebar', moduleName: 'dsh-better-sidebar', entryId: 'include:better-sidebar' }],
  })), 'thirdparty')
  assert.equal(classifyKind(ownBundle({
    name: '@caob23/dsh-browser-control',
    source: '@caob23/dsh-browser-control@^1.0.17',
    rows: [{ rowId: 'dsh-browser-control', moduleName: '@caob23/dsh-browser-control' }],
  })), 'thirdparty')
  // tag 也算（`@michengai/dsh-im-connect@1.0.8` 就是精确版本）
  assert.equal(isThirdPartySource('@michengai/dsh-im-connect@1.0.8'), true)
  // 契约里 source 示例写过只留 range 的形态，也要认
  assert.equal(isThirdPartySource('^0.28.0'), true)
})

test('availability=profile + source 以 file: / github: / git+ / git: 开头 → thirdparty', () => {
  for (const source of [
    'file:D:\\dl\\dsh-git-graph-0.1.8.tgz',
    'github:example/dsh-commandcode-goat',
    'git+https://github.com/x/y.git',
    'git:https://github.com/x/y.git',
  ]) {
    assert.equal(classifyKind(ownBundle({ source })), 'thirdparty', `${source} 应归 thirdparty`)
  }
})

test('availability=profile + source 为空 → 看包名：@deepseek-ai/ 是 official，其余 unknown', () => {
  assert.equal(classifyKind(ownBundle({ name: '@deepseek-ai/dsh-web-app', source: undefined })), 'official')
  assert.equal(classifyKind(ownBundle({ name: '@deepseek-ai/dsh-web-app', source: '' })), 'official')
  assert.equal(classifyKind(ownBundle({ name: 'dsh-plugin-unknown-one', source: undefined })), 'unknown')
  assert.equal(classifyKind(ownBundle({ name: 'some-dir-name', source: '' })), 'unknown')
})

test('source 有值但认不出形状 → unknown（不硬塞进三组）', () => {
  assert.equal(classifyKind(ownBundle({ source: 'D:\\somewhere\\local-dir' })), 'unknown')
  assert.equal(classifyKind(ownBundle({ source: 'workspace:*' })), 'unknown')
  // link: 不许被 name@range 抢走
  assert.equal(classifyKind(ownBundle({ source: 'link:D:/repo/plugins/jira' })), 'own')
})

// ---------------------------------------------------------------------------
// 2. availability=missing 必须跳过
// ---------------------------------------------------------------------------

test('availability=missing 跳过：不产出 entry，也不计入 stats.bundles', () => {
  const result = classifyBundles([
    ownBundle(),
    {
      name: '@deepseek-ai/dsh-subagent-codex',
      official: true,
      availability: 'missing',
      installTarget: { spec: '@deepseek-ai/dsh-subagent-codex@0.2.1-rc.2', version: '0.2.1-rc.2' },
      rows: [],
    },
  ], { now: NOW })

  assert.equal(result.stats.bundles, 1, 'missing 的 bundle 不参与统计')
  assert.deepEqual(result.entries.map((entry) => entry.bundle), ['dsh-plugin-jira'])
})

// ---------------------------------------------------------------------------
// 3. rows 缺失 / 空数组：仍然要产出一条，否则 bundle 会从界面上消失
// ---------------------------------------------------------------------------

test('rows 缺失仍然产出一条 entry，keys 用包名那几项', () => {
  const result = classifyBundles([ownBundle({ name: 'dsh-plugin-token-usage', rows: undefined })], { now: NOW })
  assert.equal(result.entries.length, 1)
  const [entry] = result.entries
  assert.deepEqual(entry.keys, ['dsh-plugin-token-usage', 'token-usage'])
  assert.equal(entry.kind, 'own')
})

test('rows 是空数组与 rows 缺失行为一致', () => {
  const empty = classifyBundles([ownBundle({ rows: [] })], { now: NOW })
  const missing = classifyBundles([ownBundle({ rows: undefined })], { now: NOW })
  assert.deepEqual(empty.entries, missing.entries)
})

// ---------------------------------------------------------------------------
// 4. keys：给全、去重、丢空串与非字符串
// ---------------------------------------------------------------------------

test('keys 去重且保序（rowId / entryId / 去 include: / 包名 / 去 scope / 去 dsh-plugin-）', () => {
  const bundle = ownBundle()
  const keys = keysForRow(bundle, { rowId: 'jira', moduleName: 'dsh-plugin-jira', entryId: 'include:jira' })
  assert.deepEqual(keys, ['jira', 'include:jira', 'dsh-plugin-jira'])
})

test('keys：scoped 包名同时给出全名与去 scope 形式；moduleName 只取末段', () => {
  const bundle = ownBundle({
    name: '@caob23/dsh-browser-control',
    source: '@caob23/dsh-browser-control@^1.0.17',
  })
  const keys = keysForRow(bundle, {
    rowId: 'browser-control',
    moduleName: '@caob23/dsh-browser-control',
    entryId: 'include:browser-control',
  })
  assert.deepEqual(keys, ['browser-control', 'include:browser-control', '@caob23/dsh-browser-control', 'dsh-browser-control'])
})

test('keys：moduleName 带子路径时只取最后一段；空串与非字符串一律丢掉', () => {
  const bundle = ownBundle({ name: '@eddyskywalker/dsh-chatgpt-subscription' })
  const keys = keysForRow(bundle, {
    rowId: 'dsh-chatgpt-subscription-progress-updates',
    moduleName: '@eddyskywalker/dsh-chatgpt-subscription/progress-updates',
    entryId: 'include:dsh-chatgpt-subscription-progress-updates',
  })
  assert.ok(keys.includes('progress-updates'), 'moduleName 末段要在候选键里')
  assert.ok(keys.includes('dsh-chatgpt-subscription-progress-updates'))
  assert.ok(keys.includes('@eddyskywalker/dsh-chatgpt-subscription'))
  assert.ok(keys.includes('dsh-chatgpt-subscription'))

  const messy = keysForRow(
    { name: 'dsh-plugin-x' },
    { rowId: '', entryId: '   ', moduleName: 42 },
  )
  assert.deepEqual(messy, ['dsh-plugin-x', 'x'], '空串与非字符串不许进 keys')
  assert.deepEqual(messy.filter((key) => typeof key !== 'string' || key === ''), [])
})

// ---------------------------------------------------------------------------
// 5. 多条 entry / stats / generatedAt
// ---------------------------------------------------------------------------

test('同一个 bundle 的多行摊平成多条 entries（客户端按 keys 命中第一个即可）', () => {
  const result = classifyBundles([ownBundle({
    name: '@eddyskywalker/dsh-chatgpt-subscription',
    version: '0.46.1',
    source: '@eddyskywalker/dsh-chatgpt-subscription@^0.46.1',
    rows: [
      { rowId: 'dsh-chatgpt-subscription', moduleName: '@eddyskywalker/dsh-chatgpt-subscription', entryId: 'include:dsh-chatgpt-subscription' },
      { rowId: 'dsh-chatgpt-subscription-progress-updates', moduleName: '@eddyskywalker/dsh-chatgpt-subscription/progress-updates', entryId: 'include:dsh-chatgpt-subscription-progress-updates' },
    ],
  })], { now: NOW })

  assert.equal(result.entries.length, 2)
  assert.equal(result.entries[0].bundle, '@eddyskywalker/dsh-chatgpt-subscription')
  assert.equal(result.entries[1].kind, 'thirdparty')
  assert.equal(result.entries[0].version, '0.46.1')
  assert.ok(result.entries[1].keys.includes('progress-updates'))
  // 每条 entry 的字段面固定
  for (const entry of result.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['bundle', 'keys', 'kind', 'source', 'version'])
  }
})

test('stats 按 kind 计条目数，bundles 是参与统计的 bundle 个数，generatedAt 用传入的时间', () => {
  const result = classifyBundles([
    { name: '@deepseek-ai/dsh-base', availability: 'installation', version: '0.2.1-rc.2', rows: [{ rowId: 'a', moduleName: '@deepseek-ai/dsh-a' }] },
    ownBundle(),
    ownBundle({ name: 'dsh-plugin-ble', source: 'link:D:/repo/plugins/ble', rows: [{ rowId: 'ble', moduleName: 'dsh-plugin-ble', entryId: 'include:ble' }] }),
    ownBundle({ name: 'dsh-better-sidebar', source: 'dsh-better-sidebar@^0.28.0', rows: [{ rowId: 'better-sidebar', moduleName: 'dsh-better-sidebar' }] }),
    ownBundle({ name: 'dsh-git-graph', source: 'dsh-git-graph@^0.1.8', rows: [{ rowId: 'git-graph', moduleName: 'dsh-git-graph' }] }),
    ownBundle({ name: 'mystery-dir', source: undefined, rows: [{ rowId: 'mystery', moduleName: 'mystery-dir' }] }),
    { name: '@deepseek-ai/dsh-subagent-codex', availability: 'missing', rows: [] },
  ], { now: NOW })

  assert.deepEqual(result.stats, { official: 1, own: 2, thirdparty: 2, unknown: 1, bundles: 6 })
  assert.equal(result.generatedAt, '2026-11-03T06:00:00.000Z')
  assert.equal(
    result.stats.official + result.stats.own + result.stats.thirdparty + result.stats.unknown,
    result.entries.length,
    '四类之和必须等于 entries 条数',
  )
})

test('空列表：entries 为空、stats 全 0（不是抛错）', () => {
  const result = classifyBundles([], { now: NOW })
  assert.deepEqual(result.entries, [])
  assert.deepEqual(result.stats, { official: 0, own: 0, thirdparty: 0, unknown: 0, bundles: 0 })
})

test('缺 version / source 时一律给 null（不许留 undefined）', () => {
  const result = classifyBundles([{ name: 'dsh-plugin-x', availability: 'profile', rows: [{ rowId: 'x', moduleName: 'dsh-plugin-x' }] }], { now: NOW })
  const [entry] = result.entries
  assert.equal(entry.version, null)
  assert.equal(entry.source, null)
  assert.deepEqual(undefinedPaths(result), [], '整份 RESULT 里不许出现 undefined（网关会判"不是普通 JSON"）')
})

test('非数组输入抛 TypeError（让 panel 包成 list-failed，而不是悄悄返回空分类）', () => {
  assert.throws(() => classifyBundles(undefined), TypeError)
  assert.throws(() => classifyBundles({ entries: [] }), TypeError)
  // 数组里混入 null / 非对象：跳过，不炸
  assert.deepEqual(classifyBundles([null, 42, ownBundle()], { now: NOW }).stats.bundles, 1)
})
