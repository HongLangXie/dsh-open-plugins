/**
 * slug.js / token.js / settings.js 的测试。
 *
 * 这三个模块都**不需要 DSH 宿主**就能测：token.js 用一个假 ctx 顶替 credentials 服务，
 * settings.js 跑在临时沙箱目录上。这样在真机验收之前就能把逻辑钉死。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { isSegment, repoId, slugify } from '../src/slug.js'
import { CREDENTIAL_SCOPE, clearToken, credentialKeyOf, describeToken, readToken, writeToken } from '../src/token.js'
import { clampIntervalMinutes, checkConfigured, mergeConfig, normalizeSettings, pluginDir, readSettings, settingsFile, workTreeDir, writeSettings } from '../src/settings.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-settings-'))

/** 假 credentials 服务：只实现我们用到的四个方法，记录调用便于断言。 */
function fakeCredentials(initial = {}) {
  const records = new Map(Object.entries(initial))
  return {
    calls: [],
    async readRecord(key) {
      this.calls.push(['readRecord', key])
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      this.calls.push(['modifyRecord', key])
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) {
      this.calls.push(['deleteRecord', key])
      records.delete(key)
    },
    async describeRecord(key) {
      this.calls.push(['describeRecord', key])
      const record = records.get(key)
      return { configured: record !== undefined, kind: record?.kind, writable: true }
    },
    _records: records,
  }
}

/**
 * 模拟 **cordis 的 inject 规则**：访问一个没有声明的服务会**抛错**，
 * 而不是返回 undefined。这正是真机上一个 bug 的成因——`ctx?.credentials` 在真宿主上抛
 * `cannot get property "credentials" without inject`，而**普通对象当假 ctx 永远测不出来**
 * （普通对象不执行 inject 规则）。所以这里造一个"会抛错"的 ctx。
 *
 * 可用的服务通过 `ctx.get(键)` 取回（cordis 里"可选服务"的唯一正规探测方式）。
 */
function cordisLikeCtx(services = {}) {
  const allowed = new Set(['get', 'tools', 'logger', 'inject', 'on', 'effect', 'reflect', 'typert'])
  const target = { get: (key) => services[key] }
  return new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'symbol') return Reflect.get(object, prop, receiver)
      if (prop === 'get') return object.get
      if (!allowed.has(prop)) throw new Error(`cannot get property "${String(prop)}" without inject`)
      return Reflect.get(object, prop, receiver)
    },
  })
}

test('slugify：压成合法段，怪输入也能兜住', () => {
  // 数字开头要补前缀，否则不满足 ^[a-z]
  assert.equal(slugify('123-abc'), 'r-123-abc')
  // 连字符折叠、首尾清理
  assert.equal(slugify('--a///b--'), 'a-b')
  // 空输入不返回空串
  assert.equal(slugify(''), 'unknown')
  assert.equal(slugify('///'), 'unknown')
  assert.equal(slugify('x'.repeat(300)).length, 48)
  // 所有产出都必须是合法段
  for (const raw of ['https://a.b/c.git', '中文仓库', 'A B C', '', '...', 'x'.repeat(300)]) {
    const slug = slugify(raw)
    assert.ok(isSegment(slug), `不是合法段: ${raw} → ${slug}`)
  }
})

test('repoId：可读的头 + 短哈希尾，且同组织下的长仓库名不会撞', () => {
  const id = repoId('https://gitee.com/example-owner/dsh-backup.git')
  // 有信息量的 owner/repo 必须在里面（不是被 https-gitee-com- 挤掉）
  assert.match(id, /^example-owner-dsh-backup-[0-9a-f]{6}$/)
  // scp 风格也要认得出 owner/repo
  assert.match(repoId('git@github.com:Plocr/dsh-commandcode-goat.git'), /^plocr-dsh-commandcode-goat-[0-9a-f]{6}$/)

  // 关键：同一组织下两个"前 36 字符相同"的仓库名必须得到不同的 id
  const longA = `https://gitee.com/example/${'deep-seek-harness-'.repeat(3)}alpha.git`
  const longB = `https://gitee.com/example/${'deep-seek-harness-'.repeat(3)}beta.git`
  assert.notEqual(repoId(longA), repoId(longB), '截断后撞车了——哈希没起作用')

  // 稳定性：同一地址永远同一段
  assert.equal(repoId(longA), repoId(longA))
  // 长度可控
  assert.ok(repoId(longA).length <= 43)
  for (const raw of [longA, longB, '', '///', '中文']) {
    assert.ok(isSegment(repoId(raw)), `不是合法段: ${raw} → ${repoId(raw)}`)
  }
})

test('credentialKeyOf：scope/id 两段都合法', () => {
  const key = credentialKeyOf('https://gitee.com/example-owner/dsh-backup.git')
  const [scope, id] = key.split('/')
  assert.equal(scope, CREDENTIAL_SCOPE)
  assert.ok(isSegment(scope))
  assert.ok(isSegment(id))
})

test('令牌读写：写进去读得出，且不落盘到设置文件里', async () => {
  const service = fakeCredentials()
  const ctx = cordisLikeCtx({ credentials: service })
  const url = 'https://gitee.com/example/x.git'
  assert.equal(await readToken(ctx, url), undefined)
  await writeToken(ctx, url, 'tok-123')
  assert.equal(await readToken(ctx, url), 'tok-123')
  assert.equal((await describeToken(ctx, url)).configured, true)
  // 写入用的是 modifyRecord（服务规定这是唯一写路径）
  assert.ok(service.calls.some(([name]) => name === 'modifyRecord'))
  await clearToken(ctx, url)
  assert.equal(await readToken(ctx, url), undefined)
  assert.equal((await describeToken(ctx, url)).configured, false)
})

test('令牌：空串被拒绝；不是我们写的记录当成没有', async () => {
  const ctx = cordisLikeCtx({ credentials: fakeCredentials() })
  const url = 'https://gitee.com/a/b.git'
  await assert.rejects(() => writeToken(ctx, url, '   '), /令牌不能为空/)
  // grant 记录（别人写的）
  const key = credentialKeyOf(url)
  const other = cordisLikeCtx({ credentials: fakeCredentials({ [key]: { kind: 'grant', payload: {} } }) })
  assert.equal(await readToken(other, url), undefined)
})

test('令牌：宿主没有 credentials 服务时，读返回 undefined（匿名路径）而不是崩', async () => {
  const url = 'https://gitee.com/a/b.git'
  const ctx = cordisLikeCtx({})
  const described = await describeToken(ctx, url)
  assert.equal(described.configured, false)
  assert.equal(described.unavailable, true)
  // 读：软依赖——没有服务就当没有令牌，备份照走
  assert.equal(await readToken(ctx, url), undefined)
  // 写/清除：必须报错，不能假装成功
  await assert.rejects(() => writeToken(ctx, url, 'x'), /没有 credentials 服务/)
  await assert.rejects(() => clearToken(ctx, url), /没有 credentials 服务/)
})

test('回归：绝不能写 ctx.credentials（未 inject 时真宿主会抛错，普通对象测不出来）', async () => {
  const ctx = cordisLikeCtx({ credentials: fakeCredentials() })

  // 先证明这个假 ctx 确实像 cordis：直接取未声明的服务会抛错
  assert.throws(() => ctx.credentials, /without inject/)
  assert.throws(() => ctx.types, /without inject/)

  // 而通过 ctx.get 取到是允许的（这才是"可选服务"的正规探测方式）
  assert.ok(ctx.get('credentials'))
  assert.equal(ctx.get('没有这个服务'), undefined)

  // 所以在这样的 ctx 上，全部令牌操作都必须正常工作——
  // 这就是当初用 `ctx?.credentials` 会在真机上炸、而单元测试全绿的原因
  const url = 'https://gitee.com/a/b.git'
  assert.equal(await readToken(ctx, url), undefined)
  await writeToken(ctx, url, 'tok')
  assert.equal(await readToken(ctx, url), 'tok')
  assert.equal((await describeToken(ctx, url)).configured, true)
  await clearToken(ctx, url)
  assert.equal(await readToken(ctx, url), undefined)
})

test('多仓库互不覆盖：各写各的记录', async () => {
  const service = fakeCredentials()
  const ctx = cordisLikeCtx({ credentials: service })
  await writeToken(ctx, 'https://gitee.com/a/one.git', 'tok-one')
  await writeToken(ctx, 'https://gitee.com/a/two.git', 'tok-two')
  assert.equal(await readToken(ctx, 'https://gitee.com/a/one.git'), 'tok-one')
  assert.equal(await readToken(ctx, 'https://gitee.com/a/two.git'), 'tok-two')
  assert.equal(service._records.size, 2)
})

test('settings：默认值、写入、读回、profile 兜底优先级', async () => {
  const home = await makeTmp()
  try {
    assert.deepEqual(await readSettings(home), {
      repoUrl: '', branch: '', profile: '',
      includeSettings: true, includeSkills: true, includeRepoPlugins: false,
      // 会话正文默认**带**（三项必备之一）；关掉后备份只剩几百 KB（大头全在会话）
      includeSessions: true,
      // 安全默认：凭据文件（明文密钥）**不进** git 历史；要带必须显式打开
      includeCredentials: false,
      // 同款安全默认：webview 的运行数据（sessions.json 里是各站明文 cookie）默认不带
      includeWebview: false,
      // 自动备份默认开、间隔 60 分钟、每天一次、覆盖式、内容没变就跳过（见设计文档第二节第 8 条）
      autoBackup: true, autoIntervalMinutes: 60, autoDaily: true,
      autoMode: 'rolling', autoSkipUnchanged: true,
    })

    const saved = await writeSettings(home, { repoUrl: 'https://gitee.com/a/b.git', branch: 'office' })
    assert.equal(saved.repoUrl, 'https://gitee.com/a/b.git')
    assert.equal(saved.branch, 'office')

    // 读回一致
    const round = await readSettings(home)
    assert.equal(round.repoUrl, 'https://gitee.com/a/b.git')

    // 设置文件里**没有**令牌这类字段
    const text = await readFile(settingsFile(home), 'utf8')
    assert.ok(!/token/i.test(text), '设置文件里不该出现任何 token 字段')

    // 文件优先，profile 只兜底
    const merged = mergeConfig({ repoUrl: '', branch: 'from-file' }, { repoUrl: 'https://profile/x.git', branch: 'from-profile' })
    assert.equal(merged.repoUrl, 'https://profile/x.git', '文件里为空时用 profile 的')
    assert.equal(merged.branch, 'from-file', '文件里有值就压过 profile')

    // 路径约定
    assert.ok(pluginDir(home).endsWith(path.join('', 'git-backup')))
    assert.ok(workTreeDir(home, 'https://gitee.com/a/b.git').includes(path.join('git-backup', 'repo')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('normalizeSettings：不认识的字段丢掉、布尔值只认真正的 false/true', () => {
  const out = normalizeSettings({ repoUrl: '  x  ', branch: 5, 恶意字段: 1, includeSkills: 'no' })
  assert.equal(out.repoUrl, 'x', '要去空白')
  assert.equal(out.branch, '', '类型不对就回默认值')
  assert.ok(!Object.hasOwn(out, '恶意字段'))
  assert.equal(out.includeSkills, 'no' === false ? false : true, '非 false 一律按 true（除显式 false）')
  assert.equal(normalizeSettings({ includeSkills: false }).includeSkills, false)
  assert.equal(normalizeSettings({ includeRepoPlugins: true }).includeRepoPlugins, true)
  // 会话开关与 includeSettings/includeSkills 同款：非 false 一律算带
  assert.equal(normalizeSettings({}).includeSessions, true)
  assert.equal(normalizeSettings({ includeSessions: false }).includeSessions, false)
  assert.equal(normalizeSettings({ includeSessions: 'no' }).includeSessions, true)

  // 凭据开关：默认**不带**（`.credentials.yaml` 是明文密钥，默认不能进 git 历史），
  // 只有显式 true 才带。默认值错了等于"备份里悄悄多了密钥"，所以这条要钉死。
  assert.equal(normalizeSettings({}).includeCredentials, false)
  assert.equal(normalizeSettings({ includeCredentials: true }).includeCredentials, true)
  assert.equal(normalizeSettings({ includeCredentials: false }).includeCredentials, false)
  // 盘上写了 true 就该一直是 true：新字段不进 mergeConfig 会静默失效（见下面那条注释）
  assert.equal(mergeConfig({ includeCredentials: true }, {}).includeCredentials, true)

  // webview 开关同款：默认**不带**（sessions.json 里是明文 cookie），只有显式 true 才带；
  // 它与 includeCredentials 是**两个独立项**，互不影响。
  assert.equal(normalizeSettings({}).includeWebview, false)
  assert.equal(normalizeSettings({ includeWebview: true }).includeWebview, true)
  assert.equal(normalizeSettings({ includeWebview: 'no' }).includeWebview, false, '只有显式 true 才算带')
  assert.equal(mergeConfig({ includeWebview: true }, {}).includeWebview, true)
  assert.equal(mergeConfig({ includeWebview: true }, { includeWebview: false }).includeWebview, true, '盘上的优先')
  assert.equal(mergeConfig({}, { includeWebview: true }).includeWebview, true, '盘上没提到才吃 profile 的兜底')
})

test('自动备份字段：间隔的夹取规则（0 = 关掉；超范围夹取；非数字回默认）', () => {
  // 0/负数 = 关掉间隔触发（不是"每分钟一次"——那是背着他推 12 次/小时）
  assert.equal(clampIntervalMinutes(0), 0)
  assert.equal(clampIntervalMinutes(-30), 0)
  // 太小夹到 5 分钟，太大夹到一天
  assert.equal(clampIntervalMinutes(1), 5)
  assert.equal(clampIntervalMinutes(4.4), 5)
  assert.equal(clampIntervalMinutes(90), 90)
  assert.equal(clampIntervalMinutes('120'), 120)
  assert.equal(clampIntervalMinutes(99999), 1440)
  // 缺字段 / 不是数字 → 默认 60
  assert.equal(clampIntervalMinutes(undefined), 60)
  assert.equal(clampIntervalMinutes(null), 60)
  assert.equal(clampIntervalMinutes('abc'), 60)

  // normalizeSettings 会**丢掉不认识的字段**，所以新字段必须显式列出（漏了就静默失效）
  const out = normalizeSettings({ autoIntervalMinutes: 0, autoMode: 'pin', autoDaily: false, autoSkipUnchanged: false })
  assert.equal(out.autoIntervalMinutes, 0, '0 必须原样保留（它是"关掉间隔"）')
  assert.equal(out.autoMode, 'pin')
  assert.equal(out.autoDaily, false)
  assert.equal(out.autoSkipUnchanged, false)
  assert.equal(out.autoBackup, true, '没提到就是默认开')
  assert.equal(normalizeSettings({ autoMode: '什么鬼' }).autoMode, 'rolling', '认不出的提交方式回默认')

  // mergeConfig：盘上有这个字段就用盘上的（0 也是合法值，不能被当成"空"）
  const merged = mergeConfig({ autoIntervalMinutes: 0, autoBackup: false }, { autoIntervalMinutes: 240, autoBackup: true })
  assert.equal(merged.autoIntervalMinutes, 0, '0 不能被 profile 的兜底值顶掉')
  assert.equal(merged.autoBackup, false)
})

test('checkConfigured：缺什么就直说缺什么', () => {
  const missing = checkConfigured({ repoUrl: '', branch: '' })
  assert.equal(missing.ok, false)
  assert.match(missing.message, /repoUrl/)
  assert.match(missing.message, /branch/)

  const badUrl = checkConfigured({ repoUrl: 'gitee.com/a/b', branch: 'main' })
  assert.equal(badUrl.ok, false)
  assert.match(badUrl.message, /不是一个 git 远端/)

  assert.deepEqual(checkConfigured({ repoUrl: 'https://gitee.com/a/b.git', branch: 'main' }), { ok: true })
  assert.deepEqual(checkConfigured({ repoUrl: 'D:\\local\\bare.git', branch: 'main' }), { ok: true })
})
