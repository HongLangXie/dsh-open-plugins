/**
 * shot 的纯函数测试：参数归一、默认值、路径、摘要、无损 JSON。
 *
 * 这些函数**不碰宿主、不碰文件系统、不起进程**——它们就是 index.js 里"最容易悄悄写错"
 * 的那一层：theme 映射、数字边界、DSH_HOME 推导、摘要措辞。引擎与宿主的编排在
 * `tools.test.mjs` 里测。
 */
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_HEIGHT,
  DEFAULT_WAIT_MS,
  DEFAULT_WIDTH,
  booleanArg,
  countRounds,
  describeShots,
  dshHomeOf,
  initiatorSessionId,
  lossless,
  normalizeFailure,
  normalizeShot,
  normalizeTheme,
  numberArg,
  resolveGui,
  resolveOutDir,
  shotPrefix,
  shotScheme,
  stringArg,
  themeToSchemes,
} from '../lib/args.js'

// ---------------------------------------------------------------------------
// theme
// ---------------------------------------------------------------------------

test('themeToSchemes：both = 日夜各一，顺序固定（先日间后夜间）', () => {
  assert.deepEqual(themeToSchemes('both'), ['light', 'dark'])
  assert.deepEqual(themeToSchemes('light'), ['light'])
  assert.deepEqual(themeToSchemes('dark'), ['dark'])
})

test('themeToSchemes：不认识的值按 both 兜底，且返回的是新数组（改了不污染常量）', () => {
  const first = themeToSchemes('sepia')
  assert.deepEqual(first, ['light', 'dark'])
  first.push('x')
  assert.deepEqual(themeToSchemes('sepia'), ['light', 'dark'])
})

test('normalizeTheme：三个合法值原样返回，其余走 fallback', () => {
  assert.equal(normalizeTheme('both'), 'both')
  assert.equal(normalizeTheme('dark'), 'dark')
  assert.equal(normalizeTheme('light'), 'light')
  assert.equal(normalizeTheme(undefined), 'both')
  assert.equal(normalizeTheme('DARK'), 'both', '大小写不猜')
  assert.equal(normalizeTheme(undefined, 'dark'), 'dark')
  assert.equal(normalizeTheme('sepia', 'dark'), 'dark')
})

// ---------------------------------------------------------------------------
// 数字/布尔/字符串参数
// ---------------------------------------------------------------------------

test('numberArg：没给就用默认值（默认值与工具说明里的数字必须一致）', () => {
  assert.equal(numberArg(undefined, DEFAULT_WIDTH, { name: 'width', min: 200, max: 5120 }), 1440)
  assert.equal(DEFAULT_WIDTH, 1440)
  assert.equal(DEFAULT_HEIGHT, 1000)
  assert.equal(DEFAULT_WAIT_MS, 20000)
})

test('numberArg：取整、接受数字字符串，且边界是闭区间', () => {
  assert.equal(numberArg(800.6, 1440, { name: 'width', min: 200, max: 5120 }), 801)
  assert.equal(numberArg('900', 1440, { name: 'width', min: 200, max: 5120 }), 900)
  assert.equal(numberArg(200, 1440, { name: 'width', min: 200, max: 5120 }), 200)
  assert.equal(numberArg(5120, 1440, { name: 'width', min: 200, max: 5120 }), 5120)
})

test('numberArg：越界与非数字都抛中文错，并点名参数与收到的值', () => {
  assert.throws(() => numberArg(10, 1440, { name: 'width', min: 200, max: 5120 }), /width 要在 200~5120 之间，收到的是 10/)
  assert.throws(() => numberArg(6000, 1440, { name: 'width', min: 200, max: 5120 }), /width 要在/)
  assert.throws(() => numberArg('abc', 1440, { name: 'waitMs', min: 500, max: 180000 }), /waitMs 要是数字/)
  assert.throws(() => numberArg(Number.NaN, 1440, { name: 'height', min: 200, max: 5120 }), /height 要是数字/)
})

test('booleanArg：只认 true/false 与它们的字符串形态，其余回落默认值', () => {
  assert.equal(booleanArg(true, false), true)
  assert.equal(booleanArg(false, true), false)
  assert.equal(booleanArg('true', false), true)
  assert.equal(booleanArg('false', true), false)
  assert.equal(booleanArg(undefined, false), false)
  assert.equal(booleanArg('yes', false), false, '不猜真值语义')
  assert.equal(booleanArg(1, false), false)
})

test('stringArg：trim、空串当没给、超长截断', () => {
  assert.equal(stringArg('  abc  '), 'abc')
  assert.equal(stringArg('   '), null)
  assert.equal(stringArg(''), null)
  assert.equal(stringArg(undefined), null)
  assert.equal(stringArg(123), null, '非字符串不当字符串用')
  assert.equal(stringArg('abcdef', { max: 3 }), 'abc')
})

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

test('dshHomeOf：优先 DSH_HOME，缺了/空串就按 DSH 默认位置推', () => {
  assert.equal(dshHomeOf({ DSH_HOME: 'D:\\dsh-home' }), 'D:\\dsh-home')
  assert.equal(dshHomeOf({ DSH_HOME: '   ' }), path.join(os.homedir(), '.dsh'))
  assert.equal(dshHomeOf({}), path.join(os.homedir(), '.dsh'))
  assert.equal(dshHomeOf(undefined), path.join(os.homedir(), '.dsh'), 'env 整个没有也不能抛')
})

test('resolveOutDir：显式目录优先，否则 <DSH_HOME>/shots/<会话 id>', () => {
  assert.equal(resolveOutDir('D:\\pics', { DSH_HOME: 'D:\\h' }, 'sess-1'), 'D:\\pics')
  assert.equal(resolveOutDir(undefined, { DSH_HOME: 'D:\\h' }, 'sess-1'), path.join('D:\\h', 'shots', 'sess-1'))
  assert.equal(resolveOutDir(undefined, { DSH_HOME: 'D:\\h' }), path.join('D:\\h', 'shots'), '没有会话 id 时退回平铺')
  assert.equal(resolveOutDir('  ', { DSH_HOME: 'D:\\h' }, 'sess-1'), path.join('D:\\h', 'shots', 'sess-1'), '空白当没给')
})

test('shotPrefix：会话 id 里的路径分隔符与怪字符会被剔掉，空 id 落到 shot', () => {
  assert.equal(shotPrefix('sess-abc_123'), 'shot-sess-abc_123')
  assert.equal(shotPrefix('../../etc/passwd'), 'shot-etcpasswd')
  assert.equal(shotPrefix('a'.repeat(40)), `shot-${'a'.repeat(16)}`)
  assert.equal(shotPrefix(''), 'shot')
  assert.equal(shotPrefix(undefined), 'shot')
  assert.doesNotMatch(shotPrefix('C:\\x\\y'), /[\\/]/)
})

// ---------------------------------------------------------------------------
// 引擎结果归一
// ---------------------------------------------------------------------------

test('countRounds：认得几种常见字段形状，读不到就是 null（不编数字）', () => {
  assert.equal(countRounds({ rounds: 3 }), 3)
  assert.equal(countRounds({ turns: 2 }), 2)
  assert.equal(countRounds({ roundCount: 5 }), 5)
  assert.equal(countRounds({ turnCount: 0 }), 0)
  assert.equal(countRounds({ messages: [{}, {}] }), 2)
  assert.equal(countRounds({ items: [] }), 0)
  assert.equal(countRounds({ messageTotal: 7 }), 7)
  assert.equal(countRounds({ rounds: '3' }), null, '字符串不猜')
  assert.equal(countRounds({ rounds: -1 }), null)
  assert.equal(countRounds({ rounds: Number.NaN }), null)
  assert.equal(countRounds({}), null)
  assert.equal(countRounds(null), null)
  assert.equal(countRounds('x'), null)
})

test('normalizeShot：字段固定，缺失一律 null、ready 只认严格 true', () => {
  assert.deepEqual(
    normalizeShot(
      { scheme: 'dark', file: 'D:\\a.png', bytes: 10.6, width: 1440, height: 1000, ready: true, elapsedMs: 12.4, state: { rounds: 1 }, reason: '  ' },
      { index: 0, schemes: ['dark'] },
    ),
    {
      scheme: 'dark',
      file: 'D:\\a.png',
      bytes: 11,
      width: 1440,
      height: 1000,
      ready: true,
      elapsedMs: 12,
      rounds: 1,
      state: { rounds: 1 },
      reason: null,
    },
  )
  const missing = normalizeShot(undefined)
  assert.equal(missing.scheme, null)
  assert.equal(missing.file, null)
  assert.equal(missing.ready, false)
  assert.equal(missing.rounds, null)
  assert.equal(missing.state, null)
  assert.equal(missing.reason, null)
  assert.deepEqual(
    Object.keys(missing).sort(),
    ['bytes', 'elapsedMs', 'file', 'height', 'ready', 'reason', 'rounds', 'scheme', 'state', 'width'],
  )
})

test('normalizeShot：没等到就绪时把引擎的 reason 留下来（不算失败，但要说）', () => {
  const shot = normalizeShot({ file: 'D:\\a.png', ready: false, reason: '会话仍在生成' })
  assert.equal(shot.ready, false)
  assert.equal(shot.reason, '会话仍在生成')
})

test('shotScheme：引擎结果不带 scheme 时，从文件名推；推不出按请求顺序回落', () => {
  assert.equal(shotScheme({ scheme: 'dark' }, 0, ['light', 'dark']), 'dark', '有就直接用')
  assert.equal(shotScheme({ file: 'D:\\shots\\shot-sess-abc-light-2026-11-25T04-00-00-000Z.png' }, 1, ['dark']), 'light')
  assert.equal(shotScheme({ file: 'D:\\shots\\shot-x-dark-2026.png' }, 0, []), 'dark')
  assert.equal(shotScheme({ file: 'D:\\shots\\shot-x-DARK.png' }, 0, []), 'dark', '大小写不敏感')
  assert.equal(shotScheme({ file: 'D:\\shots\\whatever.png' }, 1, ['light', 'dark']), 'dark', '按请求顺序回落')
  assert.equal(shotScheme({ file: 'D:\\shots\\whatever.png' }, 5, ['light']), null, '给不出就是 null，不瞎猜')
  assert.equal(shotScheme(undefined, 0, ['light', 'dark']), 'light')
  assert.equal(shotScheme({ scheme: '   ' }, 0, []), null)
})

test('normalizeFailure：错误文本永远是字符串，空的有兜底话术', () => {
  assert.deepEqual(normalizeFailure({ scheme: 'dark', error: ' 超时 ' }), { scheme: 'dark', error: '超时' })
  assert.equal(normalizeFailure({ error: '' }).error, '引擎没有给出原因')
  assert.equal(normalizeFailure({}).scheme, null)
  assert.equal(normalizeFailure({ error: new Error('炸了') }).error, 'Error: 炸了')
})

// ---------------------------------------------------------------------------
// 摘要
// ---------------------------------------------------------------------------

test('describeShots：成功时的措辞包含张数、路径、某一种主题、轮数、用时', () => {
  const summary = describeShots({
    theme: 'both',
    shots: [
      { scheme: 'light', file: 'D:\\shots\\a.png', rounds: 2 },
      { scheme: 'dark', file: 'D:\\shots\\b.png', rounds: 4 },
    ],
    failures: [],
    elapsedMs: 3400,
  })
  assert.match(summary, /拍好 2 张：D:\\shots\\a\.png、D:\\shots\\b\.png/)
  assert.match(summary, /日夜各一/)
  assert.match(summary, /含 4 轮对话/, '两张轮数不一致时报大的那个')
  assert.match(summary, /用时 3\.4 秒/)
})

test('describeShots：一张都没拍成时不假装成功', () => {
  const summary = describeShots({ theme: 'dark', shots: [], failures: [], elapsedMs: 500 })
  assert.match(summary, /一张都没拍成/)
  assert.match(summary, /夜间/)
  assert.match(summary, /用时 0\.5 秒/)
})

test('describeShots：部分失败逐张点名说原因', () => {
  const summary = describeShots({
    theme: 'both',
    shots: [{ scheme: 'light', file: 'D:\\shots\\a.png', rounds: null }],
    failures: [{ scheme: 'dark', error: '等不到 data-theme' }, { scheme: null, error: '未知' }],
    elapsedMs: 9000,
  })
  assert.match(summary, /拍好 1 张/)
  assert.match(summary, /失败 2 张：dark（等不到 data-theme）；未知方案（未知）/)
  assert.doesNotMatch(summary, /轮对话/)
})

test('describeShots：引擎没给文件路径时也只说"没给路径"，不掉一个 undefined', () => {
  const summary = describeShots({ theme: 'light', shots: [{ scheme: 'light', file: null, rounds: null }], failures: [], elapsedMs: 1000 })
  assert.match(summary, /没给路径/)
  assert.doesNotMatch(summary, /undefined/)
})

// ---------------------------------------------------------------------------
// resolveGui / initiatorSessionId
// ---------------------------------------------------------------------------

test('resolveGui：拿得到时返回 base 与带令牌的 origin', () => {
  const ctx = {
    get: (key) => ({
      webServer: { getOrigin: () => 'http://127.0.0.1:62819/' },
      connection: { authenticatedUrl: (base) => `${base}?token=abc` },
    })[key],
  }
  const gui = resolveGui(ctx)
  assert.deepEqual(gui, { ok: true, base: 'http://127.0.0.1:62819/', origin: 'http://127.0.0.1:62819/?token=abc', reason: null })
})

test('resolveGui：每种缺失都有各自的原因（不许用一句话盖掉）', () => {
  const cases = [
    [{}, /connection/],
    [{ connection: {} }, /authenticatedUrl/],
    [{ connection: { authenticatedUrl: (b) => b } }, /webServer/],
    [{ connection: { authenticatedUrl: (b) => b }, webServer: {} }, /getOrigin/],
    [{ connection: { authenticatedUrl: (b) => b }, webServer: { getOrigin: () => '  ' } }, /没有返回地址/],
    [{ connection: { authenticatedUrl: () => null }, webServer: { getOrigin: () => 'http://x' } }, /没有返回地址/],
  ]
  for (const [services, pattern] of cases) {
    const gui = resolveGui({ get: (key) => services[key] })
    assert.equal(gui.ok, false)
    assert.equal(gui.origin, null)
    assert.equal(gui.base, null)
    assert.match(gui.reason, pattern)
  }
})

test('resolveGui：服务 getter 抛错 / getOrigin 抛错都被包成原因，不冒泡', () => {
  const throwingGet = resolveGui({ get: () => { throw new Error('released') } })
  assert.equal(throwingGet.ok, false)
  assert.match(throwingGet.reason, /released/)

  const throwingOrigin = resolveGui({
    get: (key) => ({
      webServer: { getOrigin: () => { throw new Error('not listening') } },
      connection: { authenticatedUrl: (b) => b },
    })[key],
  })
  assert.equal(throwingOrigin.ok, false)
  assert.match(throwingOrigin.reason, /not listening/)

  const throwingAuth = resolveGui({
    get: (key) => ({
      webServer: { getOrigin: () => 'http://x' },
      connection: { authenticatedUrl: () => { throw new Error('no peer') } },
    })[key],
  })
  assert.equal(throwingAuth.ok, false)
  assert.match(throwingAuth.reason, /no peer/)
})

test('resolveGui：新宿主没有 authenticatedUrl 时，用 webserver/entry-url 事件拿带令牌地址', () => {
  const webServer = { getOrigin: () => 'http://127.0.0.1:62819/' }
  const ctx = {
    get: (key) => ({ webServer, connection: {} })[key],
    emit: (subject, event, base, entries) => {
      assert.equal(subject, webServer)
      assert.equal(event, 'webserver/entry-url')
      assert.equal(base, 'http://127.0.0.1:62819/')
      entries.push({ label: 'dsh web', url: `${base}?token=abc`, open: true })
    },
  }
  const gui = resolveGui(ctx)
  assert.deepEqual(gui, { ok: true, base: 'http://127.0.0.1:62819/', origin: 'http://127.0.0.1:62819/?token=abc', reason: null })
})

test('resolveGui：新宿主事件没有给出带令牌入口时，失败原因点名 authenticatedUrl 与 webserver/entry-url', () => {
  const ctx = {
    get: (key) => ({ webServer: { getOrigin: () => 'http://x' }, connection: {} })[key],
    emit: () => {},
  }
  const gui = resolveGui(ctx)
  assert.equal(gui.ok, false)
  assert.equal(gui.origin, null)
  assert.match(gui.reason, /authenticatedUrl/)
  assert.match(gui.reason, /webserver\/entry-url/)
})

test('resolveGui：新宿主事件里只认 open 或 label=dsh web 的入口，不误拿别的 URL', () => {
  const ctx = {
    get: (key) => ({ webServer: { getOrigin: () => 'http://x' }, connection: {} })[key],
    emit: (subject, event, base, entries) => {
      entries.push({ label: 'other', url: 'http://x/other' })
      entries.push({ label: 'dsh web', url: 'http://x/?token=ok', open: false })
    },
  }
  const gui = resolveGui(ctx)
  assert.equal(gui.ok, true)
  assert.equal(gui.origin, 'http://x/?token=ok')
})

test('resolveGui：ctx 连 get 都没有时也不抛', () => {
  const gui = resolveGui({})
  assert.equal(gui.ok, false)
  assert.match(gui.reason, /connection/)
})

test('initiatorSessionId：拿得到返回 id，拿不到/抛错一律 null', () => {
  assert.equal(initiatorSessionId({ get: () => ({ currentInitiator: () => ({ id: 'sess-1' }) }) }), 'sess-1')
  assert.equal(initiatorSessionId({ get: () => ({ currentInitiator: () => ({ id: '  ' }) }) }), null)
  assert.equal(initiatorSessionId({ get: () => ({ currentInitiator: () => undefined }) }), null)
  assert.equal(initiatorSessionId({ get: () => ({}) }), null)
  assert.equal(initiatorSessionId({ get: () => { throw new Error('boom') } }), null)
  assert.equal(initiatorSessionId({ get: () => ({ currentInitiator: () => { throw new Error('boom') } }) }), null)
  assert.equal(initiatorSessionId(undefined), null)
})

// ---------------------------------------------------------------------------
// 无损 JSON
// ---------------------------------------------------------------------------

test('lossless：undefined/NaN/Infinity/函数/符号全部换成可用值', () => {
  const out = lossless({
    a: undefined,
    b: Number.NaN,
    c: Number.POSITIVE_INFINITY,
    d: () => 1,
    e: Symbol('x'),
    f: [undefined, 1, Number.NaN],
    g: { h: undefined },
  })
  assert.deepEqual(out, { a: null, b: null, c: null, d: null, e: null, f: [null, 1, null], g: { h: null } })
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out)
})

test('lossless：循环引用与 Date / BigInt 都能过 JSON 边界', () => {
  const cyclic = { name: 'x' }
  cyclic.self = cyclic
  const out = lossless({ cyclic, when: new Date('2026-11-25T00:00:00Z'), big: 10n })
  assert.equal(out.cyclic.name, 'x')
  assert.equal(out.cyclic.self, null, '循环那一层丢掉，不让整次调用炸掉')
  assert.equal(out.when, '2026-11-25T00:00:00.000Z')
  assert.equal(out.big, '10')
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out)
})

test('lossless：非法 Date 变 null；标量与顶层 null 都安全', () => {
  assert.equal(lossless(new Date('nope')), null, '非法 Date 的 getTime() 是 NaN，露出 NaN 会变成有损 JSON')
  assert.equal(lossless({ when: new Date('nope') }).when, null)
  assert.equal(lossless(null), null)
  assert.equal(lossless(undefined), null)
  assert.equal(lossless(0), 0)
  assert.equal(lossless(false), false)
  assert.equal(lossless(''), '')
})
