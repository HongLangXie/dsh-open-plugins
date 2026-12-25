/**
 * agent 工具层的测试（`src/tools.js`）。
 *
 * 这一层以前没有测试，代价是**人话里的重复与缺项没人管**（真机上出现过
 * "自动备份：自动备份：…"这种叠词）。所以这里至少钉住三件事：
 * ① 工具集与参数表；② 自动备份那段人话不叠词、字段齐全；③ 返回值**不许有 undefined**（无损 JSON）。
 *
 * 全部跑在临时沙箱的假 DSH_HOME 上，**不碰用户真实的 .dsh**。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { readSettings } from '../src/settings.js'
import { jsonSafe, registerTools } from '../src/tools.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-tools-'))

/**
 * 假 ctx：只实现 `tools.register`（把它记下来），外加 `get` 让软依赖探测走匿名路径。
 * 与真宿主一样，**未声明的属性一律抛错**（`ctx?.credentials` 那种写法在真机上就是这么炸的）。
 */
function makeCtx() {
  const tools = new Map()
  const target = {
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`工具重名：${definition.name}`)
        tools.set(definition.name, definition)
      },
    },
    get: () => undefined,
    logger: { info() {}, warn() {} },
  }
  return { tools, ctx: target }
}

/** 注册工具并返回"按名字调用"的小工具。 */
function setup(dshHome) {
  const { tools, ctx } = makeCtx()
  registerTools(ctx, { dshHome, config: {} })
  return {
    names: [...tools.keys()],
    async call(name, args) {
      const definition = tools.get(name)
      assert.ok(definition, `没有注册工具 ${name}`)
      return definition.execute(args ?? {})
    },
    definition: (name) => tools.get(name),
  }
}

/** 递归找出 undefined（工具返回值不许有它：真机上踩过"JSON 里凭空少字段"）。 */
function undefinedPaths(value, at = '$', found = []) {
  if (value === undefined) found.push(at)
  else if (Array.isArray(value)) value.forEach((item, index) => undefinedPaths(item, `${at}[${index}]`, found))
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) undefinedPaths(item, `${at}.${key}`, found)
  }
  return found
}

test('工具集：7 个工具都在，参数表是闭合的（additionalProperties: false）', () => {
  const { names, definition } = setup('D:\\fake-home')
  assert.deepEqual(names.sort(), [
    'git_backup_auto', 'git_backup_check', 'git_backup_config', 'git_backup_preview',
    'git_backup_push', 'git_backup_restore', 'git_backup_status', 'git_backup_token',
  ].sort())
  for (const name of names) {
    const tool = definition(name)
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 10, `${name} 的说明太短，模型没法判断什么时候用它`)
    assert.equal(tool.parameters.additionalProperties, false, `${name} 的参数表必须闭合`)
    assert.equal(typeof tool.execute, 'function')
  }
  // 自动备份的触发条件必须能从配置工具改（使用者要的就是"有设置选项"）
  const config = definition('git_backup_config').parameters.properties
  for (const key of ['autoBackup', 'autoIntervalMinutes', 'autoDaily', 'autoMode', 'autoSkipUnchanged']) {
    assert.ok(config[key], `git_backup_config 少了 ${key}`)
  }
  // 会话开关也必须能从配置工具改（设置页之外的另一条路）
  assert.ok(config.includeSessions, 'git_backup_config 少了 includeSessions')
  // webview 运行数据（会话快照 + 站点/历史/收藏）也要能从配置工具改：默认 false，说明里必须写清是明文 cookie
  assert.ok(config.includeWebview, 'git_backup_config 少了 includeWebview')
  assert.match(config.includeWebview.description, /明文/, '说明里必须写明 sessions.json 是明文会话快照')
  assert.deepEqual(definition('git_backup_auto').parameters.properties.action.enum, ['status', 'pause', 'resume'])
})

test('git_backup_auto status：默认值、人话不叠词、字段无损', async () => {
  const home = await makeTmp()
  try {
    const { call } = setup(home)
    const result = await call('git_backup_auto', {})
    assert.equal(result.ok, true)
    assert.match(result.summary, /^自动备份：/)
    assert.ok(!/自动备份：自动备份/.test(result.summary), '人话里不许叠词')
    assert.match(result.summary, /每 60 分钟（\*\*按运行时间计\*\*，进程重启从零算）/)
    assert.match(result.summary, /每日一次：开/)
    assert.match(result.summary, /最近一次：从未/)
    assert.deepEqual(undefinedPaths(result.details), [], '工具返回值里不许有 undefined')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('git_backup_config：空调用只读、带参数才写盘，且自动备份那些字段真的落盘', async () => {
  const home = await makeTmp()
  try {
    const { call } = setup(home)
    const read = await call('git_backup_config', {})
    assert.match(read.summary, /什么都没改/)
    assert.ok(!/自动备份：自动备份/.test(read.summary), '配置回显也不许叠词')
    assert.equal(read.details.auto.enabled, true)

    const written = await call('git_backup_config', {
      repoUrl: path.join(home, 'no-such-repo.git'), branch: 'main',
      autoIntervalMinutes: 0, autoDaily: false, autoMode: 'pin', autoSkipUnchanged: false,
      includeWebview: true,
    })
    assert.equal(written.ok, true)
    const onDisk = await readSettings(home)
    assert.equal(onDisk.autoIntervalMinutes, 0, '0 = 不按间隔，必须原样落盘')
    assert.equal(onDisk.autoDaily, false)
    assert.equal(onDisk.autoMode, 'pin')
    assert.equal(onDisk.autoSkipUnchanged, false)
    // includeWebview 必须在 SETTING_KEYS 白名单里，否则工具收下了却静默不落盘
    assert.equal(onDisk.includeWebview, true, 'includeWebview 必须能通过配置工具写进盘上的设置')
    assert.deepEqual(undefinedPaths(written), [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('git_backup_auto：pause/resume 只动暂停状态，不动触发条件的设置', async () => {
  const home = await makeTmp()
  try {
    const { call } = setup(home)
    // 用**本地**路径当仓库：status 会去读远端，测试不许连网（本地路径会立刻失败，状态照样成功）
    await call('git_backup_config', { repoUrl: path.join(home, 'no-such-repo.git'), branch: 'main', autoIntervalMinutes: 30 })

    const paused = await call('git_backup_auto', { action: 'pause', reason: '先别推' })
    assert.equal(paused.ok, true)
    assert.equal(paused.details.paused, true)
    assert.equal(paused.details.pausedReason, '先别推')

    const status = await call('git_backup_auto', {})
    assert.match(status.summary, /已暂停/, '暂停了就要在状态里说清楚')
    assert.equal(status.details.reason, 'paused')

    const resumed = await call('git_backup_auto', { action: 'resume' })
    assert.equal(resumed.details.paused, false)
    assert.equal((await readSettings(home)).autoIntervalMinutes, 30, '恢复暂停不该改设置')
    assert.equal((await call('git_backup_auto', {})).details.reason !== 'paused', true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('git_backup_status：把自动备份那段一起报出来（只读）', async () => {
  const home = await makeTmp()
  try {
    const { call } = setup(home)
    const result = await call('git_backup_status', {})
    assert.equal(result.ok, true)
    assert.match(result.summary, /自动备份：/)
    assert.equal(result.details.auto.enabled, true)
    assert.match(result.details.configMessage, /repoUrl/, '还没配仓库时要说清缺什么')
    // 工具走的是 deep 那条路（设置页才浅读）：本机概况必须是**数字**，不能是 null，
    // 否则 git_backup_status 的人话会变成"null 个工作区"。
    assert.equal(typeof result.details.local.workspaces, 'number', '工具 status 必须带本机工作区数')
    assert.equal(typeof result.details.local.sessions, 'number', '工具 status 必须带本机会话数')
    assert.deepEqual(undefinedPaths(result), [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('jsonSafe：工具边界抹掉 undefined（真机事故：备份明明成功，工具却报 value is not lossless JSON）', () => {
  const details = {
    written: 21,
    deleted: [],
    commit: 'abc1234',
    skipped: null,
    manualFollowUps: [{ profile: 'desktop', name: 'x', kind: 'link', from: 'D:/x', note: null }],
    nested: { keep: 1, drop: undefined },
  }
  assert.equal(undefinedPaths(details).length, 1, '构造里必须真有 undefined，否则这条测试没意义')
  const safe = jsonSafe(details)
  assert.deepEqual(undefinedPaths(safe), [], '过边界之后不许再有 undefined')
  assert.deepEqual(JSON.parse(JSON.stringify(safe)), safe, '必须能无损 JSON 往返')
  assert.deepEqual(safe.nested, { keep: 1 }, 'undefined 字段按 JSON 语义丢掉，其余原样')
  assert.equal(jsonSafe(undefined), null, '顶层 undefined 变成 null')
  // 抹不成的东西原样返回，让真实错误暴露，而不是假装成功
  const circular = { a: 1 }
  circular.self = circular
  assert.equal(jsonSafe(circular), circular)
})
