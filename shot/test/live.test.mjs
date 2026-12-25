/**
 * `src/live.mjs` 的离线测试：**不连真宿主、不起浏览器、不出网**。
 *
 * 三个注入点全是假件：`cdpFactory(wsUrl)`（假 CDP，记录每条命令与每段 evaluate）、
 * `getJson(url)`（假调试口：`/json/version`、`/json/list`）、`fs`（假文件系统，只记录）。
 * 钉的是真机很难造出来的路径：端口文件缺失/非法、端口拒连、同端口混着 `type:webview`
 * 的网站页签、会话对不上、主题要不要动、动完还原没还原、还在生成时的中间态。
 *
 * 真机那一侧（真的连上 DSH 自己的渲染器、0.3–0.8 秒那个量级）**未实测**，见 README 第六节。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  APP_URL_PREFIX,
  LIVE_THEMES,
  captureLive,
  describeLive,
  livePrefix,
  normalizeLiveTheme,
  pickDshTarget,
  schemeOfTheme,
} from '../src/live.mjs'
import {
  DARK,
  LIGHT,
  assertLossless,
  fakePage,
  harness,
  themeEvaluations,
} from './helpers-live.mjs'

// ---------------------------------------------------------------------------
// ① 调试口三种失败，各自说清原因与下一步
// ---------------------------------------------------------------------------

test('① 端口文件不存在：ok:false、点名"没有端口文件"、下一步是 带调试口重启', async () => {
  const error = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })
  const h = harness({ readError: error })

  const result = await h.running
  const summary = describeLive(result)

  assert.equal(result.ok, false)
  assert.match(result.summaryFacts.portProblem, /没有端口文件/)
  assert.match(result.summaryFacts.nextStep, /--remote-debugging-port/)
  assert.match(summary, /没有端口文件/)
  assert.match(summary, /--remote-debugging-port/, '摘要必须给出下一步，不能只说失败')
  assert.equal(result.summaryFacts.port, null)
  assert.deepEqual(result.shots, [])
  assert.deepEqual(result.failures, [], '还没到拍图那一步，不该有"哪张失败"')
  assert.equal(h.http.calls.length, 0, '没有端口就不该去访问调试口')
  assert.equal(h.cdps.length, 0, '没有端口就不该连 CDP')
})

test('① 端口文件内容不是端口：报原文片段，并仍然给出 带调试口重启', async () => {
  const h = harness({ portFile: '  这不是端口\n' })

  const result = await h.running

  assert.equal(result.ok, false)
  assert.match(result.summaryFacts.portProblem, /端口文件内容不是端口/)
  assert.match(result.summaryFacts.nextStep, /--remote-debugging-port/)
  assert.equal(result.summaryFacts.port, null)
  assert.equal(h.cdps.length, 0)
})

test('① 端口文件带 BOM（PowerShell 写出来的）也要认得，不误判成"内容非法"', async () => {
  const h = harness({ portFile: '\uFEFF53050\r\n' })

  const result = await h.running

  assert.equal(result.ok, true, 'BOM + CRLF 是常见写法，必须当合法端口读，不能要求人手工改文件')
  assert.equal(result.summaryFacts.port, 53050)
  assert.ok(h.http.calls[0].includes(':53050/'), '验活要打到读出来的那个端口')
})

test('① 端口连不上：ok:false、说清是"连不上"而不是"文件不对"，且点名 带调试口重启', async () => {
  const { captureLive: capture } = await import('../src/live.mjs')
  const pageFake = fakePage({})
  const result = await capture({
    dshHome: 'D:\\fake-dsh-home',
    fs: { readFile: async () => '53050', mkdir: async () => {}, writeFile: async () => {} },
    getJson: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:53050')
    },
    cdpFactory: async () => pageFake.cdp,
  })

  assert.equal(result.ok, false)
  assert.equal(result.summaryFacts.port, 53050, '端口是读出来的那个，不是猜的')
  assert.match(result.summaryFacts.portProblem, /连不上/)
  assert.match(result.summaryFacts.portProblem, /ECONNREFUSED/)
  assert.match(result.summaryFacts.nextStep, /--remote-debugging-port/)
  assert.equal(result.summaryFacts.browser, null, '连不上就拿不到 Browser 版本，不许编')
  assert.equal(pageFake.commands.length, 0, '连不上就不该发出任何 CDP 命令')
})

// ---------------------------------------------------------------------------
// ② 同一个调试口下的 target：只认 type=page 且 dsh-app://
// ---------------------------------------------------------------------------

test('② /json/list 里混着 type:webview 与 type:page 时，只连 dsh-app:// 那一个', async () => {
  const oa = {
    id: 'WEBVIEW-OA',
    type: 'webview',
    url: 'https://oa.example.com/#/main',
    webSocketDebuggerUrl: 'ws://127.0.0.1:53050/devtools/page/WEBVIEW-OA',
  }
  const other = {
    id: 'PAGE-DEVTOOLS',
    type: 'page',
    url: 'devtools://devtools/bundled/inspector.html',
    webSocketDebuggerUrl: 'ws://127.0.0.1:53050/devtools/page/PAGE-DEVTOOLS',
  }
  const app = {
    id: 'PAGE-DSH',
    type: 'page',
    url: `${APP_URL_PREFIX}app/`,
    webSocketDebuggerUrl: 'ws://127.0.0.1:53050/devtools/page/PAGE-DSH',
  }
  const h = harness({ list: [oa, other, app] })

  const result = await h.running
  const facts = result.summaryFacts

  assert.equal(result.ok, true)
  assert.deepEqual(h.cdps, ['ws://127.0.0.1:53050/devtools/page/PAGE-DSH'], '只许连 DSH 自己的页面')
  assert.equal(facts.targetUrl, `${APP_URL_PREFIX}app/`)
  assert.equal(facts.targetId, 'PAGE-DSH')
  assert.equal(facts.appTargets, 1)
  assert.equal(facts.skippedTargets, 2, '排除了几个要说出来')
  assert.equal(facts.browser, 'Electron/44.7.0')
})

test('② 只有 type:webview（网站页签）时一张都不拍，并列出见过哪些 page target', async () => {
  const h = harness({
    list: [
      { id: 'W1', type: 'webview', url: 'https://oa.example.com/', webSocketDebuggerUrl: 'ws://x/1' },
      { id: 'P1', type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://x/2' },
    ],
  })

  const result = await h.running

  assert.equal(result.ok, false)
  assert.match(result.summaryFacts.reason, /没有 DSH 自己的页面/)
  assert.match(result.summaryFacts.reason, /about:blank/, '要列出见过的 page target，方便判断是不是启动参数不对')
  assert.equal(result.summaryFacts.skippedTargets, 2)
  assert.equal(h.cdps.length, 0, '挑不到就不许连')
  assert.deepEqual(result.shots, [])
})

test('② pickDshTarget 的判据就是这两条（type=page + dsh-app://）', () => {
  const app = { type: 'page', url: `${APP_URL_PREFIX}app/`, webSocketDebuggerUrl: 'ws://ok' }
  const picked = pickDshTarget([
    { type: 'webview', url: 'https://a.example.com/', webSocketDebuggerUrl: 'ws://no' },
    { type: 'page', url: 'https://a.example.com/', webSocketDebuggerUrl: 'ws://no2' },
    app,
  ])
  assert.equal(picked.target, app)
  assert.equal(picked.appCount, 1)
  assert.equal(picked.skipped, 2)
  assert.equal(picked.reason, null)

  const missingUrl = pickDshTarget([{ type: 'page', url: `${APP_URL_PREFIX}app/` }])
  assert.equal(missingUrl.target, null, '没有 webSocketDebuggerUrl 就是连不上，不能返回半个 target')
  assert.match(missingUrl.reason, /webSocketDebuggerUrl/)

  assert.equal(pickDshTarget(undefined).target, null, '拿不到列表时要返回原因，不能抛')
})

// ---------------------------------------------------------------------------
// ③ / ④ 会话核对：对不上就失败，不给就拍当前显示的
// ---------------------------------------------------------------------------

test('③ 传的 sessionId 与当前显示的不一致：ok:false、摘要含「当前显示的是 X，不是 Y」、一张都不拍', async () => {
  const h = harness({ page: { session: 'session-A' }, options: { sessionId: 'session-B' } })

  const result = await h.running
  const summary = describeLive(result)

  assert.equal(result.ok, false)
  assert.match(result.summaryFacts.reason, /当前显示的是 session-A，不是 session-B/)
  assert.match(summary, /当前显示的是 session-A，不是 session-B/, '摘要里必须点名两个会话')
  assert.match(summary, /shot_session/, '要给出替代方案：拍别的会话用 shot_session')
  assert.equal(result.summaryFacts.displayedSessionId, 'session-A')
  assert.deepEqual(result.shots, [])
  assert.equal(h.writes.length, 0, '会话对不上就不许落盘')
  assert.equal(h.pageFake.commands.filter((call) => call.method === 'Page.captureScreenshot').length, 0)
})

test('③ 会话对不上时只做"读状态"这一件事：不导航、不切会话、不改 localStorage', async () => {
  const h = harness({ page: { session: 'session-A' }, options: { sessionId: 'session-B' } })

  await h.running

  const methods = h.pageFake.commands.map((call) => call.method)
  assert.deepEqual(methods, ['Page.enable', 'Runtime.enable', 'Runtime.evaluate'], '零干扰的实质就是"只读一次状态"')
  assert.equal(h.pageFake.evaluations.length, 1)
  assert.doesNotMatch(h.pageFake.evaluations[0], /localStorage/, '不许靠改 localStorage 选会话')
  assert.equal(h.pageFake.cdp.closed, true, '拍不成也要断开这条 WebSocket（不留常驻）')
})

test('④ 不传 sessionId：用页面上当前显示的那个，并写进图与摘要', async () => {
  const h = harness({ page: { session: 'session-A' }, options: { theme: 'current' } })

  const result = await h.running
  const summary = describeLive(result)

  assert.equal(result.ok, true)
  assert.equal(result.summaryFacts.sessionId, 'session-A')
  assert.equal(result.summaryFacts.displayedSessionId, 'session-A')
  assert.equal(result.shots.length, 1)
  assert.equal(result.shots[0].sessionId, 'session-A')
  assert.match(summary, /会话 session-A/)
  assert.match(summary, /active/, '阶段要写出来（active 才算正文已在）')
})

test('④ 页面上一个会话 id 都读不到：图照拍，但摘要如实说"没能核对是哪个会话"', async () => {
  const h = harness({ page: { session: '' } })

  const result = await h.running

  assert.equal(result.ok, true, '读不到会话 id 不是"拍不到图"')
  assert.equal(result.summaryFacts.sessionUnknown, true)
  assert.match(describeLive(result), /没能核对是哪个会话/)
})

// ---------------------------------------------------------------------------
// ⑤ theme:current —— 一次主题脚本都不执行
// ---------------------------------------------------------------------------

test('⑤ theme:current：不执行任何改主题的脚本，界面一个字节都不动', async () => {
  const h = harness({ page: { session: 'session-A', theme: LIGHT }, options: { theme: 'current' } })

  const result = await h.running

  assert.equal(result.ok, true)
  assert.equal(result.summaryFacts.theme, 'current')
  assert.equal(result.summaryFacts.themeChanged, false)
  assert.equal(result.summaryFacts.themeRestored, null, '没切过就不该有"还原"这回事')
  assert.deepEqual(themeEvaluations(h.pageFake.evaluations), [], '一次主题脚本都不许发（改主题的那两种都不许）')
  // 读状态本身会 **读** `body[data-ds-dark-theme]`（那是判"现在是哪档"），这是合法的只读；
  // 不许出现的是**写**：`toggleAttribute` / `setAttribute` / 还原快照。
  for (const expression of h.pageFake.evaluations) {
    assert.doesNotMatch(expression, /toggleAttribute\('data-ds-dark-theme'/, 'current 不许切主题')
    assert.doesNotMatch(expression, /setAttribute\('data-ds-dark-theme'/, 'current 不许写主题属性')
    assert.doesNotMatch(expression, /const want =/, 'current 没有还原对象，不许发还原脚本')
  }
  assert.deepEqual(h.pageFake.state.theme, LIGHT, '页面主题必须原样')
  assert.equal(result.shots[0].themeChanged, false)
  assert.equal(result.shots[0].scheme, 'light', '当前就是日间，图名与摘要要说日间')
  assert.match(describeLive(result), /日间（当前主题）/)
})

test('⑤ theme:current 时连"还原"脚本都不该出现（没有还原对象）', async () => {
  const h = harness({ page: { session: 'session-A', theme: DARK }, options: { theme: 'current' } })

  const result = await h.running

  assert.equal(h.pageFake.evaluations.filter((expression) => expression.includes('const want =')).length, 0)
  assert.equal(result.summaryFacts.themeRestored, null)
  assert.equal(result.shots[0].scheme, 'dark')
  assert.doesNotMatch(describeLive(result), /切换过主题/, '没切过就不许在摘要里说切过')
})

// ---------------------------------------------------------------------------
// ⑥ theme:both —— 切两次、拍两张、拍完还原成原样
// ---------------------------------------------------------------------------

test('⑥ theme:both：先拍当前那一档（不切）、再切另一种、最后还原 —— 总共只切 1 次、还原 1 次', async () => {
  const h = harness({ page: { session: 'session-A', theme: DARK }, options: { theme: 'both' } })

  const result = await h.running
  const facts = result.summaryFacts
  const summary = describeLive(result)
  const themeScripts = themeEvaluations(h.pageFake.evaluations)
  const restores = themeScripts.filter((expression) => expression.includes('const want ='))
  const switches = themeScripts.filter((expression) => expression.includes("toggleAttribute('data-ds-dark-theme'"))

  assert.equal(result.ok, true)
  // ① 第一张 = 当前主题，且**这张之前没切过**
  assert.deepEqual(result.shots.map((shot) => shot.scheme), ['dark', 'light'], '当前主题优先：先夜间（当前）再日间')
  assert.equal(result.shots[0].themeChanged, false, '第一张就是当前主题，不该为它切主题')
  // ② 主题脚本总共 2 次（切一次 + 还原一次），不是 4 次
  assert.equal(switches.length, 1, '只切一次（切到另一种主题）')
  assert.equal(restores.length, 1, '只还原一次')
  assert.equal(themeScripts.length, 2, '切 + 还原 = 2 次，不许来回多切')
  // ③ 第二张才切过主题
  assert.equal(result.shots[1].themeChanged, true, '第二张是切过主题拍的，必须如实标')
  // ④ 还原到拍之前的样子，并复核过
  assert.equal(themeScripts.at(-1), restores[0], '最后一段"改主题"的脚本必须是还原')
  assert.deepEqual(h.pageFake.state.theme, DARK, '拍完必须回到拍之前的主题（本次原样是 dark）')
  assert.equal(facts.themeChanged, true)
  assert.equal(facts.themeRestored, true)
  assert.equal(facts.restoreError, null)
  assert.equal(facts.themeSwitches, 1)
  assert.deepEqual(facts.themePath, ['light'], '切过哪一档要报出来')
  assert.deepEqual(facts.themeBefore, DARK)
  assert.deepEqual(facts.themeAfter, DARK)
  assert.match(summary, /切换过 1 次主题/)
  assert.match(summary, /已还原为夜间/)
})

test('⑥ 默认 theme 就是 both（日夜各一张）：不传 theme 也要拍两张', async () => {
  const h = harness({ page: { session: 'session-A', theme: LIGHT } })

  const result = await h.running

  assert.equal(result.summaryFacts.theme, 'both', '默认必须是 both：日夜都拍，别漏掉另一档的白底白字')
  assert.equal(result.shots.length, 2)
  assert.deepEqual(result.shots.map((shot) => shot.scheme), ['light', 'dark'])
  assert.equal(result.shots[0].themeChanged, false, '第一张是当前主题，不切')
  assert.deepEqual(h.pageFake.state.theme, LIGHT, '拍完还原成日间')
})

test('⑥ 拍照时会话还在生成：摘要原文说「图里是中间态」，不冒充稳定画面', async () => {
  const h = harness({ page: { session: 'session-A', theme: LIGHT, generating: true }, options: { theme: 'current' } })

  const result = await h.running

  assert.equal(result.ok, true, '图还是拍到了（中间态不是"拍不到"）')
  assert.equal(result.summaryFacts.generating, true)
  assert.ok(describeLive(result).includes('拍的时候会话仍在生成，图里是中间态'), '措辞按约定原文钉住')
})

test('⑥ 还原失败必须说出来（不许把"界面还停在切换后"藏起来）', async () => {
  const pageFake = fakePage({ session: 'session-A', theme: LIGHT })
  // 让还原脚本返回 false：认得出是 restore，但装作页面拒绝执行
  const failing = {
    closed: false,
    async send(method, params = {}) {
      const expression = String(params?.expression ?? '')
      if (method === 'Runtime.evaluate' && expression.includes('const want =')) {
        pageFake.evaluations.push(expression)
        return { result: { value: false } }
      }
      return pageFake.cdp.send(method, params)
    },
    close() {
      pageFake.cdp.close()
    },
  }
  const result = await captureLive({
    dshHome: 'D:\\fake-dsh-home',
    theme: 'dark',
    fs: { readFile: async () => '53050', mkdir: async () => {}, writeFile: async () => {} },
    getJson: async (url) => (url.endsWith('/json/version')
      ? { Browser: 'Electron/44.7.0' }
      : [{ type: 'page', url: `${APP_URL_PREFIX}app/`, id: 'P', webSocketDebuggerUrl: 'ws://p' }]),
    cdpFactory: async () => failing,
  })

  assert.equal(result.ok, true, '图拍成了，这一条不算失败')
  assert.equal(result.summaryFacts.themeChanged, true)
  assert.notEqual(result.summaryFacts.themeRestored, true)
  assert.match(result.summaryFacts.restoreError, /还原主题的脚本返回 false/)
  const summary = describeLive(result)
  assert.match(summary, /还原没成功/)
  assert.match(summary, /请看一眼/, '要明确让人去看一眼界面')
})

test('⑥ 还原脚本返回 true 但回读不到页面：themeRestored=null，摘要说"没能回读确认"', async () => {
  const pageFake = fakePage({ session: 'session-A', theme: LIGHT })
  let reads = 0
  const flaky = {
    closed: false,
    async send(method, params = {}) {
      const expression = String(params?.expression ?? '')
      const isRead = method === 'Runtime.evaluate'
        && !expression.includes('const want =')
        && !expression.includes("toggleAttribute('data-ds-dark-theme'")
        && !expression.includes('data-running="true"')
      if (isRead) {
        reads += 1
        // 第一次是拍之前的核对；第二次是还原后的回读 —— 这里让它读不到。
        if (reads > 1) return { result: { value: '' } }
      }
      return pageFake.cdp.send(method, params)
    },
    close() {
      pageFake.cdp.close()
    },
  }
  const result = await captureLive({
    dshHome: 'D:\\fake-dsh-home',
    theme: 'dark',
    fs: { readFile: async () => '53050', mkdir: async () => {}, writeFile: async () => {} },
    getJson: async (url) => (url.endsWith('/json/version')
      ? { Browser: 'Electron/44.7.0' }
      : [{ type: 'page', url: `${APP_URL_PREFIX}app/`, id: 'P', webSocketDebuggerUrl: 'ws://p' }]),
    cdpFactory: async () => flaky,
  })

  assert.equal(result.ok, true, '图拍成了，回读不到不算拍图失败')
  assert.equal(result.summaryFacts.themeChanged, true)
  assert.equal(result.summaryFacts.themeRestored, null, '回读不到 = 没确认，绝不能报 true')
  assert.equal(result.summaryFacts.themeAfter, null)
  const summary = describeLive(result)
  assert.match(summary, /还原后没能回读确认（页面没响应），请看一眼界面主题/)
  assert.doesNotMatch(summary, /已还原/, '没确认就不许说"已还原"')
})

test('⑥ 还原脚本返回 true 但回读与拍之前不一致：themeRestored=false 并给出前后读数', async () => {
  const pageFake = fakePage({ session: 'session-A', theme: LIGHT })
  const lying = {
    closed: false,
    async send(method, params = {}) {
      const expression = String(params?.expression ?? '')
      // 还原脚本装作成功，但**不改页面状态**：回读就会与拍之前不一致。
      if (method === 'Runtime.evaluate' && expression.includes('const want =')) {
        pageFake.evaluations.push(expression)
        return { result: { value: true } }
      }
      return pageFake.cdp.send(method, params)
    },
    close() {
      pageFake.cdp.close()
    },
  }
  const result = await captureLive({
    dshHome: 'D:\\fake-dsh-home',
    theme: 'dark',
    fs: { readFile: async () => '53050', mkdir: async () => {}, writeFile: async () => {} },
    getJson: async (url) => (url.endsWith('/json/version')
      ? { Browser: 'Electron/44.7.0' }
      : [{ type: 'page', url: `${APP_URL_PREFIX}app/`, id: 'P', webSocketDebuggerUrl: 'ws://p' }]),
    cdpFactory: async () => lying,
  })

  assert.equal(result.ok, true)
  assert.equal(result.summaryFacts.themeRestored, false, '回读不一致必须报 false')
  assert.match(result.summaryFacts.restoreError, /还原后是/)
  assert.match(result.summaryFacts.restoreError, /原样是/)
  const summary = describeLive(result)
  assert.match(summary, /还原没成功/)
  assert.match(summary, /请看一眼/)
})

// ---------------------------------------------------------------------------
// ⑦ 返回值无损 JSON + 其它契约细节
// ---------------------------------------------------------------------------

test('⑦ 返回值是无损 JSON：没有 undefined、能 JSON 往返，字段都在', async () => {
  const h = harness({ page: { session: 'session-A', theme: DARK }, options: { theme: 'both' } })

  const result = await h.running

  assertLossless(result)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result, '往返必须等价（有 undefined 的键会在这里消失）')
  assert.deepEqual(Object.keys(result).sort(), ['failures', 'ok', 'shots', 'summaryFacts'])
  const shot = result.shots[0]
  assert.deepEqual(
    Object.keys(shot).sort(),
    ['bytes', 'file', 'height', 'scheme', 'sessionId', 'themeChanged', 'width'],
    '每张图的形状固定，别多一个可能为 undefined 的字段',
  )
  assert.equal(shot.width, 1920, '宽高从 PNG 的 IHDR 读，不编')
  assert.equal(shot.height, 1233)
  assert.equal(shot.bytes, 2048)
  for (const key of ['port', 'portProblem', 'themeRestored', 'themeBefore', 'themeAfter', 'restoreError', 'reason']) {
    assert.equal(key in result.summaryFacts, true, `summaryFacts 缺 ${key}（排障要靠它）`)
  }
  assert.equal(typeof describeLive(result), 'string')
})

test('⑦ 落盘用注入的 fs：文件名是 live-<会话>-<方案>-<时间戳>.png，拍完断开 CDP', async () => {
  const h = harness({ page: { session: 'session-A' }, options: { fullPage: true, theme: 'current' } })

  const result = await h.running

  assert.equal(h.writes.length, 1)
  assert.match(h.writes[0].file, /live-session-A-light-.*\.png$/, '前缀来自会话，方案来自当前主题')
  assert.equal(result.shots[0].file, h.writes[0].file)
  assert.equal(h.writes[0].bytes, 2048)
  assert.equal(h.dirs.length, 1, '写之前要建目录')
  assert.equal(h.pageFake.cdp.closed, true, '只断这条连接：不起进程、不留常驻')

  const screenshot = h.pageFake.commands.find((call) => call.method === 'Page.captureScreenshot')
  assert.equal(screenshot.params.format, 'png')
  assert.equal(screenshot.params.captureBeyondViewport, true, 'fullPage 要传下去')
  assert.equal(screenshot.params.fromSurface, true)
})

test('⑦ 空图（captureScreenshot 没给 data）算这张失败，不拿 0 字节冒充成功', async () => {
  const pageFake = fakePage({ session: 'session-A' })
  const empty = {
    closed: false,
    async send(method, params = {}) {
      if (method === 'Page.captureScreenshot') return { data: '' }
      return pageFake.cdp.send(method, params)
    },
    close() {
      pageFake.cdp.close()
    },
  }
  const result = await captureLive({
    dshHome: 'D:\\fake-dsh-home',
    theme: 'current',
    fs: { readFile: async () => '53050', mkdir: async () => {}, writeFile: async () => { throw new Error('不该写盘') } },
    getJson: async (url) => (url.endsWith('/json/version')
      ? { Browser: 'Electron/44.7.0' }
      : [{ type: 'page', url: `${APP_URL_PREFIX}app/`, id: 'P', webSocketDebuggerUrl: 'ws://p' }]),
    cdpFactory: async () => empty,
  })

  assert.equal(result.ok, false)
  assert.equal(result.shots.length, 0)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].error, /空图/)
  assert.match(describeLive(result), /失败 1 张/)
})

// ---------------------------------------------------------------------------
// 纯函数（单测直接钉，不需要任何假件）
// ---------------------------------------------------------------------------

test('theme / 前缀 / 主题读数这几个纯函数的行为', () => {
  assert.deepEqual([...LIVE_THEMES], ['current', 'dark', 'light', 'both'])
  assert.equal(normalizeLiveTheme(undefined), 'both', '默认是 both：日夜都拍，别漏掉另一档的白底白字')
  assert.equal(normalizeLiveTheme('打错了'), 'both', '不认得的值回落到默认的 both（不是偷偷猜成 current）')
  assert.equal(normalizeLiveTheme('current'), 'current', '只有显式要 current 才完全不碰界面')
  assert.equal(normalizeLiveTheme('dark'), 'dark')

  assert.equal(livePrefix('session-109b8d08-35bc'), 'live-session-109b8d08')
  assert.equal(livePrefix(''), 'live')
  assert.equal(livePrefix(null), 'live')
  assert.equal(livePrefix('a/b\\c'), 'live-abc', '路径分隔符必须剔掉，否则文件名会跑到别的目录')
  assert.ok(!livePrefix('x'.repeat(64)).includes('/'), '长 id 也要安全')

  assert.equal(schemeOfTheme({ dark: true }), 'dark')
  assert.equal(schemeOfTheme(LIGHT), 'light')
  assert.equal(schemeOfTheme({ colorScheme: 'dark' }), 'dark')
  assert.equal(schemeOfTheme({}), null, '读不出来就是 null，不猜')
  assert.equal(schemeOfTheme(null), null)
})
