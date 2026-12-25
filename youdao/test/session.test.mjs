/**
 * Browser-session mode + bridge: script generation, injection safety, and the
 * bridge tool contract. The fakes (fake page API / fake bridge / the async body
 * wrapper) live in session-fakes.mjs so both files stay readable.
 *
 * The two invariants worth naming:
 *   1. caller values (content/title/body) never leave their JSON.stringify jail -
 *      proven by pushing text full of quotes, backslashes, `</script>` and emoji
 *      and comparing the form field byte for byte;
 *   2. no cookie value ever appears in a tool/script result, only booleans.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { SESSION_ACTIONS, buildReadyScript, buildSessionScript, clampSessionLimit } from '../src/session.js'
import { TOOL_NAMES } from '../src/tools.js'
import { callTool, fakeCredentials, jsonResponse, makeHarness, makeTempHome } from './helpers.mjs'
import {
  NASTY, PAGE_COOKIE, ROOT_ID, SECRETS, compileScript, fakeBridge, fakePageApi, harnessWith,
  pageWithSamples, runBuilt,
} from './session-fakes.mjs'

// ------------------------------------------------------------------ registered

test('浏览器会话与桥的四个工具都注册了，且都是"只写文本"的轻工具', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome })
  for (const name of ['youdao_session_script', 'youdao_session_ready', 'youdao_bridge_status', 'youdao_bridge_run']) {
    assert.ok(TOOL_NAMES.includes(name), `${name} 要在 TOOL_NAMES 里`)
    assert.ok(harness.tools.has(name), `${name} 要真的注册出来`)
  }
  const scriptTool = harness.tools.get('youdao_session_script')
  const readyTool = harness.tools.get('youdao_session_ready')
  assert.equal(scriptTool.timeoutMs, 5000)
  assert.equal(readyTool.timeoutMs, 5000)
  assert.equal(scriptTool.isConcurrencySafe(), true)
  assert.equal(readyTool.isConcurrencySafe(), true)
  assert.deepEqual([...scriptTool.parameters.properties.action.enum], [...SESSION_ACTIONS])
})

test('每个动作都生成合法 JS，端点与参数名都在（不执行）', () => {
  const args = {
    path: '/工作/周报.md', id: 'FILE-ID-1', folder: '/工作', title: '标题',
    content: '正文', fileId: 'F1', parentId: 'P1', name: 'n.md', body: '# 新正文',
  }
  const expected = {
    status: ['/yws/api/personal/file', 'method=getByPath', 'entire=true', 'keyfrom=web', 'cstk', 'path='],
    list: ['listPageByParentId', 'all=true', 'f=true', 'len=9999', 'sort=1', 'isReverse=false', "FILE_API + '/'"],
    read: ['/yws/api/personal/sync', 'method=download', '_appName=ynote', '_platform=web', 'fileId', 'version', 'convert', 'editorType', 'read:'],
    create: ['method=push', 'req_from', "'create'", 'domain', 'parentId', 'bodyString', 'transactionId', 'rootVersion', 'tags', 'resources'],
    append_read: ['method=download', 'fileId', 'parentId', 'oldBody'],
    append_write: ['method=push', 'req_from', "'save'", 'bodyString', 'transactionId', 'rootVersion'],
  }
  for (const action of SESSION_ACTIONS) {
    const built = buildSessionScript(action, args)
    assert.equal(built.action, action)
    assert.equal(built.url, 'https://note.youdao.com/')
    assert.ok(built.script.startsWith('return await (async () => {'), `${action}: 脚本要是函数体形态`)
    assert.ok(built.script.trimEnd().endsWith('})()'), `${action}: 脚本结尾要是立即执行`)
    assert.doesNotThrow(() => compileScript(built.script), `${action}: 脚本必须是合法 JS`)
    for (const token of expected[action]) {
      assert.ok(built.script.includes(token), `${action}: 脚本里应有 ${token}`)
    }
    assert.equal(typeof built.expect, 'string')
    assert.ok(built.expect.length > 0, `${action}: expect 不能空`)
    assert.ok(built.note.length > 0, `${action}: note 不能空`)
  }
})

test('youdao_session_script：返回值可无损序列化，且只含文本字段', async () => {
  const { harness } = await harnessWith(fakePageApi().fetchImpl)
  const value = await callTool(harness, 'youdao_session_script', { action: 'status' })
  assert.deepEqual(Object.keys(value).sort(), ['action', 'expect', 'note', 'script', 'url'])
  assert.equal(value.action, 'status')
  assert.ok(!JSON.stringify(value).includes('YNOTE_SESS'), '脚本里不许出现会话 cookie 名')
})

test('未知 action → 抛错并列出六个可用动作', async () => {
  const { harness } = await harnessWith(fakePageApi().fetchImpl)
  await assert.rejects(
    () => callTool(harness, 'youdao_session_script', { action: '写点什么' }),
    (error) => {
      assert.match(error.message, /不认识的动作「写点什么」/)
      for (const action of SESSION_ACTIONS) assert.ok(error.message.includes(action), `错误里要列 ${action}`)
      return true
    },
  )
})

// ------------------------------------------------------------ status / cookie

test('status 脚本：只回布尔，cookie 原文绝不出现在返回值里', async () => {
  const page = fakePageApi()
  const result = await runBuilt(buildSessionScript('status'), { page })
  assert.equal(result.ok, true)
  assert.equal(result.rootId, ROOT_ID)
  assert.equal(result.rootName, '根目录')
  assert.equal(result.loggedIn, true)
  assert.equal(result.cstkPresent, true)
  const serialized = JSON.stringify(result)
  for (const secret of SECRETS) assert.ok(!serialized.includes(secret), '返回值里不许有 cookie 值')
  assert.ok(!serialized.includes('YNOTE_CSTK='), '连 cookie 名值对都不许回')
  // cstk 只作为请求的签名参数出现（网页自己也是这么做的）。
  assert.equal(page.calls.length, 1)
  assert.ok(page.calls[0].search.get('cstk') === 'CSTK-TEST-SECRET-9f8e7d')
})

test('status 脚本：没有 YNOTE_CSTK 时 cstkPresent=false，且一个请求都不发', async () => {
  const page = fakePageApi()
  const result = await runBuilt(buildSessionScript('status'), { page, cookie: 'OTHER=1' })
  assert.equal(result.ok, false)
  assert.equal(result.cstkPresent, false)
  assert.equal(result.loggedIn, false)
  assert.match(result.error, /YNOTE_CSTK/)
  assert.equal(page.calls.length, 0)
})

test('status 脚本：HTTP 401 / 登录页 / 网络异常都变成 { ok:false }，不抛出去', async () => {
  const unauthorized = fakePageApi({ failWith: () => jsonResponse(401, { error: 'invalid cstk' }) })
  const limited = await runBuilt(buildSessionScript('status'), { page: unauthorized })
  assert.equal(limited.ok, false)
  assert.match(limited.error, /HTTP 401/)

  const loginPage = fakePageApi({ failWith: () => jsonResponse(200, '<!DOCTYPE html><html><title>login</title></html>') })
  const bounced = await runBuilt(buildSessionScript('status'), { page: loginPage })
  assert.equal(bounced.ok, false)
  assert.match(bounced.error, /过期/)

  const offline = fakePageApi({ failWith: () => { throw new Error('ECONNRESET') } })
  const network = await runBuilt(buildSessionScript('status'), { page: offline })
  assert.equal(network.ok, false)
  assert.match(network.error, /网络请求失败/)
})

test('youdao_session_ready：探测脚本很小、只报布尔，能判断登录与否', async () => {
  const built = buildReadyScript()
  assert.ok(built.script.length < 3000, `探测脚本要小，实际 ${built.script.length}`)
  assert.ok(built.script.includes('YNOTE_CSTK'))
  assert.ok(built.script.includes('getByPath'))
  assert.ok(!built.script.includes('YNOTE_SESS'))

  const page = fakePageApi()
  const loggedIn = await runBuilt(built, { page })
  assert.equal(loggedIn.ok, true)
  assert.equal(loggedIn.loggedIn, true)
  assert.equal(loggedIn.cstkPresent, true)
  assert.equal(loggedIn.rootId, ROOT_ID)
  for (const secret of SECRETS) assert.ok(!JSON.stringify(loggedIn).includes(secret))

  const anonymous = await runBuilt(built, { page: fakePageApi(), cookie: '' })
  assert.equal(anonymous.ok, false)
  assert.equal(anonymous.cstkPresent, false)
  assert.match(anonymous.note, /还没登录/)
})

test('youdao_session_ready 工具：不发网络请求，返回脚本与判据', async () => {
  const page = fakePageApi()
  const { harness } = await harnessWith(page.fetchImpl)
  const value = await callTool(harness, 'youdao_session_ready', {})
  assert.equal(value.action, 'ready')
  assert.ok(value.script.includes('return await (async () => {'))
  assert.equal(page.calls.length, 0, '生成脚本不许发请求')
})

// ------------------------------------------------------------------ list/read

test('list 脚本：解析路径、目录优先排序、path 回显完整路径', async () => {
  const page = pageWithSamples()
  const root = await runBuilt(buildSessionScript('list', { path: '/' }), { page })
  assert.equal(root.ok, true)
  assert.equal(root.dirId, ROOT_ID)
  assert.equal(root.path, '/')
  assert.deepEqual(root.entries.map((entry) => entry.name), ['工作', '随手记.md'], '目录要在前')
  assert.deepEqual(root.entries.map((entry) => entry.path), ['/工作', '/随手记.md'])
  assert.equal(root.entries[0].isDir, true)
  assert.equal(root.entries[0].modifiedAt, '2026-10-01T08:30:00.000Z')

  const work = await runBuilt(buildSessionScript('list', { path: '/工作' }), { page })
  // 名字按 zh-Hans-CN 排序（拼音）：富(fu) 在 周(zhou) 之前。
  assert.deepEqual(work.entries.map((entry) => entry.name), ['富文本.note', '周报.md'])
  assert.equal(work.truncated, false)
  assert.equal(work.scannedDirs, 1)
})

test('list 脚本：recursive 会展开子目录；limit 生效并被截断如实标注', async () => {
  const page = pageWithSamples()
  const recursive = await runBuilt(buildSessionScript('list', { path: '/', recursive: true }), { page })
  assert.equal(recursive.ok, true)
  assert.equal(recursive.recursive, true)
  assert.ok(recursive.entries.some((entry) => entry.path === '/工作/周报.md'))
  assert.equal(recursive.scannedDirs, 2)

  const capped = await runBuilt(buildSessionScript('list', { path: '/', limit: 1 }), { page })
  assert.equal(capped.returned, 1)
  assert.equal(capped.truncated, true)
  assert.equal(clampSessionLimit(0), 100)
})

test('list 脚本：路径写成笔记就拒绝，说明"是笔记不是目录"', async () => {
  const page = pageWithSamples()
  const result = await runBuilt(buildSessionScript('list', { path: '/工作/周报.md' }), { page })
  assert.equal(result.ok, false)
  assert.match(result.error, /是一篇笔记，不是目录/)
})

test('read 脚本：md 原样返回，XML 富文本降级成文字，超长按 maxChars 截断', async () => {
  const page = pageWithSamples()

  const md = await runBuilt(buildSessionScript('read', { path: '/工作/周报.md' }), { page })
  assert.equal(md.ok, true)
  assert.equal(md.format, 'md')
  assert.equal(md.text, '# 周报\n\n本周做了什么。')
  assert.equal(md.truncated, false)
  assert.equal(md.fileId, 'NOTE-WEEK')

  const rich = await runBuilt(buildSessionScript('read', { path: '/工作/富文本.note' }), { page })
  assert.equal(rich.ok, true)
  assert.equal(rich.format, 'xml')
  assert.equal(rich.text, '富文本正文')

  const long = '#'.repeat(50) + 'x'.repeat(400)
  const longPage = pageWithSamples()
  const longNote = longPage.nodes.find((node) => node.id === 'NOTE-WEEK')
  longNote.body = long
  const cut = await runBuilt(buildSessionScript('read', { path: '/工作/周报.md', maxChars: 200 }), { page: longPage })
  assert.equal(cut.chars, 200)
  assert.equal(cut.totalChars, long.length)
  assert.equal(cut.truncated, true)
})

test('read 脚本：接口返回 success=false 时变成可读的 ok:false', async () => {
  const page = pageWithSamples({ pushFailure: '' })
  const missing = await runBuilt(buildSessionScript('read', { id: 'NO-SUCH-ID' }), { page })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /file not found/)
})

// --------------------------------------------------------- write + injection

test('create 脚本：恶意内容原样进 bodyString（引号/反斜杠/</script>/emoji 都不炸）', async () => {
  const page = pageWithSamples()
  const title = `标题"带引号'和script🚀`
  const built = buildSessionScript('create', { folder: '/工作', title, content: NASTY })
  assert.doesNotThrow(() => compileScript(built.script), '注入后脚本必须仍是合法 JS')

  const result = await runBuilt(built, { page })
  assert.equal(result.ok, true)
  assert.match(result.fileId, /^WEB[0-9a-f]{32}$/)
  assert.equal(result.name, `${title}.md`)
  assert.equal(result.path, `/工作/${title}.md`)
  assert.equal(result.chars, NASTY.length)

  assert.equal(page.pushes.length, 1)
  const form = page.pushes[0]
  assert.equal(form.bodyString, NASTY, '正文必须逐字节一致')
  assert.equal(form.name, `${title}.md`)
  assert.equal(form.req_from, 'create')
  assert.equal(form.domain, '1')
  assert.equal(form.rootVersion, '-1')
  assert.equal(form.parentId, 'DIR-WORK')
  assert.ok(form.transactionId.length === 32)
  assert.ok(page.calls.some((call) => call.pathname === '/yws/api/personal/sync' && call.search.get('method') === 'push'))
  assert.ok(page.calls.every((call) => call.search.get('cstk') === 'CSTK-TEST-SECRET-9f8e7d'))
})

test('create 脚本：目录不存在 / 接口拒绝都不写、只报错', async () => {
  const missingFolder = await runBuilt(buildSessionScript('create', { folder: '/没有', title: 'x', content: 'y' }), { page: pageWithSamples() })
  assert.equal(missingFolder.ok, false)
  assert.match(missingFolder.error, /没在「\/没有」找到条目/)

  const rejected = pageWithSamples({ pushFailure: 'quota exceeded' })
  const failed = await runBuilt(buildSessionScript('create', { folder: '/', title: 'x', content: 'y' }), { page: rejected })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /quota exceeded/)
})

test('append_read + append_write：完整正文写回，req_from=save，父目录来自真实解析', async () => {
  const page = pageWithSamples()
  const before = await runBuilt(buildSessionScript('append_read', { path: '/工作/周报.md' }), { page })
  assert.equal(before.ok, true)
  assert.equal(before.fileId, 'NOTE-WEEK')
  assert.equal(before.parentId, 'DIR-WORK')
  assert.equal(before.name, '周报.md')
  assert.equal(before.format, 'md')
  assert.equal(before.oldBody, '# 周报\n\n本周做了什么。')
  assert.equal(before.truncated, false)

  const next = `${before.oldBody}\n\n## 追加\n${NASTY}`
  const written = await runBuilt(buildSessionScript('append_write', {
    fileId: before.fileId, parentId: before.parentId, name: before.name, body: next,
  }), { page })
  assert.equal(written.ok, true)
  assert.equal(written.chars, next.length)
  assert.equal(page.pushes.length, 1)
  assert.equal(page.pushes[0].req_from, 'save')
  assert.equal(page.pushes[0].bodyString, next)
  assert.equal(page.pushes[0].fileId, 'NOTE-WEEK')
  assert.equal(page.nodes.find((node) => node.id === 'NOTE-WEEK').body, next)
})

test('append_read：只给 id 时有界查找父目录；找不到就明确要求改传 path', async () => {
  const page = pageWithSamples()
  const byId = await runBuilt(buildSessionScript('append_read', { id: 'NOTE-TOP' }), { page })
  assert.equal(byId.ok, true)
  assert.equal(byId.parentId, ROOT_ID)
  assert.equal(byId.path, '/随手记.md')
  assert.equal(byId.name, '随手记.md')

  const orphan = await runBuilt(buildSessionScript('append_read', { id: 'NOT-IN-TREE' }), { page })
  assert.equal(orphan.ok, false)
  assert.match(orphan.error, /请改传 path/)
})

test('append_read：maxChars 截断如实标注（截断时不能写回）', async () => {
  const page = pageWithSamples()
  const note = page.nodes.find((node) => node.id === 'NOTE-WEEK')
  note.body = 'x'.repeat(600)
  const cut = await runBuilt(buildSessionScript('append_read', { path: '/工作/周报.md', maxChars: 200 }), { page })
  assert.equal(cut.truncated, true)
  assert.equal(cut.oldBody.length, 200)
  assert.equal(cut.totalChars, 600)
})

test('参数缺失时在 Node 侧就拒绝（不发脚本、更不发请求）', () => {
  assert.throws(() => buildSessionScript('read', {}), /需要给 path 或 id/)
  assert.throws(() => buildSessionScript('append_read', {}), /需要给 path 或 id/)
  assert.throws(() => buildSessionScript('create', { title: '', content: 'x' }), /title/)
  assert.throws(() => buildSessionScript('create', { title: 'a/b', content: 'x' }), /不能有 \/ 或 \\/)
  assert.throws(() => buildSessionScript('append_write', { fileId: 'F' }), /fileId \/ parentId \/ name/)
  assert.throws(
    () => buildSessionScript('append_write', { fileId: 'F', parentId: 'P', name: 'n', body: '' }),
    /不能为空/,
  )
})

// ------------------------------------------------------------------ the bridge

test('youdao_bridge_status：桥在线时报告扩展与协议状态', async () => {
  const bridge = fakeBridge()
  const { harness } = await harnessWith(bridge.fetchImpl)
  const value = await callTool(harness, 'youdao_bridge_status', {})
  assert.equal(value.ok, true)
  assert.equal(value.reachable, true)
  assert.equal(value.port, 9777)
  assert.equal(value.extensionConnected, true)
  assert.equal(value.protocolCompatible, true)
  assert.equal(value.bridgeEnabled, true)
  assert.equal(bridge.calls[0].url, 'http://127.0.0.1:9777/api/status')
})

test('youdao_bridge_status：桥没起来如实返回 reachable=false，不抛错', async () => {
  const fetchImpl = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9777') }
  const { harness } = await harnessWith(fetchImpl)
  const value = await callTool(harness, 'youdao_bridge_status', {})
  assert.equal(value.reachable, false)
  assert.equal(value.ok, false)
  assert.match(value.error, /浏览器控制桥/)
})

test('youdao_bridge_run：扩展没连上时只问了 /api/status，绝不发 eval', async () => {
  const bridge = fakeBridge({
    statusBody: { ok: true, listening: true, port: 9777, extensionConnected: false, protocolCompatible: true },
  })
  const { harness } = await harnessWith(bridge.fetchImpl)
  await assert.rejects(
    () => callTool(harness, 'youdao_bridge_run', { action: 'status' }),
    (error) => {
      assert.match(error.message, /浏览器扩展没连上/)
      return true
    },
  )
  assert.equal(bridge.calls.length, 1, '只该有 /api/status 这一次调用')
  assert.equal(bridge.calls[0].pathname, '/api/status')
  assert.equal(bridge.commands().length, 0, '不许发 eval')
})

test('youdao_bridge_run：桥执行成功时，工具返回值就是脚本的 value', async () => {
  const bridge = fakeBridge()
  const { harness } = await harnessWith(bridge.fetchImpl)
  const value = await callTool(harness, 'youdao_bridge_run', { action: 'status' })
  assert.equal(value.ok, true)
  assert.equal(value.rootId, ROOT_ID)
  assert.equal(value.loggedIn, true)
  // status 不需要导航：只有一次命令。
  assert.equal(bridge.commands().length, 1)
})

test('youdao_bridge_run：非 status 动作先 nav 再 eval，顺序正确', async () => {
  const bridge = fakeBridge()
  const { harness } = await harnessWith(bridge.fetchImpl)
  const value = await callTool(harness, 'youdao_bridge_run', { action: 'list', path: '/工作' })
  assert.equal(value.ok, true)
  // 名字按 zh-Hans-CN 排序（拼音）：富(fu) 在 周(zhou) 之前。
  assert.deepEqual(value.entries.map((entry) => entry.name), ['富文本.note', '周报.md'])

  const commands = bridge.commands().map((call) => JSON.parse(call.body))
  assert.equal(commands.length, 2)
  assert.equal(commands[0].command, 'nav')
  assert.equal(commands[0].params.url, 'https://note.youdao.com/')
  assert.equal(commands[1].command, 'eval')
  assert.ok(commands[1].params.expression.startsWith('(async () => {'))
  assert.ok(commands[1].params.expression.includes('return await (async () => {'))
  assert.equal(bridge.calls[0].pathname, '/api/status')
  assert.equal(bridge.calls[1].headers.Authorization, 'Bearer dsh-local')
})

test('youdao_bridge_run：skipNav:true 时不发 nav', async () => {
  const bridge = fakeBridge()
  const { harness } = await harnessWith(bridge.fetchImpl)
  const value = await callTool(harness, 'youdao_bridge_run', { action: 'list', path: '/', skipNav: true })
  assert.equal(value.ok, true)
  const commands = bridge.commands().map((call) => JSON.parse(call.body))
  assert.equal(commands.length, 1)
  assert.equal(commands[0].command, 'eval')
})

test('youdao_bridge_run：走桥的写操作同样先过两道门，过了才真的落到 bodyString', async () => {
  const bridge = fakeBridge()
  const { harness } = await harnessWith(bridge.fetchImpl)
  const writeArgs = {
    action: 'create', folder: '/工作', title: '桥上新笔记', content: NASTY, skipNav: true,
  }

  // 默认只读：连桥都不该碰（门在生成脚本与发命令之前）。
  await assert.rejects(() => callTool(harness, 'youdao_bridge_run', writeArgs), /只读模式/)
  assert.equal(bridge.calls.length, 0, '被拒的写不许联系桥')

  await callTool(harness, 'youdao_configure', { readOnly: false, confirm: true })
  await assert.rejects(() => callTool(harness, 'youdao_bridge_run', writeArgs), /confirm/)
  assert.equal(bridge.calls.length, 0, '缺 confirm 也不许联系桥')

  const value = await callTool(harness, 'youdao_bridge_run', { ...writeArgs, confirm: true })
  assert.equal(value.ok, true)
  assert.equal(bridge.page.pushes.length, 1)
  assert.equal(bridge.page.pushes[0].bodyString, NASTY, '注入后正文必须逐字节一致')
  assert.equal(bridge.page.pushes[0].req_from, 'create')
})

test('youdao_bridge_run：401 / 503 / 504 各自给出可操作的错误', async () => {
  const cases = [
    { status: 401, body: { ok: false, error: 'bad token', code: 'unauthorized' }, expect: /令牌不对/ },
    { status: 503, body: { ok: false, error: 'extension offline', code: 'extension_offline' }, expect: /扩展没连上/ },
    { status: 504, body: { ok: false, error: 'timeout', code: 'timeout' }, expect: /超时/ },
  ]
  for (const item of cases) {
    const bridge = fakeBridge({
      onCommand: async (entry) => {
        if (JSON.parse(entry.body).command === 'eval') return jsonResponse(item.status, item.body)
        return null
      },
    })
    const { harness } = await harnessWith(bridge.fetchImpl)
    await assert.rejects(
      () => callTool(harness, 'youdao_bridge_run', { action: 'read', path: '/工作/周报.md', skipNav: true }),
      item.expect,
    )
  }
})

test('youdao_bridge_run：桥根本连不上时错误里点名浏览器控制插件', async () => {
  const fetchImpl = async () => { throw new Error('fetch failed') }
  const { harness } = await harnessWith(fetchImpl)
  await assert.rejects(
    () => callTool(harness, 'youdao_bridge_run', { action: 'status' }),
    (error) => {
      assert.match(error.message, /浏览器控制桥/)
      assert.match(error.message, /浏览器控制插件/)
      return true
    },
  )
})

test('youdao_bridge_run：bridgeEnabled=false 时直接拒绝；端口与令牌取自设置', async () => {
  const bridge = fakeBridge()
  const { harness } = await harnessWith(bridge.fetchImpl)
  const configured = await callTool(harness, 'youdao_configure', { bridgePort: 9999, bridgeToken: 'my-token' })
  assert.equal(configured.bridgePort, 9999)
  assert.equal(configured.bridgeToken, 'my-token')

  await callTool(harness, 'youdao_bridge_run', { action: 'status' })
  assert.ok(bridge.calls.every((call) => call.url.startsWith('http://127.0.0.1:9999/')))
  assert.equal(bridge.commands()[0].headers.Authorization, 'Bearer my-token')

  await callTool(harness, 'youdao_configure', { bridgeEnabled: false })
  await assert.rejects(
    () => callTool(harness, 'youdao_bridge_run', { action: 'status' }),
    /已关闭/,
  )
  // 但"查状态"仍然照常工作：它只是报告开关是关的。
  const reported = await callTool(harness, 'youdao_bridge_status', {})
  assert.equal(reported.bridgeEnabled, false)
})

test('桥的 evals 结果没有 undefined：value 缺失时回一个可读的 ok:false', async () => {
  const bridge = fakeBridge({
    onCommand: async (entry) => {
      const payload = JSON.parse(entry.body)
      if (payload.command === 'eval') return jsonResponse(200, { ok: true, result: { tabId: 7 } })
      return null
    },
  })
  const { harness } = await harnessWith(bridge.fetchImpl)
  const value = await callTool(harness, 'youdao_bridge_run', { action: 'status' })
  assert.equal(value.ok, false)
  assert.equal(value.value, null)
  assert.match(value.error, /没有返回 value/)
})

test('脚本不接受 cookie 以外的秘密：工具入参里没有 cookie 字段', async () => {
  const dshHome = await makeTempHome()
  const harness = makeHarness({ dshHome, fetchImpl: fakePageApi().fetchImpl })
  for (const name of ['youdao_session_script', 'youdao_bridge_run']) {
    const properties = Object.keys(harness.tools.get(name).parameters.properties)
    assert.ok(!properties.some((key) => /cookie|cstk/i.test(key)), `${name} 不该收 cookie 参数`)
  }
  assert.equal(fakeCredentials().records.size, 0)
})
