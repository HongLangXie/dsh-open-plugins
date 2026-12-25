/**
 * `report()` 的"客户端刚挂上"分支（真测试）。
 *
 * 由来（真机 bug）：宿主只在 `apply` 时推那一次 `library`；客户端那次没领到
 * （晚于首次 poll 才挂上、或壳重建过）时，抽屉就永远显示「还没有站点（宿主未提供）」、
 * 样式表也永远不在页面上。修法是认客户端那条既有的 boot 报告
 * （`{ id:'boot-…', value:{ stage:'client-mounted', … } }`）：收到就**再推一次** library。
 *
 * 三条要断言的行为：
 *   - boot 报告 → 入队 **1 条** `library`（多推或少推都是错）；
 *   - 普通命令结果报告 → 不推；
 *   - intent 报告 → 不推（意图有自己的回音路径，别再塞一份列表）。
 *
 * 全部对着**临时 DSH_HOME** 跑：不碰真实 `~/.dsh`，也不起**任何**网络 / 定时器。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createPanelService } from '../src/panel.js'
import { createProbeHub } from '../src/probe.js'

/** 一个只说人话的假 ctx：没有凭据服务（这不影响 library 那三份数据）。 */
function fakeCtx() {
  const warnings = []
  return {
    warnings,
    get() { return undefined },
    logger: { info() {}, warn(message) { warnings.push(String(message)) }, error() {} },
  }
}

/** 在临时 DSH_HOME 里跑一段：结束后恢复环境变量并删目录。 */
async function withTempHome(run) {
  const home = await mkdtemp(path.join(tmpdir(), 'webview-panel-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
}

/** 排队中的命令名（不领走，只观察）。 */
function queuedCommands(hub) {
  return hub.snapshot().pendingCommands.map((entry) => entry.cmd)
}

/**
 * 等一个异步副作用落地：`pushLibraryQuietly` 是**不 await** 的（客户端 report 只等 5 秒，
 * 而推列表要读两个文件），所以这里轮询"队列里有没有"，有上限、不空转。
 */
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}

test('客户端 boot 报告（stage=client-mounted）会重推 1 条 library', async () => {
  await withTempHome(async () => {
    const hub = createProbeHub()
    const service = createPanelService({ hub, ctx: fakeCtx() })

    const outcome = await service.report({
      id: 'boot-1732100000000',
      ok: true,
      error: null,
      value: {
        stage: 'client-mounted',
        carrier: 'desktop',
        carrierNote: 'dsh-app://app 主框架，dshDesktop.browser 可用',
        hasWebviewTag: true,
        userAgent: 'Mozilla/5.0 (test)',
        tab: '网站',
      },
    })
    // 报告本身仍然要记账（这条不是错误，也不是意图）
    assert.equal(outcome.recorded, false, '没有等待中的命令时 recorded 应为 false，但报告必须被 hub 记账')
    assert.equal(hub.snapshot().client.reports, 1, 'boot 报告必须走 hub.report 记账')

    const pushed = await waitFor(() => queuedCommands(hub).includes('library'))
    assert.equal(pushed, true, 'boot 报告之后必须入队一条 library（否则抽屉永远是"还没有站点"、样式表也不在页面上）')
    assert.equal(queuedCommands(hub).filter((cmd) => cmd === 'library').length, 1, '只许推 1 条 library，不许重复入队')

    // 推的内容必须是那三份数据 + 外壳 CSS（与 page_library 同一份 libraryData）
    const command = await hub.pollWait(50)
    assert.ok(command !== null, '入队的 library 必须能被客户端领走')
    assert.equal(command.cmd, 'library')
    for (const key of ['sites', 'favorites', 'history']) {
      assert.ok(Array.isArray(command.args[key]), `library 的 args.${key} 必须是数组`)
    }
    assert.equal(typeof command.args.css, 'string')
    assert.ok(command.args.css.length > 0, 'library 必须带上外壳 CSS（客户端据此写 #dsh-webview-style）')
    assert.ok(command.args.css.includes('#dsh-wv-keep'), '带上的是真样式（含保活层规则），不是空串')
  })
})

test('普通命令结果报告不入队 library', async () => {
  await withTempHome(async () => {
    const hub = createProbeHub()
    const service = createPanelService({ hub, ctx: fakeCtx() })

    const outcome = await service.report({
      id: 'cmd-abc123',
      ok: true,
      value: { ok: true, sites: 1 },
      error: null,
    })
    assert.equal(outcome.recorded, false)
    assert.equal(hub.snapshot().client.reports, 1, '普通报告必须被记账')

    // 给它足够长的窗口去"万一推了"：没有任何断言依赖时序运气
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.deepEqual(queuedCommands(hub), [], '普通命令结果报告不许触发 library 重推')
  })
})

test('intent 报告不入队 library（意图走自己的回音路径）', async () => {
  await withTempHome(async () => {
    const hub = createProbeHub()
    const ctx = fakeCtx()
    const service = createPanelService({ hub, ctx })

    // 认不出的意图：宿主会推一条 notice 回话，但**不**该顺手推一份列表
    const outcome = await service.report({
      id: 'intent-1732100000001',
      ok: true,
      error: null,
      value: { intent: { cmd: 'noSuchIntent', args: {} } },
    })
    assert.equal(outcome.recorded, true, '意图也要回一句 recorded（客户端只等这 5 秒）')
    assert.equal(outcome.accepted, false)
    assert.equal(outcome.intent, 'nosuchintent', '意图名统一小写（客户端发什么就认什么，不猜）')

    assert.deepEqual(queuedCommands(hub), ['notice'], '意图路径只许推 notice，不许混进 library')
    assert.equal(hub.snapshot().client.reports, 0, '意图不进 hub.report 记账（它不是命令结果）')
  })
})
