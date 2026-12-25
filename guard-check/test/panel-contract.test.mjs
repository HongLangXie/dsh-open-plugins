// 契约测试：宿主 `panelInvocations()` 与客户端 `REMOTE.descriptors` 的方法名必须完全一致。
//
// 为什么要有这条：2026-11-03 真机踩过一次——客户端把 `read` 改名成 `status` 只改了一半
// （descriptor 那行漏改），症状是页面上显示 `service(...).status is not a function`。
// 这种"一侧改了另一侧没改"的漂移没有编译期保护，只能用测试钉住。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  createPanelService,
  panelInvocations,
  EDITABLE_FIELDS,
  PANEL_NAMESPACE,
  PANEL_PACKAGE,
  UPDATE_FIELDS,
} from '../src/panel.js'

// 合同（使用者那张表）只在这里写一份，两端的实现都对着它验：
// 页面读得到、保存夹得住、默认值不跑偏。settings.js 的归一化归别人维护，这里不重复断言它。
const CONTRACT_DEFAULTS = Object.freeze({
  autoUpdate: true,
  updateScope: 'any',
  staleDays: 7,
  autoReplace: true,
  maxUpdates: 3,
  maxReplacements: 1,
  retryAfterDays: 7,
})
const CONTRACT_RANGES = Object.freeze({
  staleDays: [1, 90],
  maxUpdates: [1, 10],
  maxReplacements: [1, 3],
  retryAfterDays: [1, 30],
})
const CONTRACT_SCOPES = Object.freeze(['patch', 'minor', 'any'])

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')

/** 从文本里抓 `descriptor('名字'` 形式的方法名。 */
function methodsIn(text) {
  const names = new Set()
  for (const match of text.matchAll(/descriptor\(\s*'([A-Za-z0-9_]+)'/g)) names.add(match[1])
  return [...names].sort()
}

test('宿主 invocations 与客户端 descriptors 的方法名一致', async () => {
  const hostText = await readFile(path.join(pluginRoot, 'src', 'panel.js'), 'utf8')
  const clientText = await readFile(path.join(pluginRoot, 'client.js'), 'utf8')

  const hostMethods = panelInvocations().map((entry) => entry.method).sort()
  const hostDeclared = methodsIn(hostText)
  const clientMethods = methodsIn(clientText)

  assert.deepEqual(hostDeclared, hostMethods, 'src/panel.js 里声明的 descriptor 与 panelInvocations() 不一致')
  assert.deepEqual(clientMethods, hostMethods, 'client.js 的 REMOTE.descriptors 与宿主方法名不一致（会导致 xxx is not a function）')
})

test('服务对象真的暴露了这些方法', () => {
  const service = createPanelService({ dshHome: process.cwd() })
  for (const entry of panelInvocations()) {
    assert.equal(typeof service[entry.method], 'function', `服务缺少方法 ${entry.method}`)
  }
})

// 上面那条只比方法名；这条按仓库规矩逐字段比：id / service / namespace / method / 参数名。
// 只比方法名的后果是"参数名漂了"查不出来——网关按参数名对齐，漂了就是静默无效。
test('两个描述符逐字段对齐（id / service / namespace / method / 参数名）', async () => {
  const clientText = await readFile(path.join(pluginRoot, 'client.js'), 'utf8')
  const ns = clientText.match(/const NS = '([A-Za-z0-9_-]+)'/)
  const pkg = clientText.match(/const PKG = '([A-Za-z0-9_-]+)'/)
  assert.ok(ns && pkg, 'client.js 里找不到 NS / PKG 常量')
  assert.equal(ns[1], PANEL_NAMESPACE, '客户端的 NS 与宿主 PANEL_NAMESPACE 不一致')
  assert.equal(pkg[1], PANEL_PACKAGE, '客户端的 PKG 与宿主 PANEL_PACKAGE 不一致')
  assert.match(clientText, /const REMOTE = Object\.freeze\(\{[\s\S]{0,120}package: PKG/)

  const clientDescriptors = new Map()
  for (const match of clientText.matchAll(/descriptor\('([A-Za-z0-9_]+)',\s*\[([^\]]*)\]\)/g)) {
    clientDescriptors.set(match[1], [...match[2].matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]))
  }

  const host = panelInvocations()
  assert.equal(clientDescriptors.size, host.length, '两端的描述符数量不一致')
  for (const entry of host) {
    assert.equal(entry.id, `${pkg[1]}#${ns[1]}/${entry.method}`)
    assert.equal(entry.service, ns[1])
    assert.equal(entry.namespace, ns[1])
    assert.deepEqual(
      clientDescriptors.get(entry.method),
      entry.parameters.map((p) => p.name),
      `${entry.method} 的参数名两端不一致`,
    )
  }
})

test('面板只接受白名单字段，且不再有任何路径字段', () => {
  assert.ok(EDITABLE_FIELDS.includes('mode'))
  assert.ok(!EDITABLE_FIELDS.includes('lastKey'))
  // 2026-11-03：检查核心搬进插件后，repoPath 这一项被彻底删掉——
  // 安全检查不该要求用户填"仓库在哪"。这条测试防止它被谁加回来。
  assert.ok(!EDITABLE_FIELDS.includes('repoPath'))
  // 同理：工作区也不该是设置项（体检不该让人选"在哪儿跑"）
  assert.ok(!EDITABLE_FIELDS.includes('workspacePath'))
  assert.ok(!EDITABLE_FIELDS.some((f) => /repo|path|workspace/i.test(f)))
})

// 「更新与填补」这组字段：名字要钉住，且必须进得了保存白名单。
// 页面能改但宿主白名单里没有 = 静默丢弃，用户会以为存上了。
test('更新与填补的 7 个字段都在可写白名单里', () => {
  assert.deepEqual(
    [...UPDATE_FIELDS].sort(),
    Object.keys(CONTRACT_DEFAULTS).sort(),
    'UPDATE_FIELDS 与合同那 7 个字段不一致',
  )
  for (const field of UPDATE_FIELDS) {
    assert.ok(EDITABLE_FIELDS.includes(field), `${field} 不在 EDITABLE_FIELDS 里：保存会被静默丢掉`)
  }
})

// 读取侧：页面拿得到这组字段的当前值（默认值必须等于合同）。
test('status 返回的设置里带齐更新与填补字段，缺省时是合同默认值', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'guard-panel-'))
  try {
    const service = createPanelService({ dshHome: dir })
    const envelope = await service.status({})
    assert.equal(envelope.ok, true, `status 失败：${JSON.stringify(envelope.error ?? null)}`)
    const settings = envelope.value.settings
    for (const [field, expected] of Object.entries(CONTRACT_DEFAULTS)) {
      assert.equal(settings[field], expected, `status 的 ${field} 不是合同默认值 ${expected}（看 settings.js 的归一化）`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// 保存侧：走同一个 save 通道，越界数字/非法档位必须被夹到合法区间后落盘。
test('save 能把更新字段写进设置文件，并把越界值夹回区间', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'guard-panel-'))
  try {
    const service = createPanelService({ dshHome: dir })
    const envelope = await service.save({
      autoUpdate: false,
      updateScope: 'nonsense',
      staleDays: 999,
      maxUpdates: 0,
      maxReplacements: 9,
      retryAfterDays: 1,
      autoReplace: false,
    })
    assert.equal(envelope.ok, true, `save 失败：${JSON.stringify(envelope.error ?? null)}`)
    const settings = envelope.value.settings
    assert.equal(settings.autoUpdate, false)
    assert.equal(settings.autoReplace, false)
    assert.equal(settings.updateScope, 'any', '非法档位要退回默认的 any')
    assert.equal(settings.staleDays, 90)
    assert.equal(settings.maxUpdates, 1)
    assert.equal(settings.maxReplacements, 3)
    assert.equal(settings.retryAfterDays, 1)

    const onDisk = JSON.parse(await readFile(path.join(dir, 'guard-check', 'settings.json'), 'utf8'))
    assert.equal(onDisk.staleDays, 90, '盘上也不许留 999 这种越界值')
    assert.equal(onDisk.maxReplacements, 3)
    assert.equal(onDisk.updateScope, 'any')
    assert.equal(onDisk.autoUpdate, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// 页面与宿主对得上：client.js 表单里出现的每个字段名都必须在白名单里，
// 数字字段的 min/max、下拉的档位、兜底默认值必须与合同一致
// （不一致的后果是"用户改了还是被夹掉/回读变了"，看起来像存不上）。
test('客户端表单字段、数字区间、下拉档位与合同一致', async () => {
  const client = await readFile(path.join(pluginRoot, 'client.js'), 'utf8')

  const fields = new Set()
  const reList = [/update\('([A-Za-z0-9_]+)'/g, /numberInput\('([A-Za-z0-9_]+)'/g, /numberRow\('([A-Za-z0-9_]+)'/g, /checkRow\('([A-Za-z0-9_]+)'/g]
  for (const re of reList) {
    for (const match of client.matchAll(re)) fields.add(match[1])
  }
  assert.ok(fields.size > 0, '没从 client.js 里解析出任何表单字段')
  for (const field of fields) {
    assert.ok(EDITABLE_FIELDS.includes(field), `页面在改 ${field}，但宿主白名单里没有它`)
  }
  for (const field of UPDATE_FIELDS) {
    assert.ok(fields.has(field), `页面没有渲染更新字段 ${field}`)
  }

  const numberRows = {}
  for (const match of client.matchAll(/numberRow\('([A-Za-z0-9_]+)',\s*T\.[A-Za-z0-9_]+,\s*(\d+),\s*(\d+)\)/g)) {
    numberRows[match[1]] = [Number(match[2]), Number(match[3])]
  }
  for (const [field, range] of Object.entries(CONTRACT_RANGES)) {
    assert.deepEqual(numberRows[field], [...range], `${field} 的输入框区间与合同不一致`)
  }

  const scopeOptions = [...client.matchAll(/createElement\('option', \{ value: '([a-z]+)', style: optStyle \}/g)]
    .map((m) => m[1])
    .filter((v) => CONTRACT_SCOPES.includes(v))
  assert.deepEqual(scopeOptions, [...CONTRACT_SCOPES], 'updateScope 下拉的档位与合同不一致')

  // 客户端自己的兜底默认值（宿主没给这些键时用的那份）也必须等于合同
  const uBlock = client.match(/const U = \{([\s\S]*?)\n    \}/)
  assert.ok(uBlock, 'client.js 里找不到兜底默认值 U')
  for (const [field, expected] of Object.entries(CONTRACT_DEFAULTS)) {
    const literal = typeof expected === 'string' ? `'${expected}'` : String(expected)
    assert.match(uBlock[1], new RegExp(`\\b${field}: ${literal}`), `client.js 兜底默认值里 ${field} 不是 ${literal}`)
  }
})

// 新分组里引用的每个文案/样式键都必须真的定义了：写成 T.nonexistent 页面上是空白，
// 不会有报错，只能靠这条钉住。
test('client.js 引用的每个 T.* / S.* 键都真的定义了', async () => {
  const client = await readFile(path.join(pluginRoot, 'client.js'), 'utf8')
  const block = (name) => {
    const match = client.match(new RegExp(`const ${name} = \\{([\\s\\S]*?)\\n    \\}`))
    assert.ok(match, `client.js 里找不到 ${name} 定义`)
    return new Set([...match[1].matchAll(/^ {6}([A-Za-z0-9_]+):/gm)].map((m) => m[1]))
  }
  const tKeys = block('T')
  const sKeys = block('S')
  assert.ok(tKeys.size > 10 && sKeys.size > 5, '文案/样式定义没解析出来（格式变了就更新这条测试）')

  for (const [name, keys] of [['T', tKeys], ['S', sKeys]]) {
    for (const match of client.matchAll(new RegExp(`\\b${name}\\.([A-Za-z0-9_]+)`, 'g'))) {
      assert.ok(keys.has(match[1]), `${name}.${match[1]} 没有定义（页面上会是空白）`)
    }
  }
})

// 日夜模式的依据不是"应该没问题"：把 detectScheme 抽出来，用假 document 跑两种主题。
test('detectScheme 按标签色亮度判出日间/夜间两档', async () => {
  const client = await readFile(path.join(pluginRoot, 'client.js'), 'utf8')
  const start = client.indexOf('function detectScheme()')
  assert.ok(start > 0, 'client.js 里找不到 detectScheme()')
  const end = client.indexOf('\n    }', start) + '\n    }'.length
  assert.ok(end > start, 'detectScheme() 函数体没截取完整')
  const source = client.slice(start, end)
  const factory = new Function('document', 'getComputedStyle', `${source}\nreturn detectScheme`)

  const run = (color) => {
    const body = { appendChild() {}, removeChild() {} }
    const doc = { body, createElement() { return { style: { cssText: '' } } } }
    return factory(doc, () => ({ color }))()
  }

  // 夜间主题：label-primary 是亮色 → 必须判成 dark，select 才会设 colorScheme: 'dark'
  assert.equal(run('rgb(230, 230, 230)'), 'dark')
  // 日间主题：label-primary 是深色 → light
  assert.equal(run('rgb(28, 28, 30)'), 'light')
  // 拿不到计算样式时不许猜，返回空串（此时不设 colorScheme，交给宿主默认）
  assert.equal(run(''), '')
})

test('原生下拉必须有日夜模式的样式兜底（否则夜间白底白字）', async () => {
  const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  // ① 必须有探针判主题
  assert.match(client, /function detectScheme\(/, 'client.js 缺少 detectScheme()：原生 select 弹层只认 color-scheme')
  // ② select 必须带上 colorScheme
  assert.match(client, /colorScheme: scheme/, 'select 没有按主题设置 colorScheme')
  // ③ 每个 option 都要有 optStyle（夜间底色与文字色）——数量必须一致
  const options = (client.match(/createElement\('option'/g) ?? []).length
  const styled = (client.match(/style: optStyle/g) ?? []).length
  assert.ok(options > 0, '没找到任何 option')
  assert.equal(styled, options, `有 ${options} 个 option，但只有 ${styled} 个带 optStyle——夜间会白底白字`)
  // ④ 夜间底色与文字色必须落在主题别名变量上（写死颜色在另一套主题下会瞎）
  assert.match(
    client,
    /scheme === 'dark'[\s\S]{0,200}background: 'var\(--dsw-alias-bg-overlay[\s\S]{0,200}color: 'var\(--dsw-alias-label-primary/,
    '夜间 option 的底色/文字色必须用主题别名变量',
  )
})

// 预检弹窗的主按钮（「仍然更新」）：底色与文字必须成对取自宿主主按钮令牌。
// 宿主主题里 `brand-primary` 日间近黑、夜间近白；之前写死 `#ffffff` 文字压夜间近白底 = 一整块白。
test('预检弹窗主按钮用成对的宿主主按钮令牌（夜间不能白底白字）', async () => {
  const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const match = client.match(/primary:\s*\{([^}]*)\}/)
  assert.ok(match, 'client.js 里找不到 G.primary 样式')
  const body = match[1]
  assert.match(body, /background:\s*C\('button-primary-fill'/, '主按钮底色必须用 button-primary-fill')
  assert.match(body, /color:\s*C\('label-primary-foreground'/, '主按钮文字必须用 label-primary-foreground（夜间是深色）')
  assert.doesNotMatch(body, /color:\s*'#fff/i, '主按钮文字不能写死白色')
  assert.doesNotMatch(body, /background:\s*C\('brand-primary'/, '主按钮底色不要直接用 brand-primary')
})
