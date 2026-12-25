/**
 * 设置页的**跨文件契约**测试。
 *
 * 为什么要单独测这个：宿主半边（`panel.js`）与客户端半边（`client.js`）是两份独立文件，
 * 靠"描述符一一对应"才连得通。这类漂移**不会在各自单测里露出来**——刚才就真发生过一次：
 * 客户端发 `{repo, branch}`，宿主读 `repoUrl`，界面上的自动保存会静默什么都不改。
 *
 * 所以这里直接从 client.js 的源码里把描述符抠出来，与宿主导出的对照。改了一边忘了另一边，
 * 这个测试会红。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PANEL_NAMESPACE, PANEL_PACKAGE, bindPanelService, createPanelService, panelInvocations, registerPanel } from '../src/panel.js'
import { getStatus } from '../src/operations.js'
import { readJson } from '../src/paths.js'
// 测试自己起 git 子进程，同样要净化宿主注入的残缺 GIT_CONFIG_*（否则任何 git 命令都失败）。
import { sanitizeGitEnv } from '../src/git-env.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..')

/** 真 git（与 check-branch.test.mjs 同款）：状态那两条测试要造本地裸仓库，**不连网**。 */
function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: sanitizeGitEnv() })
}

/** 路径存在吗（用来证明"某个目录压根没被建出来"）。 */
async function pathExists(target) {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

/** 递归找 undefined：面板信封要过网关的 JSON 编解码，混一个 undefined 宿主就判"不是普通 JSON"。 */
function undefinedPaths(value, at = '$', found = []) {
  if (value === undefined) found.push(at)
  else if (Array.isArray(value)) value.forEach((item, index) => undefinedPaths(item, `${at}[${index}]`, found))
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) undefinedPaths(item, `${at}.${key}`, found)
  }
  return found
}

/** 从 client.js 里抠出 REMOTE 的描述符（`descriptor('name', ['a','b'], true)`）。 */
async function clientDescriptors() {
  const text = await readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8')
  const pattern = /descriptor\(\s*'([^']+)'\s*,\s*\[([^\]]*)\]\s*(,\s*true\s*)?\)/g
  const found = []
  for (const match of text.matchAll(pattern)) {
    const params = match[2]
      .split(',')
      .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean)
    found.push({ method: match[1], parameters: params, cancellation: Boolean(match[3]) })
  }
  return found
}

test('契约：客户端与宿主的远程描述符一一对应（方法名、参数名、取消参数）', async () => {
  const client = await clientDescriptors()
  assert.ok(client.length >= 8, `client.js 里应当有 8 个描述符，抠出来 ${client.length} 个`)

  const host = panelInvocations()
  const clientMethods = client.map((item) => item.method).sort()
  const hostMethods = host.map((item) => item.method).sort()
  assert.deepEqual(hostMethods, clientMethods, '方法集合必须一致')

  for (const item of client) {
    const counterpart = host.find((descriptor) => descriptor.method === item.method)
    assert.ok(counterpart, `宿主缺少方法 ${item.method}`)
    assert.deepEqual(
      counterpart.parameters.map((parameter) => parameter.name),
      item.parameters,
      `${item.method} 的参数名必须一致`,
    )
    assert.equal(
      Boolean(counterpart.cancellation),
      item.cancellation,
      `${item.method} 的取消参数两边必须一致`,
    )
    // id / service / namespace 三段也要对上，不然客户端 $mount 找不到它
    assert.equal(counterpart.service, PANEL_NAMESPACE)
    assert.equal(counterpart.namespace, PANEL_NAMESPACE)
    assert.equal(counterpart.id, `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${item.method}`)
    // 宿主侧用 src-json，客户端侧用 strict 透传（同一份 JSON 契约，见 client.js 顶部说明）
    for (const parameter of counterpart.parameters) {
      assert.equal(parameter.codec.mode, 'src-json')
      assert.equal(parameter.wire, parameter.name)
    }
    assert.equal(counterpart.result.mode, 'src-json')
  }
})

test('契约：客户端声明的命名空间与宿主一致', async () => {
  const text = await readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8')
  assert.match(text, new RegExp(`const NS = '${PANEL_NAMESPACE}'`), 'client.js 的 NS 必须等于宿主导出')
  assert.match(text, new RegExp(`const PKG = '${PANEL_PACKAGE}'`))
})

/**
 * 模拟 **cordis 的 inject 规则**：访问未声明的服务会抛错，而不是返回 undefined。
 * 这一条是本插件真机验证时踩出来的：`ctx?.credentials` 在真宿主上直接抛
 * `cannot get property "credentials" without inject`，而**普通对象当假 ctx 永远测不出来**。
 * 所以假 ctx 必须自己"会抛错"，否则它比真宿主宽松，测试就失去意义。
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

/** 假 credentials 服务（与 settings.test.mjs 同款，够用就行）。 */
function fakeCredentials() {
  const records = new Map()
  return {
    async readRecord(key) {
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) {
      records.delete(key)
    },
    async describeRecord(key) {
      const record = records.get(key)
      return { configured: record !== undefined, writable: true }
    },
  }
}

test('面板服务：方法返回裸值，失败才 throw 带 code 的 Error（信封由网关加）', async () => {
  const dshHome = await mkdtemp(path.join(tmpdir(), 'git-backup-panel-'))
  try {
    const ctx = cordisLikeCtx({ credentials: fakeCredentials(), logger: { info() {} } })
    const service = createPanelService({ ctx, dshHome, configDefaults: {} })

    for (const method of ['status', 'saveConfig', 'setToken', 'clearToken', 'check', 'createBranch', 'preview', 'backup', 'snapshot', 'restore', 'resumeAuto', 'suspendAuto']) {
      assert.equal(typeof service[method], 'function', `面板缺少方法 ${method}`)
    }

    // 什么都没配置时 status 仍然成功（configured: false），只是不能备份
    const status = await service.status()
    // 宿主半边**不许**再包一层信封：`{ok,value}` 只能由网关加，客户端 unwrap() 只剥那一层
    assert.equal(status.ok, undefined, '宿主返回的裸值里不许有 ok（否则客户端剥一层后 s.repo 是 undefined）')
    assert.equal(status.value, undefined, '宿主返回的裸值里不许有 value')
    assert.deepEqual(undefinedPaths(status), [], '面板返回值必须是普通 JSON（undefined 会被网关判成非法输出）')
    assert.equal(status.repo, '')
    assert.equal(status.configured, false)
    assert.match(status.configMessage, /repoUrl/)
    // 自动备份的概况也要在状态里（设置页靠它回填表单）
    assert.equal(status.auto.enabled, true, '自动备份默认开')
    assert.equal(status.auto.intervalMinutes, 60)
    assert.equal(status.auto.paused, false)
    assert.deepEqual(Object.entries(status.auto).filter(([, value]) => value === undefined), [], 'auto 里不许有 undefined')

    // 未配置就走备份 → 必须**throw**（带 code），而不是返回一个错误信封
    await assert.rejects(() => service.backup(), (error) => {
      assert.equal(error.code, 'not-configured', '失败的 code 要原样带给网关，让人能看出原因')
      return true
    })

    // 未配置就走恢复 → 同样
    await assert.rejects(() => service.restore(), (error) => {
      assert.equal(error.code, 'not-configured')
      return true
    })

    // 缺 targetPath 的 repath 走工具层拦（面板不走这条路），这里只验证 saveConfig 的别名
    const saved = await service.saveConfig({ repo: 'https://gitee.com/example/demo.git', branch: 'office' })
    assert.equal(typeof saved.message, 'string', '成功时给裸对象（设置页要读 message）')
    assert.equal(saved.ok, undefined)
    assert.equal(saved.value, undefined)
    const onDisk = await readJson(path.join(dshHome, 'git-backup', 'settings.json'))
    assert.equal(onDisk.repoUrl, 'https://gitee.com/example/demo.git', '界面发的 repo 必须落到 repoUrl')
    assert.equal(onDisk.branch, 'office')

    // 只发一个字段时，别的字段不能被清掉
    await service.saveConfig({ repo: 'https://gitee.com/example/demo2.git' })
    const after = await readJson(path.join(dshHome, 'git-backup', 'settings.json'))
    assert.equal(after.branch, 'office', '没提到的字段必须保留')
    assert.equal(after.includeSettings, true)
    assert.equal(after.autoBackup, true, '自动备份的默认值不能被别的保存动作清掉')

    // 自动备份的触发条件：界面用的字段名与设置层一致，且 0（关掉间隔）要能真的落盘
    const autoSaved = await service.saveConfig({
      autoBackup: true, autoIntervalMinutes: 0, autoDaily: false, autoMode: 'pin', autoSkipUnchanged: false,
    })
    assert.equal(typeof autoSaved.message, 'string')
    assert.equal(autoSaved.value, undefined)
    const autoOnDisk = await readJson(path.join(dshHome, 'git-backup', 'settings.json'))
    assert.equal(autoOnDisk.autoIntervalMinutes, 0, '0 = 不按间隔触发，必须原样落盘')
    assert.equal(autoOnDisk.autoDaily, false)
    assert.equal(autoOnDisk.autoMode, 'pin')
    assert.equal(autoOnDisk.autoSkipUnchanged, false)

    // 暂停/重新启用：面板上有入口，且不改变触发条件的设置
    const suspended = await service.suspendAuto()
    assert.match(suspended.message, /暂停/)
    const paused = await service.status()
    assert.equal(paused.auto.paused, true)
    assert.equal(paused.auto.intervalMinutes, 0, '暂停不该顺手改设置')
    const resumed = await service.resumeAuto()
    assert.match(resumed.message, /重新启用/)
    assert.equal((await service.status()).auto.paused, false)

    // 「把总开关关掉再打开」也算重新启用：这是使用者表达"恢复自动备份"最自然的动作
    await service.saveConfig({ autoBackup: false })
    await service.suspendAuto()
    await service.saveConfig({ autoBackup: true })
    assert.equal((await service.status()).auto.paused, false, '关 → 开应当解除暂停')

    // 令牌：设置后状态里应当显示已设置（且不回显令牌本身）
    const tokenResult = await service.setToken('tok-abcdef')
    assert.match(tokenResult.message, /令牌/)
    const status2 = await service.status()
    assert.equal(status2.tokenSet, true)
    assert.ok(!JSON.stringify(status2).includes('tok-abcdef'), '状态里绝不能出现令牌本身')

    // 空令牌要被挡住（同样是 throw，带 code）
    await assert.rejects(() => service.setToken(''), (error) => {
      assert.equal(error.code, 'empty-token')
      return true
    })

    // 清除后回到未设置
    const cleared = await service.clearToken()
    assert.match(cleared.message, /清除/)
    assert.equal((await service.status()).tokenSet, false)
  } finally {
    await rm(dshHome, { recursive: true, force: true })
  }
})

/**
 * 设置页的 status **不再碰远端**（真机事故：页面加载时 `POST /api/gitBackup/status` 两秒还不返回，
 * 因为 `deep: true` 会 `git fetch` 整个备份分支——真机 37 MB——再扫一遍全部 82 个会话，
 * 结果输入框全空、页面停在"读取中…"，使用者以为"退出去再进来内容全丢了"）。
 *
 * 所以这里钉的是两条**行为**：
 *  ① 配了**不可达**的仓库，`service.status()` 也必须很快返回（上限 5 秒）并如实给出配置；
 *  ② `remote` / `remoteError` 都是 `null`，且**连工作树目录都没被建出来**——
 *     后者比计时更硬：`ensureRepo()` 的第一件事就是 mkdir，目录不存在就等于一次 git 都没跑。
 */
test('面板服务：配置了不可达仓库时 status 也不去碰远端（很快返回、形状不变）', async (t) => {
  const dshHome = await mkdtemp(path.join(tmpdir(), 'git-backup-panel-'))
  try {
    const ctx = cordisLikeCtx({ credentials: fakeCredentials(), logger: { info() {} } })
    const service = createPanelService({ ctx, dshHome, configDefaults: {} })
    // 一个必然连不上的本地路径，且不是 git 仓库
    const unreachable = path.join(dshHome, 'no-such-repo.git')
    await service.saveConfig({ repo: unreachable, branch: 'main' })

    const started = Date.now()
    const status = await service.status()
    const elapsedMs = Date.now() - started
    // 报个数字出来：这条路径的耗时就是"设置页会不会停在读取中"的唯一判据
    t.diagnostic(`面板 status() 实测 ${elapsedMs} ms（上限 5000 ms）`)

    assert.equal(status.ok, undefined, '宿主给裸值：配置读得到就是成功（ok 由网关加）')
    assert.ok(
      elapsedMs < 5000,
      `设置页的 status 必须在 5 秒内返回（实测 ${elapsedMs} ms）：它不该去 fetch 远端、也不该扫全部会话`,
    )

    // 配置必须是**从 settings.json 读回来的**，而不是界面上残存的值
    const onDisk = await readJson(path.join(dshHome, 'git-backup', 'settings.json'))
    assert.equal(onDisk.repoUrl, unreachable)
    assert.equal(status.repo, onDisk.repoUrl, 'repo 必须来自 settings.json')
    assert.equal(status.branch, onDisk.branch, 'branch 必须来自 settings.json')
    assert.equal(status.branch, 'main')

    // 形状不变（客户端不崩），但内容明确是"这次没查"
    assert.equal(status.remote, null, '设置页的 status 不去查远端')
    assert.equal(status.remoteError, null, '没去查，就没有远端错误')
    assert.equal(status.local.workspaces, null, '连本机会话都不扫')
    assert.equal(status.local.sessions, null)
    // 本地该有的东西一个都不能少
    assert.equal(status.configured, true)
    assert.equal(typeof status.auto.enabled, 'boolean')
    assert.equal(typeof status.machine, 'string')
    assert.deepEqual(undefinedPaths(status), [], '面板返回值必须是普通 JSON')

    // 结构性的硬证据：`ensureRepo()` 第一件事就是 mkdir 工作树目录；它不存在 = 一次 git 都没跑
    assert.equal(
      await pathExists(path.join(dshHome, 'git-backup', 'repo')),
      false,
      '设置页的 status 不许建工作树、不许跑任何 git 命令',
    )
  } finally {
    await rm(dshHome, { recursive: true, force: true })
  }
})

/**
 * 另一条路必须**没坏**：agent 工具用的是 `deep: true`（默认），仍然要给本机概况。
 * 用 `file:///` 指向本地裸仓库，**不连网**。
 */
test('getStatus deep:true：仍然填本机概况（工作区/会话是数字），工具那条路不变', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'git-backup-deep-'))
  try {
    git(['init', '--bare', '-b', 'main', path.join(home, 'backup.git')])
    const repoUrl = `file:///${path.join(home, 'backup.git').replace(/\\/g, '/')}`
    await mkdir(path.join(home, 'git-backup'), { recursive: true })
    await writeFile(
      path.join(home, 'git-backup', 'settings.json'),
      JSON.stringify({ repoUrl, branch: 'main', profile: '' }),
    )

    const result = await getStatus({ get: () => undefined }, { dshHome: home })
    assert.equal(result.ok, true)
    const value = result.value

    assert.equal(value.repo, repoUrl)
    assert.equal(value.branch, 'main')
    assert.equal(typeof value.local.workspaces, 'number', 'deep 时必须给本机工作区数（工具的人话要用）')
    assert.equal(typeof value.local.sessions, 'number', 'deep 时必须给本机会话数')
    assert.equal(value.local.workspaces, 0, '空沙箱里没有会话，所以是 0（数字，不是 null）')
    assert.equal(value.local.sessions, 0)
    // 远端真的去查了：本地裸仓库 fetch 得到，manifest 没有但不算错
    assert.equal(value.remoteError, null, `本地裸仓库应当连得上：${value.remoteError}`)
    assert.equal(typeof value.remote?.commits, 'number', '远端条目要读得到（哪怕分支上还没有我们的 manifest）')
    // 与浅读对照：这条路确实建了工作树（证明前一条测试的"目录不存在"不是巧合）
    assert.equal(await pathExists(path.join(home, 'git-backup', 'repo')), true, 'deep 会建工作树并 fetch')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 网关绑定：手写服务对象必须自带 typertRemote，否则每次调用都是 binding-invalid
// ---------------------------------------------------------------------------

/**
 * `@deepseek-ai/dsh-api-gateway` 从 DSH 0.2.x 起在调业务方法**之前**强制
 * `validateBinding()`（lib/index.js :1698，`readBinding()` :1707，调用点 :1194）：
 * 描述符 `service` 键解析出来的 Cordis Service 必须带一个 `typertRemote` 绑定，
 * 且 `binding.service` 就是它自己、`serviceKey`/`namespace` 与命名空间一致。
 * 少了它，页面照常出现、按钮点了没反应（每次调用都回 gateway/binding-invalid）。
 */
function assertGatewayBinding(service, serviceKey, namespace) {
  const binding = service.typertRemote
  assert.ok(binding, '服务必须带 typertRemote 绑定（否则网关回 gateway/binding-invalid）')
  assert.equal(binding.service, service, 'binding.service 必须就是被提供的那个对象')
  assert.equal(binding.serviceKey, serviceKey)
  assert.equal(binding.namespace, namespace)
  assert.ok(Object.isFrozen(binding), '绑定必须是冻结的')
}

test('bindPanelService：原地加绑定、幂等、且不进服务面', () => {
  // 桩只为了证明"绑定加在原对象上"：方法返回裸值（信封由网关加，见 panel.js 顶部）
  const service = { status: async () => ({ repo: '' }) }
  const surface = Object.keys(service).join(',')
  assert.equal(bindPanelService(service), service, '同一个对象返回（provide 收到的就是它）')
  assertGatewayBinding(service, PANEL_NAMESPACE, PANEL_NAMESPACE)
  const binding = service.typertRemote
  assert.equal(bindPanelService(service).typertRemote, binding, '第二次调用不许换掉已有绑定')
  assert.equal(Object.keys(service).join(','), surface, '绑定不可枚举（不污染服务面）')
  assert.throws(() => bindPanelService(null), TypeError)
})

test('registerPanel：provide 出去的正是带上网关绑定的那个服务', () => {
  const captured = { invocations: null, provided: null, keys: null }
  const scope = {
    effect: (fn) => fn(),
    typert: { register: (contribution) => { captured.invocations = contribution; return () => {} } },
    reflect: { provide: (namespace, service) => { captured.provided = { namespace, service } } },
  }
  const ctx = { inject: (keys, callback) => { captured.keys = keys; callback(scope) }, logger: { info() {} } }

  registerPanel(ctx, { dshHome: path.join(tmpdir(), 'git-backup-unused'), configDefaults: {} })

  assert.deepEqual(captured.keys, ['typert'], 'typert 是软依赖：没有 Web 界面时整块不注册')
  assert.equal(captured.invocations.package, PANEL_PACKAGE)
  assert.equal(captured.provided.namespace, PANEL_NAMESPACE)
  assertGatewayBinding(captured.provided.service, PANEL_NAMESPACE, PANEL_NAMESPACE)
  assert.equal(typeof captured.provided.service.backup, 'function', '绑过之后业务方法还在')
})
