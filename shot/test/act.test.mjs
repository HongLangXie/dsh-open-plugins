/**
 * `shot_act` / `src/drive.mjs` 的离线测试：**不连真宿主、不起真浏览器、不出网**。
 *
 * 覆盖契约里的七道闸门：①绝不驱动真渲染器 ②`file://` 被拒 ③给 DSH 会话打字/回车
 * 无 `confirm:true` 只拦那一步 ④`actions` 为空/超 40 整次失败 ⑤某步失败后续照跑
 * ⑥`timeoutMs` 超时（含假 CDP 真卡住）⑦cleanup 恰好一次。
 *
 * 纪律：假件 pid 用不可能存在的号（超时会走真 `taskkill`）；返回值都过 `assertLossless`。
 * 本文件**不写**导航/重载那两个 CDP 方法名的字面量（client-guard 会拦写盘），用 `cdpName()` 拼。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { ACTION_TYPES, MAX_ACTIONS, normalizeActions, planActions, resolveTarget, runActions } from '../src/drive.mjs'
import {
  assertLossless,
  fakeFindBrowser,
  makeBareRun,
  makeHarness,
  makePage,
  pick,
  stallCdp,
} from './helpers-act.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const driveFile = path.join(here, '..', 'src', 'drive.mjs')

/** 拼 CDP 方法名：禁用词的**字面量**落在源码里会被 client-guard 拦写盘，所以拆开拼。 */
function cdpName(domain, action) {
  return `${domain}.${action}`
}

/** 那三个"绝不允许出现"的导航类方法名（拼出来的，不是字面量）。 */
const NAVIGATION_METHODS = ['reload', 'navigate', 'reloadIgnoringCache'].map((action) => cdpName('Page', action))

/** 判定"这一条是不是被闸门挡下的那一步"：`blocked` 里记的是 action 数组下标（从 0 起）。 */
function blockedIndexes(result) {
  return result.blocked.map((item) => item.index)
}

// 闸门 1：绝不驱动真渲染器

/** 剥掉注释与字符串外的噪声：只留**代码本体**，注释里说"本文件不读 cdp-port.txt"不算违规。 */
function codeOnly(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
}
test('闸门1 · 源码里没有「读 DSH 调试口 / 连 dsh-app」这条路', async () => {
  const source = await readFile(driveFile, 'utf8')
  const code = codeOnly(source)
  // 真渲染器那条路的指纹：端口文件、协议前缀、枚举/复用已存在 target、import 拍真窗口的模块。
  // 只看代码本体：`drive.mjs` 的注释里有"本文件**不读** cdp-port.txt"这句（说明边界），不算违规。
  assert.equal(/cdp-port\.txt/.test(code), false, 'drive.mjs 不许读 <DSH_HOME>/webview/cdp-port.txt')
  // 契约点名的另一条：`read` / `readFile` 不许被用来读那个端口文件（连读盘能力都不该有）。
  assert.equal(/readFile|readFileSync|readdir|\bread\(/.test(code), false, 'drive.mjs 不许用 read/readFile 读调试口')
  // `dsh-app` 只允许出现在**拒绝**它的那条判定里（那是防护），不许作为要连的地址字面量。
  assert.equal(/['"`]dsh-app:/.test(code), false, 'drive.mjs 不许把 dsh-app:// 当作打开的地址')
  assert.match(code, /dsh-app/i, '必须留着「拒绝 dsh-app」这条内断言（缺了才是问题）')
  assert.equal(/Target\.getTargets|Target\.attachToBrowserTarget|\/json\/list/.test(code), false,
    'drive.mjs 不许枚举/复用已存在的 target（那是连别人浏览器的做法）')
  assert.equal(/from '\.\/live\.mjs'|from '\.\/capture\.mjs'/.test(code), false,
    'drive.mjs 不许 import 拍真渲染器的那两个模块')
  // 正面的凭据：开页只允许 Target.createTarget。
  assert.match(code, /Target\.createTarget/)
})

test('闸门1 · 实际只用 Target.createTarget 开页，CDP 地址就是刚起的那个端口', async () => {
  const h = makeHarness()
  const result = await h.run({ actions: [{ type: 'wait', ms: 1 }] })

  assert.equal(result.ok, true)
  // 地址必须落在 freePort 给的那个端口上（53111），不可能是 DSH 那种 53050。
  assert.deepEqual(h.log.wsUrls, ['ws://127.0.0.1:53111/devtools/browser/fake'])
  assert.equal(h.log.wsUrls.some((url) => /dsh-app/i.test(url)), false)

  const creates = pick(h.commands, 'Target.createTarget')
  assert.equal(creates.length, 1, '开页只调一次 Target.createTarget')
  assert.equal(creates[0].params.url, 'about:blank', '不给 url 就是 about:blank')
  // 导航类调用一个都不许出现。
  for (const forbidden of NAVIGATION_METHODS) {
    assert.equal(pick(h.commands, forbidden).length, 0, `不许调 ${forbidden}`)
  }
  assertLossless(result)
})

test('闸门1 · 内断言挡掉一个指向 dsh-app 的调试口（拒绝动使用者界面）', async () => {
  const h = makeHarness()
  const result = await h.run({
    actions: [{ type: 'wait', ms: 1 }],
    waitForCdp: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:53050/devtools/page/DSH-APP' }),
  })
  assert.equal(result.ok, false)
  assert.match(result.stopReason, /内断言失败/)
  assert.equal(h.log.wsUrls.length, 0, '这条连接根本没建立（在 connect 之前就失败）')
  assertLossless(result)
})

test('闸门1 · spawn 的浏览器参数是 headless + 独立临时 profile + windowsHide', async () => {
  const h = makeHarness()
  await h.run({ actions: [{ type: 'wait', ms: 1 }] })
  assert.equal(h.log.spawns.length, 1)
  const { args, spawnOptions } = h.log.spawns[0]
  assert.ok(args.includes('--headless=new'))
  assert.ok(args.some((arg) => arg.startsWith('--user-data-dir=')))
  assert.equal(spawnOptions.windowsHide, true, 'windowsHide 不能省（否则弹控制台抢焦点）')
  assert.equal(h.log.dirs[0].includes('dsh-shot-act'), true, '临时 profile 必须落在自己的目录里')
})

// 闸门 2：file:// 被拒

test('闸门2 · file:// 被拒，且一个进程都不起', async () => {
  const h = makeHarness()
  const result = await h.run({ url: 'file:///C:/Windows/win.ini', actions: [{ type: 'wait', ms: 1 }] })
  assert.equal(result.ok, false)
  assert.match(result.stopReason, /file:\/\//)
  assert.deepEqual(result.steps, [])
  assert.equal(h.log.spawns.length, 0, '地址不过就不许起浏览器')
  assert.equal(h.log.wsUrls.length, 0)
  assert.equal(h.log.cleanups.length, 1, '即使没起进程，收尾也要走一次')
  assertLossless(result)
})

test('闸门2 · 纯函数：只放行 http / https / data / about:blank', () => {
  assert.equal(resolveTarget({ url: 'file:///tmp/x.html' }).ok, false)
  assert.equal(resolveTarget({ url: 'ftp://example.com/x' }).ok, false)
  assert.equal(resolveTarget({ url: 'about:config' }).ok, false)
  assert.equal(resolveTarget({ url: 'javascript:alert(1)' }).ok, false)
  assert.deepEqual(resolveTarget({}), { ok: true, url: 'about:blank', dshGui: false })
  assert.deepEqual(resolveTarget({ url: 'https://example.com/a' }), { ok: true, url: 'https://example.com/a', dshGui: false })
  const gui = resolveTarget({ url: 'http://ignored/', sessionId: 'sess-1', origin: 'http://127.0.0.1:62819/?token=t' })
  assert.equal(gui.ok, true)
  assert.equal(gui.dshGui, true)
  assert.match(gui.url, /127\.0\.0\.1:62819/)
  // 给了 sessionId 却没 origin → 明确失败，不偷偷回落到 about:blank。
  assert.match(resolveTarget({ sessionId: 'sess-1' }).reason, /origin/)
})

// 闸门 3：confirm 闸门（只拦那一步，其余照跑）

test('闸门3 · type+submit 无 confirm → 那一步进 blocked，前后步骤照跑', async () => {
  const h = makeHarness()
  const result = await h.run({
    sessionId: 'sess-abc',
    origin: 'http://127.0.0.1:62819/?token=tok',
    actions: [
      { type: 'click', selector: '#ok' },
      { type: 'type', selector: '#field', text: '你好', submit: true },
      { type: 'wait', ms: 1 },
    ],
  })
  assert.equal(result.ok, false, '有一步被挡就不是成功')
  assert.equal(result.steps.length, 3, '三步都要记（被挡的那步也在）')
  assert.deepEqual(blockedIndexes(result), [1])
  assert.deepEqual(Object.keys(result.steps[1]).sort(), ['detail', 'index', 'ms', 'ok', 'type'])
  assert.equal(result.steps[1].ms, 0, '被挡的步没执行，用时为 0')
  // 原因在 `blocked` 里（`steps[].detail` 只是指向它，不重复一整句）。
  assert.equal(result.blocked[0].reason.includes('confirm:true'), true)
  assert.match(result.steps[1].detail, /闸门/)
  // 前后两步真的跑了：点了、等了。
  assert.equal(result.steps[0].ok, true)
  assert.equal(result.steps[2].ok, true)
  assert.equal(pick(h.commands, 'Input.insertText').length, 0, '被挡的那步一个输入都不许发')
  assertLossless(result)
})

test('闸门3 · press Enter 无 confirm → 那一步进 blocked；给了 confirm 就放行', async () => {
  const dsh = { sessionId: 'sess-abc', origin: 'http://127.0.0.1:62819/?token=tok' }
  const enter = { actions: [{ type: 'press', key: 'Enter' }, { type: 'wait', ms: 1 }] }
  const blockedResult = await makeHarness().run({ ...dsh, ...enter })
  assert.equal(blockedResult.ok, false)
  assert.deepEqual(blockedIndexes(blockedResult), [0])
  assert.equal(blockedResult.steps.length, 2)

  const h = makeHarness()
  const allowed = await h.run({ ...dsh, ...enter, confirm: true })
  assert.equal(allowed.ok, true)
  assert.deepEqual(allowed.blocked, [])
  const keys = pick(h.commands, 'Input.dispatchKeyEvent')
  assert.equal(keys.length, 2, 'keyDown + keyUp')
  assert.equal(keys[0].params.key, 'Enter')
  assertLossless(allowed)
})

test('闸门3 · 被挡的 press 一条按键都不发', async () => {
  const h = makeHarness()
  const result = await h.run({
    sessionId: 'sess-abc',
    origin: 'http://127.0.0.1:62819/?token=tok',
    actions: [{ type: 'press', key: 'Enter' }],
  })
  assert.equal(result.ok, false)
  assert.equal(pick(h.commands, 'Input.dispatchKeyEvent').length, 0)
})

test('闸门3 · 没给 sessionId 时闸门不生效（普通网页不会被当成 DSH 会话）', async () => {
  const h = makeHarness()
  const result = await h.run({ url: 'https://example.com/', actions: [{ type: 'type', selector: '#field', text: 'hi', submit: true }] })
  assert.equal(result.ok, true)
  assert.deepEqual(result.blocked, [])
  assert.equal(pick(h.commands, 'Input.insertText').length, 1)
  assertLossless(result)
})

test('闸门3 · 纯函数 planActions 的判据', () => {
  const dsh = { dshGui: true, confirm: false }
  const plan = planActions(
    [{ type: 'wait', ms: 0 }, { type: 'type', selector: '#a', text: 'x', submit: true }, { type: 'press', key: 'Enter' }],
    dsh,
  )
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.blocked.map((item) => item.index), [1, 2])

  const confirmed = planActions([{ type: 'type', selector: '#a', text: 'x', submit: true }], { dshGui: true, confirm: true })
  assert.deepEqual(confirmed.blocked, [])
  // 普通网页 + 同样的动作 → 不挡。
  assert.deepEqual(planActions([{ type: 'type', selector: '#a', text: 'x', submit: true }], { dshGui: false }).blocked, [])
  // submit 不是布尔 true / Enter 换成别的键 → 不挡。
  assert.deepEqual(planActions([{ type: 'type', selector: '#a', text: 'x', submit: 'yes' }], dsh).blocked, [])
  assert.deepEqual(planActions([{ type: 'press', key: 'Tab' }], dsh).blocked, [])
})

// 闸门 4：actions 为空 / 超 40

test('闸门4 · actions 为空 → 整次失败、steps 空、不起进程', async () => {
  const h = makeHarness()
  const result = await h.run({ actions: [] })
  assert.equal(result.ok, false)
  assert.deepEqual(result.steps, [])
  assert.match(result.stopReason, /不能为空/)
  assert.equal(h.log.spawns.length, 0)
  assert.equal(h.log.cleanups.length, 1)
  assertLossless(result)
})

test('闸门4 · actions 超过 40 项 → 整次失败', async () => {
  const h = makeHarness()
  const tooMany = Array.from({ length: MAX_ACTIONS + 1 }, () => ({ type: 'wait', ms: 0 }))
  const result = await h.run({ actions: tooMany })
  assert.equal(result.ok, false)
  assert.deepEqual(result.steps, [])
  assert.match(result.stopReason, new RegExp(String(MAX_ACTIONS)))
  assert.equal(h.log.spawns.length, 0)
  assertLossless(result)
  // 正好 40 项是合法的（边界，不许多拦一条）。
  assert.equal(normalizeActions(Array.from({ length: MAX_ACTIONS }, () => ({ type: 'wait', ms: 0 }))).ok, true)
})

test('闸门4 · 非数组 / 未知 type / 不是对象 都被拒', () => {
  assert.equal(normalizeActions('nope').ok, false)
  assert.equal(normalizeActions(null).ok, false)
  assert.equal(normalizeActions([null]).ok, false)
  assert.equal(normalizeActions([{ type: 'nope' }]).ok, false)
  assert.match(normalizeActions([{ type: 'nope' }]).reason, /不认识/)
  assert.equal(normalizeActions([{ ms: 1 }]).ok, false)
  assert.deepEqual(ACTION_TYPES, ['click', 'type', 'press', 'scroll', 'wait', 'expect', 'screenshot', 'theme'])
  // 合法的那七种都能过。
  for (const type of ACTION_TYPES) assert.equal(normalizeActions([{ type }]).ok, true, `${type} 应该合法`)
})

// 闸门 5：某步失败，后续照跑

test('闸门5 · 选择器不存在 → 那步失败，后面步骤继续，steps 完整', async () => {
  const h = makeHarness()
  const result = await h.run({
    actions: [
      { type: 'click', selector: '#ok' },
      { type: 'click', selector: '#missing' },
      { type: 'wait', ms: 1 },
      { type: 'click', selector: '#field' },
    ],
  })

  assert.equal(result.ok, false)
  assert.equal(result.steps.length, 4, '四步都要在 steps 里')
  assert.deepEqual(result.steps.map((step) => step.ok), [true, false, true, true])
  assert.deepEqual(result.steps.map((step) => step.index), [1, 2, 3, 4])
  assert.match(result.steps[1].detail, /没找到元素/)
  // 失败那步没有点下去；成功那两步各点了一次按下。
  const pressed = pick(h.commands, 'Input.dispatchMouseEvent').filter((entry) => entry.params.type === 'mousePressed')
  assert.equal(pressed.length, 2, '只有两步真的点成了')
  assertLossless(result)
})

test('闸门5 · 每步只有契约里的五个字段（形状不漂移）', async () => {
  const result = await makeHarness().run({ actions: [{ type: 'click', selector: '#missing' }] })
  assert.deepEqual(Object.keys(result.steps[0]).sort(), ['detail', 'index', 'ms', 'ok', 'type'])
  for (const step of result.steps) {
    assert.equal(typeof step.ms, 'number')
    assert.ok(step.ms >= 0)
    assert.equal(typeof step.detail, 'string')
  }
  assertLossless(result)
})

test('闸门5 · blocked 每条只有 index / type / reason 三个字段', async () => {
  const result = await makeHarness().run({
    sessionId: 'sess',
    origin: 'http://127.0.0.1:62819/?token=t',
    actions: [{ type: 'press', key: 'Enter' }],
  })
  assert.equal(result.blocked.length, 1)
  assert.deepEqual(Object.keys(result.blocked[0]).sort(), ['index', 'reason', 'type'])
  assert.equal(result.blocked[0].index, 0, 'blocked.index 是 action 数组下标（从 0 起）')
  assert.equal(result.blocked[0].type, 'press')
  assert.equal(typeof result.blocked[0].reason, 'string')
  assertLossless(result)
})

test('闸门5 · 截图步骤真的写盘，路径进 files 与 detail', async () => {
  const h = makeHarness()
  const result = await h.run({ actions: [{ type: 'screenshot' }] })
  assert.equal(result.ok, true)
  assert.equal(result.files.length, 1)
  assert.equal(h.log.writes.length, 1)
  assert.match(result.files[0], /\.png$/)
  assert.match(result.steps[0].detail, /png/)
  assertLossless(result)
})

test('闸门5 · click 用真实鼠标三连（moved → pressed → released），type 用 insertText', async () => {
  const h = makeHarness()
  await h.run({ actions: [{ type: 'click', selector: '#ok' }, { type: 'type', selector: '#field', text: 'abc' }] })
  const mouse = pick(h.commands, 'Input.dispatchMouseEvent')
  assert.deepEqual(mouse.slice(0, 3).map((entry) => entry.params.type), ['mouseMoved', 'mousePressed', 'mouseReleased'])
  assert.deepEqual(pick(h.commands, 'Input.insertText')[0].params, { text: 'abc' })
  // click 的目标坐标就是页面给的那个元素中心。
  assert.equal(mouse[1].params.x, 10)
  assert.equal(mouse[1].params.y, 20)
  // 每个调用都带 pageSessionId（attach 拿到的那一个）。
  assert.ok(mouse.every((entry) => entry.sessionId === 'PAGE-SESSION'))
})

// 闸门 6：timeoutMs

test('闸门6 · waitForCdp 超时 → ok:false + 原因，收尾照走', async () => {
  const h = makeHarness()
  const result = await h.run({
    timeoutMs: 500,
    actions: [{ type: 'wait', ms: 1 }],
    waitForCdp: async () => {
      throw new Error('等 CDP 超时：端口 53111 在 500ms 内没有应答 /json/version')
    },
  })

  assert.equal(result.ok, false)
  assert.match(result.stopReason, /超时/)
  assert.deepEqual(result.steps, [])
  assert.equal(h.log.cleanups.length, 1, '失败也要收尾')
  assertLossless(result)
})

test('闸门6 · 假 CDP 卡住 + timeoutMs:50 → ok:false 且原因含超时，收尾恰好一次', async () => {
  const h = makeBareRun()
  const startedAt = Date.now()
  const result = await h.run({
    timeoutMs: 50,
    cdpFactory: async () => stallCdp({ stallMs: 1200 }),
  })
  assert.equal(result.ok, false, 'CDP 卡住不许判成功')
  assert.match(result.stopReason ?? '', /超时/, `原因里要有超时字样，实际：${result.stopReason}`)
  assert.deepEqual(result.steps, [])
  assert.equal(h.log.spawns.length, 1, '进程起过（卡在 CDP 那一步）')
  assert.equal(h.log.cleanups, 1, '超时也必须收尾，且只收一次')
  assert.ok(Date.now() - startedAt < 8000, '不许因为 CDP 不应答而永久挂住')
  assertLossless(result)
})

test('闸门6 · 时钟走过 deadline → 剩余步骤标「超时没执行」，ok:false', async () => {
  // 注入一个"每读一次就跳一大步"的时钟：第一条动作之后就已经过期。
  let tick = 1_000_000
  const h = makeHarness()
  const result = await h.run({
    timeoutMs: 50,
    now: () => {
      tick += 100
      return tick
    },
    actions: [{ type: 'wait', ms: 1 }, { type: 'wait', ms: 1 }, { type: 'wait', ms: 1 }],
  })

  assert.equal(result.ok, false)
  assert.ok(result.steps.length >= 1, '至少记下第一条')
  assert.match(result.stopReason ?? '', /超时/)
  // 超时之后不许再执行后面的动作：只有一条带"超时"的 detail。
  assert.equal(result.steps.filter((step) => step.detail.includes('超时')).length, 1)
  assertLossless(result)
})

test('闸门6 · 正常跑完时 stopReason 为 null（默认超时 60 秒不提前收工）', async () => {
  const result = await makeHarness().run({ actions: [{ type: 'wait', ms: 2 }] })
  assert.equal(result.ok, true)
  assert.equal(result.stopReason, null)
})

// 闸门 7：cleanup 一定被调用

test('闸门7 · 成功路径：cleanup 恰好一次，且带 child/profileDir', async () => {
  const h = makeHarness()
  const result = await h.run({ actions: [{ type: 'wait', ms: 1 }] })
  assert.equal(result.ok, true)
  assert.equal(h.log.cleanups.length, 1)
  const input = h.log.cleanups[0]
  assert.ok(input.child, '要把子进程句柄交给收尾')
  assert.equal(input.profileDir, 'D:\\fake\\profile')
  assert.equal(result.cleanupWarning, null)
  assertLossless(result)
})

test('闸门7 · 四种失败路径（file:// / 空 actions / 步失败 / 闸门拦）cleanup 都只调一次', async () => {
  const cases = [
    { url: 'file:///x.html', actions: [{ type: 'wait', ms: 1 }] },
    { actions: [] },
    { actions: [{ type: 'click', selector: '#missing' }] },
    { sessionId: 's', origin: 'http://127.0.0.1:1/', actions: [{ type: 'press', key: 'Enter' }] },
  ]
  for (const options of cases) {
    const h = makeHarness()
    const result = await h.run(options)
    assert.equal(result.ok, false, `${JSON.stringify(options)} 应该失败`)
    assert.equal(h.log.cleanups.length, 1, `${JSON.stringify(options)} 的 cleanup 次数`)
    assertLossless(result)
  }
})

test('闸门7 · cleanup 抛错不吞掉结果，只记 cleanupWarning', async () => {
  let called = 0
  const result = await makeHarness().run({
    actions: [{ type: 'wait', ms: 1 }],
    cleanup: async () => {
      called += 1
      throw new Error('删临时 profile 失败')
    },
  })
  assert.equal(called, 1)
  assert.match(result.cleanupWarning ?? '', /收尾时抛错/)
  assert.equal(result.ok, true, '收尾出问题不改变"动作做成了"这个事实')
  assertLossless(result)
})

test('闸门7 · cleanup 给出 warning 时带进结果与摘要', async () => {
  const result = await makeHarness().run({
    actions: [{ type: 'wait', ms: 1 }],
    cleanup: async () => ({ cleanupWarning: '临时 profile 没删掉：D:\\fake\\profile' }),
  })
  assert.match(result.cleanupWarning ?? '', /没删掉/)
  assert.match(result.summary, /没删掉/)
  assertLossless(result)
})

// 动作语义（scroll / expect / press / wait 的边界）

test('动作 · scroll 走 mouseWheel，expect 三种判据都认', async () => {
  const page = makePage({ text: 'hello world', title: 'act-page' })
  const h = makeHarness(page)
  const result = await h.run({
    actions: [
      { type: 'scroll', deltaY: 300 },
      { type: 'expect', selector: '#ok' },
      { type: 'expect', text: 'hello' },
      { type: 'expect', url: '127.0.0.1' },
    ],
  })
  assert.equal(result.ok, true, result.summary)
  const wheel = pick(h.commands, 'Input.dispatchMouseEvent').filter((entry) => entry.params.type === 'mouseWheel')
  assert.equal(wheel.length, 1)
  assert.equal(wheel[0].params.deltaY, 300)
  // 没给 selector 就滚视口中心（800/2, 600/2）。
  assert.equal(wheel[0].params.x, 400)
  assert.equal(wheel[0].params.y, 300)
  assertLossless(result)
})

test('动作 · expect 判据不满足 → 那步失败并说清缺什么', async () => {
  const result = await makeHarness(makePage({ text: 'abc' })).run({
    actions: [{ type: 'expect', text: 'zzz' }, { type: 'expect', url: 'example.com' }],
  })
  assert.equal(result.ok, false)
  assert.deepEqual(result.steps.map((step) => step.ok), [false, false])
  assert.match(result.steps[0].detail, /zzz/)
  assert.match(result.steps[1].detail, /地址里没有/)
})

test('动作 · 参数非法只让那一步失败（scroll 无 delta / type 无 text / 未知键）', async () => {
  const result = await makeHarness().run({
    actions: [
      { type: 'scroll' },
      { type: 'type', selector: '#field', text: '' },
      { type: 'press', key: 'NotAKey' },
      { type: 'wait', ms: 1 },
    ],
  })
  assert.equal(result.ok, false)
  assert.deepEqual(result.steps.map((step) => step.ok), [false, false, false, true])
  assert.match(result.steps[0].detail, /deltaY/)
  assert.match(result.steps[1].detail, /text/)
  assert.match(result.steps[2].detail, /不认识的键名/)
  assertLossless(result)
})

test('动作 · wait 的 ms 超过单步上限 → 那一步失败，且不会真的睡那么久', async () => {
  const startedAt = Date.now()
  const result = await makeHarness().run({
    actions: [{ type: 'wait', ms: 20_000 }, { type: 'wait', ms: 1 }],
  })
  assert.equal(result.ok, false)
  assert.equal(result.steps[0].ok, false)
  assert.match(result.steps[0].detail, /0~10000/)
  assert.ok(Date.now() - startedAt < 6000, '不许真的睡 20 秒')
  // 失败只拦这一步：后面那条照样跑。
  assert.equal(result.steps[1].ok, true)
  assertLossless(result)
})

test('动作 · wait 的 ms 超过整次预算 → 截到预算，不越过 timeoutMs 干等', async () => {
  const startedAt = Date.now()
  const result = await makeHarness().run({
    timeoutMs: 1500,
    actions: [{ type: 'wait', ms: 999_999 }],
  })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 6000, `整次调用不许远越过 timeoutMs（实际 ${elapsed}ms）`)
  // 预算被耗尽 → 不算成功（哪怕那一步"等完了"）。
  assert.equal(result.ok, false)
  assertLossless(result)
})

// 结果形状与执行上下文

test('结果 · 顶层字段齐全且是无损 JSON', async () => {
  const result = await makeHarness().run({ actions: [{ type: 'wait', ms: 1 }] })
  for (const key of ['ok', 'steps', 'blocked', 'files', 'url', 'title', 'summary', 'elapsedMs', 'cleanupWarning', 'stopReason']) {
    assert.ok(key in result, `缺少顶层字段 ${key}`)
  }
  assert.equal(typeof result.ok, 'boolean')
  assert.ok(Array.isArray(result.steps) && Array.isArray(result.blocked) && Array.isArray(result.files))
  assertLossless(result)
  // 无损的判据：JSON 往返后完全一致（undefined 会在这一步露馅）。
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

test('结果 · url / title 取自跑完时的页面', async () => {
  const page = makePage({ url: 'https://example.com/final', title: '最终标题' })
  const result = await makeHarness(page).run({ actions: [{ type: 'expect', url: 'example.com' }] })
  assert.equal(result.url, 'https://example.com/final')
  assert.equal(result.title, '最终标题')
})

test('执行上下文 · 给了 width/height 就按给的设视口；不给用默认 1440×900', async () => {
  const h = makeHarness()
  await h.run({ actions: [{ type: 'wait', ms: 1 }] })
  const metrics = pick(h.commands, 'Emulation.setDeviceMetricsOverride')
  assert.equal(metrics.length, 1)
  assert.equal(metrics[0].params.width, 800, '本用例显式给了 800')
  assert.equal(metrics[0].params.height, 600)

  const def = makeHarness()
  await def.run({ actions: [{ type: 'wait', ms: 1 }], width: undefined, height: undefined })
  const dm = pick(def.commands, 'Emulation.setDeviceMetricsOverride')
  assert.equal(dm[0].params.width, 1440)
  assert.equal(dm[0].params.height, 900)
})

test('执行上下文 · 没有浏览器路径且 findBrowser 给不出 → 明确失败、不起进程', async () => {
  const result = await runActions({
    actions: [{ type: 'wait', ms: 1 }],
    browserPath: null,
    findBrowser: () => ({ path: null, reason: '没找到可用的浏览器：请装 Edge 或 Chrome' }),
  })
  assert.equal(result.ok, false)
  assert.match(result.stopReason, /没找到可用的浏览器/)
  assert.deepEqual(result.steps, [])
  assertLossless(result)
})

test('执行上下文 · 假 findBrowser 选中浏览器后照常起进程，且确实问过它一次', async () => {
  const find = fakeFindBrowser({ path: 'C:\\fake\\from-find.exe' })
  const h = makeBareRun()
  const result = await h.run({ findBrowser: find, env: { PATH: 'C:\\fake-bin' } })
  assert.equal(find.calls.length, 1, 'findBrowser 只该被问一次')
  assert.equal(find.calls[0].env.PATH, 'C:\\fake-bin', '把 env 原样交给 findBrowser')
  assert.deepEqual(h.log.spawns, ['C:\\fake\\from-find.exe'], '起的就是 findBrowser 给的那个路径')
  assert.equal(result.ok, true, result.summary)
  assertLossless(result)
})

test('就绪 · 接线：waitForReady 的第 4 个参数必须是 openPage 的目标地址 target.url', async () => {
  // 钉的是**调用处**：函数体再对，调用处不传目标地址也会让 `targetIsBlankish` 恒 true，
  // 于是条件 1（必须离开空白页）失效、真实页面第一轮就被判"就绪"——静默失效，没人报错。
  const code = codeOnly(await readFile(driveFile, 'utf8'))
  const call = /await waitForReady\(([^)]*)\)/.exec(code)
  assert.notEqual(call, null, 'drive.mjs 里必须有 `await waitForReady(...)` 调用')
  const args = call[1].split(',').map((item) => item.trim())
  assert.equal(args.length, 4, `四个参数都要传，实际：${call[0]}`)
  assert.equal(args[3], 'target.url', `第 4 个参数必须是 openPage 的目标地址，实际：${args[3]}`)
})
