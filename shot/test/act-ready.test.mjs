/**
 * `waitForReady` 的离线回归：**真机上已经被因果实验钉死的那个缺陷**。
 *
 * 缺陷（真机日志）：`Target.createTarget({url})` 之后页面**先停在 `about:blank` 约 1.0–1.3 秒**，
 * 而 `about:blank` 一出生 `document.readyState` 就是 `complete`。旧的 `waitForReady` 只读
 * readyState → 立刻返回 → 点击/输入/断言全打在空白页上（4ms 失败、截图全白）。
 *
 * 所以这里的判据是**顺序**（输入事件必须晚于"离开空白页"的那次探针），不是"函数被调过几次"。
 * 纪律与 `act.test.mjs` 一致：假 CDP / 假 spawn / 假 cleanup，不起浏览器、不出网。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { isAboutBlank, isBlankish } from '../src/drive.mjs'
import { assertLossless, makeHarness, makePage } from './helpers-act.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const driveFile = path.join(here, '..', 'src', 'drive.mjs')

/** 认"就绪探针"那条求值：它一次读 href / readyState / body 子节点数。 */
function isReadyProbe(expression) {
  return String(expression).includes('const href = String(location.href')
}

test('就绪 · isBlankish 的判定（目标本身就是空白页时跳过"等离开"这条）', () => {
  for (const url of [
    'about:blank',
    'ABOUT:BLANK',
    ' about:blank ',
    'about:srcdoc',
    'data:text/html,<b>x</b>',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isBlankish(url), true, `${String(url)} 应算空白页`)
  }
  for (const url of ['http://127.0.0.1:9/act', 'https://example.com/', 'about:version', 'file:///x']) {
    assert.equal(isBlankish(url), false, `${String(url)} 不该算空白页`)
  }
})

test('就绪 · isAboutBlank 只认初始空白页：data: 是**真目标页**，不许算空白', () => {
  // 这两个函数回答的是**不同问题**，所以判据必须不同（把它们合并会让 data: 目标静默失效）：
  //   isBlankish  = "这页有没有可操作的 DOM"（data: 也算没有）
  //   isAboutBlank = "还是不是 Target.createTarget 之后那个一出生就 complete 的空白页"
  for (const url of ['about:blank', 'ABOUT:BLANK', ' about:blank ', 'about:srcdoc', 'about:blank?x=1', 'about:blank#f', 'about:srcdoc#f', '', null, undefined]) {
    assert.equal(isAboutBlank(url), true, `${String(url)} 应算初始空白页`)
  }
  for (const url of ['data:text/html,<h1>hi</h1>', 'data:text/html,', 'http://127.0.0.1:9/act', 'https://example.com/', 'about:version']) {
    assert.equal(isAboutBlank(url), false, `${String(url)} 不该算初始空白页`)
  }
  // 差别就钉在 data: 上：isBlankish 说它空白，isAboutBlank 说它不是。
  for (const url of ['data:text/html,<h1>hi</h1>', 'data:text/html,']) {
    assert.equal(isBlankish(url), true, `${url} 对 isBlankish 算空白页（原语义不许改）`)
    assert.equal(isAboutBlank(url), false, `${url} 对 isAboutBlank 不算空白页（否则条件 1 会被整条跳过）`)
  }
})

test('就绪 · 页面先停在 about:blank 时，动作要等它离开才发（真机缺陷回归）', async () => {
  // 前 2 次探针仍停在 about:blank、readyState 已经是 complete —— 正是真机的形状。
  const page = makePage({ blankPolls: 2 })
  const h = makeHarness(page)
  const result = await h.run({
    url: 'http://127.0.0.1:9/act',
    actions: [{ type: 'click', selector: '#ok' }, { type: 'type', selector: '#field', text: 'abc' }],
  })

  assert.equal(result.ok, true, result.summary)
  assert.equal(result.readyWarning, null, '等到了就该没有 readyWarning')
  assert.deepEqual(result.steps.map((step) => step.ok), [true, true])

  // 顺序证据：所有动作输入都发生在"第 3 次就绪探针"之后。
  const firstInput = h.commands.findIndex(
    (entry) => entry.method === 'Input.dispatchMouseEvent' || entry.method === 'Input.insertText',
  )
  const probeIndexes = h.commands
    .map((entry, index) => (entry.method === 'Runtime.evaluate' && isReadyProbe(entry.params.expression) ? index : -1))
    .filter((index) => index >= 0)
  assert.ok(probeIndexes.length >= 3, `至少探 3 次才可能离开空白页，实际 ${probeIndexes.length} 次`)
  assert.ok(probeIndexes[2] < firstInput, '第 3 次探针必须先于第一个输入事件（不许把动作打在 about:blank 上）')
  assertLossless(result)
})

test('就绪 · 预算内始终没离开 about:blank → 不报错、readyWarning 说清、动作照跑', async () => {
  const startedAt = Date.now()
  const page = makePage({ blankPolls: 100000 })
  const h = makeHarness(page)
  const result = await h.run({
    url: 'http://127.0.0.1:9/act',
    timeoutMs: 400,
    actions: [{ type: 'click', selector: '#ok' }],
  })

  // 有界：等的是 min(5000, 剩余预算)，不许真等 5 秒。
  assert.ok(Date.now() - startedAt < 3000, '就绪等待必须被预算截断')
  assert.equal(result.ok, false, '预算耗尽不算成功（不许假装没事）')
  assert.match(result.readyWarning ?? '', /没有离开 about:blank/, `要说明是空白页没走，实际：${result.readyWarning}`)
  assert.match(result.summary, /页面没就绪/, '摘要里也要体现')
  assert.equal(result.steps.length, 1, '动作照样记一步（不是整次崩掉）')
  assertLossless(result)
})

test('就绪 · 目标本身就是 about:blank 时不因"地址没变"空等', async () => {
  // 页面停在 about:blank，但 body 有内容 → 三条里第 1 条被跳过，第 2、3 条满足即就绪。
  const page = makePage({ url: 'about:blank', bodyChildren: 2 })
  const result = await makeHarness(page).run({ actions: [{ type: 'wait', ms: 1 }] })
  assert.equal(result.ok, true, result.summary)
  assert.equal(result.readyWarning, null)
  assertLossless(result)
})

/** 数「就绪探针」被求值了几次（指纹是那句 `const href = String(location.href`）。 */
function readyPolls(evaluations) {
  return evaluations.filter((expression) => expression.includes('const href = String(location.href')).length
}

test('就绪 · 空白目标（about:blank / data: 空 body）不要求 body 子节点，立即就绪', async () => {
  // 真机形状：空白页 readyState 一出生就是 complete，body 子节点 0。
  // 若对空白目标也要求"渲染出内容"，只能白等满 READY_WAIT_MS。
  const startedAt = Date.now()
  const result = await makeHarness(makePage({ url: 'about:blank', bodyChildren: 0 })).run({
    actions: [{ type: 'wait', ms: 1 }],
  })
  const elapsed = Date.now() - startedAt
  assert.equal(result.ok, true, result.summary)
  assert.equal(result.readyWarning, null, `空白目标不该报"没就绪"，实际：${result.readyWarning}`)
  assert.ok(elapsed < 3000, `空白目标不许再等满预算（实际 ${elapsed}ms）`)
  assertLossless(result)
})

test('就绪 · 非空白目标必须等到离开空白页：调用处漏传第 4 参（目标地址）会立刻"就绪"，本条能分辨', async () => {
  // 假页面永远停在 about:blank（readyState=complete、body 子节点 0），目标却是 http://x/：
  // 接线正确 → 条件 1（必须离开空白页）与条件 3（body 有子节点）都在 → 等到超时、ready:false；
  // 接线丢了 → targetIsBlankish 恒真、两条条件一起失效 → 第一轮就 ready:true、readyWarning 为 null。
  const h = makeHarness(makePage({ url: 'about:blank', bodyChildren: 0 }))
  const startedAt = Date.now()
  const result = await h.run({ url: 'http://x/', timeoutMs: 600, actions: [{ type: 'wait', ms: 1 }] })
  const elapsed = Date.now() - startedAt
  assert.notEqual(result.readyWarning, null, '目标不是空白页却停在 about:blank：必须报"没就绪"（漏传目标地址时这里是 null）')
  assert.match(result.readyWarning, /about:blank/)
  assert.ok(readyPolls(h.evaluations) >= 2, `应有多次轮询，实际 ${readyPolls(h.evaluations)} 次`)
  assert.ok(elapsed >= 300, `应等掉大部分预算（实际 ${elapsed}ms）`)
  assert.ok(elapsed < 4000, `不许等满 READY_WAIT_MS（实际 ${elapsed}ms）`)
  assert.equal(result.steps.length, 1, '超时不抛错：动作照跑完')
  assertLossless(result)
})

test('就绪 · data: 目标是**真页面**：页面还停在 about:blank 时必须等，不许首轮就 ready（真机静默失败回归）', async () => {
  // 真机数据（另一片验过的形状）：`url: 'data:text/html,<h1>hi</h1>'` + `expect text:'hi'`
  //   → ok:false、actions 只花 2–4ms、readyWarning 是 **null**、finalUrl 还是 about:blank。
  // 根因：`isBlankish` 把**所有** data: 当空白 → 条件 1 被整条跳过、条件 3 也被跳过，
  // 只剩 `readyState`，而初始 about:blank 一出生就是 complete → 首轮判就绪。
  //
  // 假页面先停在 about:blank（前 2 次探针），此时正文是空的：`expect hi` 必须**等到**第 3 次探针
  // 之后才可能过。旧实现下它首轮就就绪 → 断言打在空正文上 → ok:false 且 readyWarning 为 null。
  const page = makePage({ url: 'data:text/html,<h1>hi</h1>', blankPolls: 2, bodyChildren: 1, text: 'hi' })
  const h = makeHarness(page)
  const result = await h.run({
    url: 'data:text/html,<h1>hi</h1>',
    timeoutMs: 6000,
    actions: [{ type: 'expect', text: 'hi' }],
  })

  // 1) 必须真的等到页面到达：动作成功、没有就绪告警。
  assert.equal(result.ok, true, `data: 目标必须等到达再动作，实际：${result.summary}`)
  assert.equal(result.readyWarning, null, `等到了就该没有 readyWarning，实际：${result.readyWarning}`)
  // 2) finalUrl 不许还是 about:blank（真机缺陷的症状之一）。
  assert.match(String(result.url), /^data:text\/html,/, `finalUrl 必须是 data: 目标页，实际：${result.url}`)
  assert.notEqual(result.url, 'about:blank')
  // 3) 必须轮询 ≥2 次（旧实现只探 1 次就 ready），且第一个动作晚于第 3 次探针。
  const polls = readyPolls(h.evaluations)
  assert.ok(polls >= 2, `data: 目标停在 about:blank 时必须继续轮询，实际只探了 ${polls} 次`)
  const probeIndexes = h.commands
    .map((entry, index) => (entry.method === 'Runtime.evaluate' && isReadyProbe(entry.params.expression) ? index : -1))
    .filter((index) => index >= 0)
  const firstBodyRead = h.commands.findIndex(
    (entry) => entry.method === 'Runtime.evaluate' && String(entry.params.expression).includes('document.body ? document.body.innerText'),
  )
  assert.ok(firstBodyRead > probeIndexes[0], '读正文必须发生在离开空白页之后（不许打在 about:blank 上）')
  assert.ok(probeIndexes[2] < firstBodyRead, `第 3 次探针必须先于读正文（实际 ${probeIndexes[2]} vs ${firstBodyRead}）`)
  assertLossless(result)
})

test('就绪 · data: 目标始终没到（一直 about:blank）→ readyWarning 非空，不许静默判成功', async () => {
  // 缺陷的"另一半"：等不到的时候**必须说出来**。旧实现在这里 readyWarning 是 null、ok 还可能是 true。
  const h = makeHarness(makePage({ url: 'data:text/html,<h1>hi</h1>', blankPolls: 100000 }))
  const result = await h.run({
    url: 'data:text/html,<h1>hi</h1>',
    timeoutMs: 400,
    actions: [{ type: 'expect', text: 'hi' }],
  })
  assert.notEqual(result.readyWarning, null, 'data: 目标没到达时必须报"没就绪"，不许静默（旧实现这里是 null）')
  assert.match(result.readyWarning, /没有离开 about:blank/, `要说清是没离开空白页，实际：${result.readyWarning}`)
  assert.equal(result.ok, false, '页面没到达、断言没过 → 不许判成功')
  assert.equal(result.steps.length, 1, '超时不抛错：动作照跑完')
  assert.ok(readyPolls(h.evaluations) >= 2, `应有多次轮询，实际 ${readyPolls(h.evaluations)} 次`)
  assertLossless(result)
})

test('就绪 · data: 空 body（`data:text/html,`）+ screenshot 也 ok:true（内联文档不要求 body 子节点）', async () => {
  // 空 body 的 data: 是合法的内联文档：它"到达"了（已离开 about:blank），但没有子节点。
  // 若对它要求"渲染出内容"，只能白等满 READY_WAIT_MS 再奇迹般成功——那也是一种失败。
  const startedAt = Date.now()
  const page = makePage({ url: 'data:text/html,', blankPolls: 1, bodyChildren: 0 })
  const h = makeHarness(page)
  const result = await h.run({ url: 'data:text/html,', timeoutMs: 6000, actions: [{ type: 'screenshot' }] })
  const elapsed = Date.now() - startedAt

  assert.equal(result.ok, true, `空 body 的 data: 也必须 ok:true，实际：${result.summary}`)
  assert.equal(result.readyWarning, null, `不该报没就绪，实际：${result.readyWarning}`)
  assert.equal(result.files.length, 1, '截图要真的写盘')
  assert.ok(readyPolls(h.evaluations) >= 2, `停在 about:blank 时必须等它离开，实际探了 ${readyPolls(h.evaluations)} 次`)
  assert.ok(elapsed < 3000, `不许白等满预算（实际 ${elapsed}ms）`)
  assertLossless(result)
})

test('就绪 · data: 空 body 的目标（真机 11100ms 那种）也立刻收工', async () => {
  // 真机第二、三行：`data:text/html,`（空 body）11100ms、有内容的 data: 7007ms。
  // 两者都是空白目标，都不该等 body 子节点。
  const empty = await makeHarness(makePage({ url: 'data:text/html,', bodyChildren: 0 }))
    .run({ url: 'data:text/html,', timeoutMs: 600, actions: [{ type: 'wait', ms: 1 }] })
  assert.equal(empty.ok, true, empty.summary)
  assert.equal(empty.readyWarning, null)
  assertLossless(empty)
})

test('就绪 · 文档完备但 body 还没有子节点 → 继续等，超时记 readyWarning', async () => {
  // 目标必须是**非空白页**：空白目标不要求 body 子节点（否则要白等满整个预算），
  // 所以这条只能在真实页面上验。
  const page = makePage({ bodyChildren: 0 })
  const result = await makeHarness(page).run({
    url: 'http://127.0.0.1:9/act',
    timeoutMs: 400,
    actions: [{ type: 'wait', ms: 1 }],
  })
  assert.match(result.readyWarning ?? '', /body 子节点=0/, `要指出 body 没渲染，实际：${result.readyWarning}`)
  assertLossless(result)
})
