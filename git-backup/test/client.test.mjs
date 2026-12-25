/**
 * client.js 的测试：形态、A.3 硬约束、远程描述符契约、渲染结果与降级。
 *
 * 重点不是覆盖率，而是把两件很容易出错的事钉死：
 *   1. **客户端半边的形态**：惰性 CJS 工厂、没有 import/export、exports 上是 inject + apply。
 *      形态错了插件在浏览器里直接不出现，而且没有任何报错指向这里。
 *   2. **A.3 的硬约束**：list 槽位必须有 id、register 的 name 必须与 slots.inject 的 key 一致、
 *      label 必须是 thunk。违反了 apply 会在加载期直接抛错。
 *
 * 不需要浏览器、不装任何依赖：桩（伪 window.__ModuleLoader__、伪 require('react')、伪 ctx）在
 * support-client.mjs 里，本文件只放断言。自动保存那几条在 client-autosave.test.mjs
 * （拆开是因为本仓库单个文件不许超过 600 行）。
 *
 * 跑法：node --test plugins/git-backup/test/client.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CLIENT_SOURCE, PACKAGE, PATCH, SLOT_KINDS, allText, bootstrap, clickAndSettle, createDriver, createFakeCtx,
  createFakeReact, findAll, findButton, findInput, makeStubPanel, makeStubService, mountSection, tick,
} from './support-client.mjs'

// ---------------------------------------------------------------------------
// 一、形态
// ---------------------------------------------------------------------------

test('形态：没有 import/export 语句，load 只登记一次，id 与 package.json 的 name 一致', () => {
  assert.equal(/^\s*(?:import|export)\s/m.test(CLIENT_SOURCE), false, '客户端半边不许出现 import/export 语句（它是惰性 CJS 工厂）')
  const { config } = bootstrap({ react: createFakeReact() })
  assert.equal(config.id, PACKAGE.name, 'loader 靠 id 做模块身份，必须等于包名')
  assert.equal(PACKAGE.exports['./client'], './client.js', 'package.json 必须把 ./client 指到 client.js')
  assert.equal(PACKAGE.dsh.client.platform, 'web', 'platform 不是 web 时这个文件会被忽略')
})

test('exports：inject 是数组、apply 是函数、带 Module 标记、只依赖真实存在的客户端服务键', () => {
  const { exports } = bootstrap({ react: createFakeReact() })
  assert.equal(Object.prototype.toString.call(exports), '[object Module]')
  assert.ok(Array.isArray(exports.inject), 'inject 必须是数组')
  assert.equal(typeof exports.apply, 'function', 'apply 必须是函数')
  // 'slots' 与 'remote'（客户端服务 ClientRemote 的 ctx key）都是实测存在的键。
  assert.deepEqual(exports.inject, ['slots', 'remote'])
})

// ---------------------------------------------------------------------------
// 二、apply：不抛异常 + 硬约束
// ---------------------------------------------------------------------------

test('apply(假 ctx) 不抛异常；注册的槽位是 settings.section（追加型 list 槽位）', () => {
  const { exports } = bootstrap({ react: createFakeReact() })
  const { ctx, records } = createFakeCtx()
  assert.doesNotThrow(() => exports.apply(ctx))
  assert.deepEqual(records.slotKeys, ['settings.section'])
  assert.deepEqual(records.injects, [['remote.gitBackup']], '必须等 remote.gitBackup 这个命名空间')
})

test('宿主远程服务始终不来时也不抛异常（页面走只读降级），mount 失败同样不抛', async () => {
  for (const mountFails of [false, true]) {
    const { exports } = bootstrap({ react: createFakeReact() })
    const { ctx } = createFakeCtx({ mountFails })
    assert.doesNotThrow(() => exports.apply(ctx), `mountFails=${mountFails} 时 apply 不该抛`)
    await tick()
  }
})

test('A.3 硬约束：register 的 name 与 inject 的 key 一致，list 槽位有 id，label 是 thunk', () => {
  const { registration, component, records } = mountSection()
  const slotKey = records.slotKeys[0]

  assert.equal(registration.name, slotKey, 'name 必须与 slots.inject(key) 的 key 完全一致')
  assert.equal(SLOT_KINDS[registration.name], 'list', 'settings.section 是 list 槽位')
  assert.equal(typeof registration.id, 'string')
  assert.ok(registration.id.length > 0, 'list 槽位必填 id（缺了会在 register 里抛错）')

  const patchRowId = /-\s*id:\s*(\S+)/.exec(PATCH)?.[1]
  assert.equal(registration.id, patchRowId, '设置页 id 应与 cordis.patch.yml 的行 id 一致（profile 按行 id 覆盖配置）')

  assert.equal(typeof registration.label, 'function', 'label 必须是 thunk（每次投影重读）')
  assert.equal(typeof registration.label(), 'string')

  assert.equal(typeof component, 'function', '第二个参数必须是组件')
  const face = registration.inject()
  assert.ok(face && face.panel, 'inject() 必须给出组件要的业务 props')
  for (const method of ['status', 'saveConfig', 'setToken', 'clearToken', 'preview', 'backup', 'snapshot', 'restore', 'resumeAuto', 'suspendAuto']) {
    assert.equal(typeof face.panel[method], 'function', `面板缺少方法：${method}`)
  }
  assert.equal(face.panel.available(), false, '远程服务没来时面板必须是不可用状态')
})

test('提交给宿主的远程描述符：命名空间、12 个方法与 strict codec 都对得上', async () => {
  const { records } = mountSection()
  await tick()
  assert.equal(records.mounts.length, 1)
  const contribution = records.mounts[0]
  assert.equal(contribution.package, PACKAGE.name)

  const methods = contribution.descriptors.map((d) => d.method)
  assert.deepEqual(methods, ['status', 'saveConfig', 'setToken', 'clearToken', 'check', 'createBranch', 'preview', 'backup', 'snapshot', 'restore', 'resumeAuto', 'suspendAuto'])

  for (const descriptor of contribution.descriptors) {
    assert.equal(descriptor.service, 'gitBackup')
    assert.equal(descriptor.namespace, 'gitBackup')
    assert.equal(descriptor.id, `${PACKAGE.name}#gitBackup/${descriptor.method}`)
    assert.equal(descriptor.invocation.kind, 'direct')
    // 客户端提交的字段必须带 strict codec，否则 $mount 在方法可调用之前就失败。
    // 形状由宿主 `typert` 服务的类型定义**逐字**规定（用宿主 Service 探查器读到的）：
    //   { mode:'strict'; typeSymbol; create: () => { parse } }
    // `create` 是必须的，schema 由它**返回**——少写的症状是整页只读降级，报
    // "result strict codec has no create() factory"（真机上出现过）。
    assert.equal(descriptor.result.mode, 'strict')
    assert.equal(descriptor.result.typeSymbol, `${PACKAGE.name}#json`)
    assert.equal(typeof descriptor.result.create, 'function', 'strict codec 必须有 create() 工厂')
    assert.equal(typeof descriptor.result.create().parse, 'function')
    for (const parameter of descriptor.parameters) {
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(parameter.wire, parameter.name)
      assert.equal(typeof parameter.codec.create, 'function', 'strict codec 必须有 create() 工厂')
      assert.equal(typeof parameter.codec.create().parse, 'function')
    }
  }
  // 长动作声明 cancellation（宿主方法第一个形参就是 signal）。
  const byMethod = Object.fromEntries(contribution.descriptors.map((d) => [d.method, d]))
  assert.equal(byMethod.saveConfig.parameters[0].name, 'config')
  assert.equal(byMethod.setToken.parameters[0].name, 'token')
  assert.equal(byMethod.backup.cancellation.parameter, 'signal')
  assert.equal(byMethod.status.cancellation, undefined)
})

test('宿主服务到位后：apply 不抛异常，面板能读到宿主，失败信封会变成拒绝', async () => {
  const service = makeStubService({
    snapshot: async () => ({ ok: false, error: { code: 'git-failed', message: '远端拒绝' } }),
  })
  const { registration } = mountSection({ ctx: { remote: service } })
  const panel = registration.inject().panel
  assert.equal(panel.available(), true)
  assert.equal((await panel.status()).repo, service.repo)
  assert.equal((await panel.backup()).message, '已覆盖式推送')
  await assert.rejects(() => panel.snapshot(), /git-failed：远端拒绝/)
})

// ---------------------------------------------------------------------------
// 三、渲染
// ---------------------------------------------------------------------------

test('渲染函数能被调用且返回 React 元素（替身记账）', () => {
  const { registration, component, react } = mountSection()
  const element = component(registration.inject())
  assert.equal(element.$$element, true, '必须返回 React 元素')
  assert.ok(react.calls.length > 0, 'createElement 必须被调用过')
  assert.match(allText(element), /处理中/, '状态还没到手时显示"处理中"')
})

test('渲染成页面：读到状态、可编辑配置、令牌显示已设置且不回显、三个动作按钮齐全', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  const props = Object.assign({}, registration.inject(), { panel })
  const driver = createDriver(react, component, props)

  driver.flush()
  await tick()
  const element = driver.flush()

  const repoInput = findInput(element, (p) => p.placeholder === 'https://gitee.com/you/dsh-backup.git')
  const branchInput = findInput(element, (p) => p.placeholder === 'main')
  assert.ok(repoInput && branchInput, '必须渲染出仓库地址与分支名输入框')
  assert.equal(repoInput.props.value, 'git+https://gitee.com/you/dsh-backup.git')
  assert.equal(branchInput.props.value, 'main')

  const password = findInput(element, (p) => p.type === 'password')
  assert.ok(password, '必须有令牌输入框')
  assert.equal(password.props.value, '', '令牌绝不回显')
  assert.match(allText(element), /已设置/, '令牌状态显示"已设置"')

  for (const label of ['备份（覆盖式）', '固化快照', '恢复']) {
    assert.ok(findButton(element, label), `缺少动作按钮：${label}`)
  }

  // 自动备份那一节：触发条件可编辑 + 状态行来自宿主（不是前端假造）
  const text = allText(element)
  assert.match(text, /自动备份/, '必须有自动备份一节')
  assert.match(text, /间隔（分钟）/, '必须有间隔输入框')
  assert.match(text, /下次到点/, '必须显示下一次到点时刻')
  assert.match(text, /2026-01-01T02:00:00.000Z/, '上次自动备份的时间要显示出来')
  const intervalInput = findInput(element, (p) => p.type === 'number')
  assert.ok(intervalInput, '必须有间隔（分钟）数字输入框')
  assert.equal(intervalInput.props.value, '60', '回填宿主报的间隔')
  assert.equal(findInput(element, (p) => p.type === 'checkbox' && p.checked === true) !== undefined, true, '开关要有勾选态')

  // 改仓库地址会落到宿主（自动保存；组件里是 600ms 去抖，所以这里必须真等一下）
  repoInput.props.onChange({ target: { value: 'git+https://gitee.com/you/other.git' } })
  await new Promise((resolve) => setTimeout(resolve, 700))
  await tick()
  driver.flush()
  const saved = panel.calls.filter((c) => c[0] === 'saveConfig').at(-1)
  assert.ok(saved && saved[1].repo === 'git+https://gitee.com/you/other.git', '编辑后应把配置送回宿主')
  // 自动备份的字段必须跟配置一起过线（少发一个 = 界面上改了没反应）
  assert.deepEqual(
    [saved[1].autoBackup, saved[1].autoIntervalMinutes, saved[1].autoDaily, saved[1].autoMode, saved[1].autoSkipUnchanged],
    [true, 60, true, 'rolling', true],
    '自动备份的五个字段必须一起保存',
  )

  driver.dispose()
})

test('自动备份：暂停态显示原因与「重新启用」，点了会把 resumeAuto 传回宿主', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  // 就地改（status 闭包引用的是同一个对象；换一个新对象是改不动的）
  Object.assign(panel.auto, { paused: true, pausedReason: '仓库连不上', reason: 'paused' })
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  driver.flush()
  await tick()
  let element = driver.flush()
  assert.match(allText(element), /已暂停：仓库连不上/, '暂停原因必须显示出来')

  element = await clickAndSettle(driver, element, '重新启用')
  assert.deepEqual(panel.calls.filter((c) => c[0] === 'resumeAuto'), [['resumeAuto']], '必须走 resumeAuto')
  assert.match(allText(element), /重新启用|已保存|自动备份/, '动作结果要显示')

  driver.dispose()
})

test('三个动作都先出计划、再点一次才执行（设计契约：plan 与 apply 分开）', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  driver.flush()
  await tick()
  let element = driver.flush()

  element = (await clickAndSettle(driver, element, '备份（覆盖式）'))
  assert.deepEqual(panel.calls, [['preview', 'backup']], '第一次点只拉计划，不动手')
  assert.match(allText(element), /将要做的改动/, '要显示"将要做什么"')
  assert.match(allText(element), /3 个会话/, '计划正文来自宿主')

  element = (await clickAndSettle(driver, element, '备份（覆盖式）'))
  assert.ok(panel.calls.some((c) => c[0] === 'backup'), '第二次点才真的执行备份')
  assert.match(allText(element), /已覆盖式推送/)

  // 换一个动作 → 又回到"先出计划"
  const before = panel.calls.length
  element = (await clickAndSettle(driver, element, '固化快照'))
  assert.deepEqual(panel.calls.slice(before), [['preview', 'snapshot']])

  element = (await clickAndSettle(driver, element, '固化快照'))
  assert.ok(panel.calls.some((c) => c[0] === 'snapshot'))

  element = (await clickAndSettle(driver, element, '恢复'))
  assert.deepEqual(panel.calls.at(-1), ['preview', 'restore'])
  element = (await clickAndSettle(driver, element, '恢复'))
  assert.ok(panel.calls.some((c) => c[0] === 'restore'))

  driver.dispose()
})

test('令牌：设置时把输入值交给宿主并立刻清空输入框，清除走另一个方法', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  driver.flush()
  await tick()
  let element = driver.flush()

  let password = findInput(element, (p) => p.type === 'password')
  password.props.onChange({ target: { value: 'ghp_秘密令牌' } })
  await tick()
  element = driver.flush()

  element = (await clickAndSettle(driver, element, '设置'))
  assert.deepEqual(panel.calls.filter((c) => c[0] === 'setToken'), [['setToken', 'ghp_秘密令牌']])
  password = findInput(element, (p) => p.type === 'password')
  assert.equal(password.props.value, '', '写完必须清空输入框（令牌不回显）')

  element = (await clickAndSettle(driver, element, '清除'))
  assert.ok(panel.calls.some((c) => c[0] === 'clearToken'))

  driver.dispose()
})

test('宿主服务取不到时降级成只读页：出现说明、按钮禁用、状态行不假造数据', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  panel.available = () => false
  panel.status = async () => { throw new Error('宿主半边尚未提供 remote.gitBackup 服务（当前的只读降级模式）') }
  const props = Object.assign({}, registration.inject(), { panel, retryDelays: [1] })
  const driver = createDriver(react, component, props)

  driver.flush()
  await tick()
  await new Promise((resolve) => setTimeout(resolve, 5))   // 让那一次重试也失败
  await tick()
  const element = driver.flush()

  assert.match(allText(element), /只读降级/)
  for (const button of findAll(element, (el) => el.type === 'button')) {
    assert.equal(button.props.disabled, true, '降级时按钮必须禁用')
  }
  assert.equal(findInput(element, (p) => p.type === 'text').props.disabled, true, '降级时配置输入框禁用')

  driver.dispose()
})

test('失败上屏：读取状态失败与动作失败都在标题下方的横幅里，带 code：message', async () => {
  const read = mountSection()
  // 宿主在，但它回了个错误信封：这不是"未就绪"，不能套用降级那句话。
  const readPanel = Object.assign(makeStubPanel(), { status: async () => { throw new Error('status-failed：仓库连不上') } })
  const driver = createDriver(read.react, read.component,
    Object.assign({}, read.registration.inject(), { panel: readPanel, retryDelays: [1] }))
  driver.flush(); await tick(); await new Promise((resolve) => setTimeout(resolve, 5)); await tick()
  const element = driver.flush()
  assert.match(allText(element), /读取状态失败：status-failed：仓库连不上/, '失败码必须原样上屏')
  assert.match(allText(element.children[1]), /status-failed/, '横幅必须在标题下方（不是长页面最底部）')
  assert.ok(!/只读降级模式/.test(allText(element)), '宿主在时不许说"宿主半边还没提供"')
  driver.dispose()

  const act = mountSection()
  const actPanel = Object.assign(makeStubPanel(), { backup: async () => { throw new Error('backup-failed：远端拒绝（非快进）') } })
  const second = createDriver(act.react, act.component, Object.assign({}, act.registration.inject(), { panel: actPanel }))
  second.flush(); await tick()
  let next = await clickAndSettle(second, second.flush(), '备份（覆盖式）')   // 第一次只出计划
  next = await clickAndSettle(second, next, '备份（覆盖式）')                 // 第二次才执行
  assert.match(allText(next.children[1]), /backup-failed/, '动作失败也要在标题下方，不许静默')
  second.dispose()
})
