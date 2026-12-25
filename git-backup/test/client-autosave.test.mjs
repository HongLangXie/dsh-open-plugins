/**
 * 设置页"自动保存"的回归测试（2026-10-20 真机事故：配置写了却没保存）。
 *
 * 现象：使用者在设置页打了字，字在屏幕上也看得到，但**一个字节都没存**；退出再进来整页是空的。
 * 三条叠加的时序问题（详见 `docs/设计/远程备份插件.md` 第九节）：
 *   ① 读状态期间（要连远端，可能好几秒）打的字进不了表单 —— 因为表单还是 `null`；
 *   ② 状态一到就把用户输入整份覆盖；
 *   ③ 覆盖后顺手把 `dirty` 清零，于是 600ms 去抖到点时"没东西要存"，保存被静默跳过。
 *
 * 这里钉住七条行为：打字不被冲掉、只发改过的字段、卸载时补发、保存结果必须上屏、
 * 显式「保存」键立刻写入、"当前生效的配置"摘要只认宿主 status、以及**双层信封也必须能回填**。
 * 桩都在 `support-client.mjs` 里。跑法：`node --test plugins/git-backup/test/client-autosave.test.mjs`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { allText, createDriver, findAll, findButton, findInput, makeStubPanel, makeStubService, mountSection, tick } from './support-client.mjs'

/** 把 panel.status() 挂住，模拟"读状态还在路上"。 */
function gateStatus(panel) {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const realStatus = panel.status
  panel.status = () => gate.then(() => realStatus())
  return () => release()
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 本页勾选框不止一个（会话正文 / 凭据文件 / 自动备份…），靠标签文本定位那一行里的 checkbox 本体。 */
function checkboxByLabel(element, text) {
  const rows = findAll(element, (el) => el.$$element && Array.isArray(el.children)
    && el.children.some((child) => child && child.$$element && Array.isArray(child.children) && child.children.includes(text)))
  for (const row of rows) {
    const box = findAll(row, (el) => el.$$element && el.type === 'input' && el.props.type === 'checkbox')[0]
    if (box) return box
  }
  return undefined
}

test('状态还没回来就打字：到达的状态不许冲掉刚打的字，而且真的存下去', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  const release = gateStatus(panel)
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  const element = driver.flush()
  const branchInput = findInput(element, (p) => p.placeholder === 'main')
  assert.ok(branchInput, '读状态期间也要有分支输入框（用户可能马上就打字）')
  branchInput.props.onChange({ target: { value: 'master' } })
  assert.equal(
    findInput(driver.flush(), (p) => p.placeholder === 'main').props.value, 'master',
    '刚打的字必须立刻出现在框里（否则用户以为打不进去）',
  )

  release()
  await tick()
  await tick()
  const afterLoad = driver.flush()
  assert.equal(
    findInput(afterLoad, (p) => p.placeholder === 'main').props.value, 'master',
    '状态到达后不许把用户刚打的字换回服务端的旧值',
  )

  await wait(700)
  const saved = panel.calls.filter((c) => c[0] === 'saveConfig').at(-1)
  assert.ok(saved, '改过配置就必须真的送到宿主')
  assert.equal(saved[1].branch, 'master', '分支名必须存下去（"写了没保存"就是这一条坏的）')
  driver.dispose()
})

test('读状态期间打字：只发改过的字段，不许拿空表单的默认值整份覆盖盘上配置', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  const release = gateStatus(panel)
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  const element = driver.flush()
  findInput(element, (p) => p.placeholder === 'main').props.onChange({ target: { value: 'master' } })
  await wait(700)   // 去抖到点，此时状态还没回来

  const saved = panel.calls.filter((c) => c[0] === 'saveConfig').at(-1)
  assert.ok(saved, '去抖到点就该发出去，不许等状态')
  assert.deepEqual(
    Object.keys(saved[1]), ['branch'],
    '状态没回来时只发改过的字段（整份发 = 用默认值把仓库地址/开关冲掉）',
  )
  release()
  await tick()
  driver.dispose()
})

test('还没到 600ms 去抖就离开页面：卸载时补发一次，不许把刚改的配置丢掉', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  driver.flush()
  await tick()
  findInput(driver.flush(), (p) => p.placeholder === 'main').props.onChange({ target: { value: 'release-2026' } })
  driver.dispose()   // 立刻卸载：去抖计时器还没到点

  const saved = panel.calls.filter((c) => c[0] === 'saveConfig').at(-1)
  assert.ok(saved, '卸载时必须补发一次保存')
  assert.equal(saved[1].branch, 'release-2026', '刚改的分支名必须存下来')
})

test('保存结果必须上屏：宿主说"还没配置好"时不许静默显示成成功', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  panel.saveConfig = async (config) => {
    panel.calls.push(['saveConfig', config])
    return { message: '已保存。还没配置好：缺 分支名（branch）。' }
  }
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  driver.flush()
  await tick()
  findInput(driver.flush(), (p) => p.placeholder === 'main').props.onChange({ target: { value: '' } })
  await wait(700)
  await tick()
  assert.match(allText(driver.flush()), /还没配置好：缺 分支名/, '宿主回来的提醒必须原样显示')
  driver.dispose()
})

test('点「保存」立刻写入：不等 600ms 去抖，而且页面上出现「已保存」', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  driver.flush()
  await tick()
  await tick()
  const saveButton = findButton(driver.flush(), '保存')
  assert.ok(saveButton, '设置页必须有一个显式的「保存」按钮（使用者的心智模型就是要有这个键）')
  saveButton.props.onClick()
  await tick()   // 只让微任务跑完，**不等 700ms**：保存键的意义就是立刻写入
  const saved = panel.calls.filter((c) => c[0] === 'saveConfig').at(-1)
  assert.ok(saved, '点「保存」必须立刻送给宿主，不许等自动保存')
  assert.equal(saved[1].branch, 'main', '存下去的应当是刚从宿主读回来的配置')
  assert.match(allText(driver.flush()), /已保存/, '保存成功后页面上必须有「已保存」，否则用户不知道存住了')
  driver.dispose()
})

test('「当前生效的配置」只认宿主 status：未配置要说清缺什么，配置好就说已配置', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()

  panel.status = async () => ({
    repo: '', branch: '', tokenSet: false, configured: false,
    configMessage: '还没配置好：缺 分支名（branch）。', auto: panel.auto,
  })
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))
  driver.flush()
  await tick()
  await tick()
  const text = allText(driver.flush())
  assert.match(text, /未配置/, '宿主说没配置好，页面上必须看得见')
  assert.match(text, /缺 分支名/, '缺什么必须原样写出来（不许只说一句"未配置"就完事）')
  driver.dispose()

  panel.status = async () => ({
    repo: 'git+https://gitee.com/you/dsh-backup.git', branch: 'main', tokenSet: true,
    configured: true, auto: panel.auto,
  })
  const driver2 = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))
  driver2.flush()
  await tick()
  await tick()
  assert.match(allText(driver2.flush()), /已配置/, '配置好了也要在页面上说「已配置」')
  driver2.dispose()
})

test('双层信封（网关一层 + 宿主自己一层）也必须回填：刷新页面就能看到配置，不用重启 DSH', async () => {
  // 2026-10-20 真机抓包：宿主 src/panel.js 的方法自己返回了一层 {ok,value}，网关又包一层，
  // 响应体成了 {"result":{"ok":true,"value":{"ok":true,"value":{…}}}}。客户端只剥一层 → 表单拿到内层信封
  // → s.repo === undefined → 输入框永远空（真机反馈：退出再进入后设置内容全部丢失）。
  // 所以这里让**宿主半边**回双层信封，走真实面板的 unwrap，钉住"两层都剥"。
  const service = makeStubService()
  service.status = async () => ({
    ok: true,
    value: {
      ok: true,
      value: {
        repo: 'https://gitee.com/x/h.git', branch: 'master', tokenSet: true, configured: true,
        includeCredentials: true,
        auto: { enabled: true, intervalMinutes: 60, daily: true, mode: 'rolling', skipUnchanged: true },
      },
    },
  })
  const { registration, component, react } = mountSection({ ctx: { remote: service } })
  const driver = createDriver(react, component, registration.inject())
  driver.flush()
  await tick()
  await tick()
  const element = driver.flush()
  assert.equal(
    findInput(element, (p) => p.placeholder === 'https://gitee.com/you/dsh-backup.git').props.value,
    'https://gitee.com/x/h.git',
    '仓库地址必须从双层信封里回填（否则输入框永远是空的）',
  )
  assert.equal(
    findInput(element, (p) => p.placeholder === 'main').props.value, 'master',
    '分支名也必须从双层信封里回填',
  )
  assert.match(allText(element), /已配置/, '配置好了就要在「当前生效」那一行说「已配置」')
  // includeCredentials 走同一个回填：宿主说 true，界面上那一格就必须是勾上的
  const credentialsBox = checkboxByLabel(element, '包含凭据文件')
  assert.ok(credentialsBox, '设置页必须有「包含凭据文件」勾选项')
  assert.equal(credentialsBox.props.checked, true, '状态里 includeCredentials: true 必须回填成勾上（不许永远显示默认的 false）')
  driver.dispose()
})

test('凭据开关：默认不勾；勾上后存成 includeCredentials，且不再发已删除的 allowPublicRepo', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()   // 宿主默认：includeCredentials === false
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  driver.flush()
  await tick()
  await tick()
  let element = driver.flush()

  const box = checkboxByLabel(element, '包含凭据文件')
  assert.ok(box, '设置页必须有「包含凭据文件」勾选项')
  assert.equal(box.props.checked, false, '默认必须是**不勾**（明文密钥默认不许进 git 历史）')
  // 风险要写在标签旁边，不能只靠"默认是关的"让人不知道为什么别打开
  assert.match(allText(element), /明文/, '说明里必须写明凭据文件是**明文**密钥')
  assert.match(allText(element), /git 历史/, '说明里必须写明打开后会进 git 历史')

  box.props.onChange({ target: { checked: true } })
  await tick()
  element = driver.flush()
  assert.equal(checkboxByLabel(element, '包含凭据文件').props.checked, true, '勾上之后界面上要立刻显示成勾上')

  // 用显式的「保存」键写入，不去等 600ms 去抖
  findButton(element, '保存').props.onClick()
  await tick()
  const saved = panel.calls.filter((c) => c[0] === 'saveConfig').at(-1)
  assert.ok(saved, '勾选后点「保存」必须真的送给宿主')
  assert.equal(saved[1].includeCredentials, true, '勾上后必须存成 true（默认 false 的那一侧不许被顶掉）')
  assert.ok(!Object.hasOwn(saved[1], 'allowPublicRepo'), '允许公开仓库那个字段已经从设置里删了，不许再发出去')
  driver.dispose()
})

test('webview 开关：状态说 true 就勾上，且与凭据开关互不影响（两个独立项）', async () => {
  const { registration, component, react } = mountSection()
  const panel = makeStubPanel()
  const base = panel.status
  panel.status = async () => Object.assign({}, await base(), { includeWebview: true })
  const driver = createDriver(react, component, Object.assign({}, registration.inject(), { panel }))

  driver.flush()
  await tick()
  await tick()
  const element = driver.flush()

  const box = checkboxByLabel(element, '包含 webview 数据')
  assert.ok(box, '设置页必须有「包含 webview 数据」勾选项')
  assert.equal(box.props.checked, true, '宿主说 includeWebview: true，界面就必须勾上（不许永远显示默认的 false）')
  // 风险要写在标签旁边：它是明文 cookie，只该推私有仓库
  assert.match(allText(element), /cookie/, '说明里必须写明里面是明文会话 cookie')
  assert.match(allText(element), /私有仓库/, '说明里必须写明只该推私有仓库')
  // 两个开关是两个独立项：webview 打开不许把凭据也带成勾上
  assert.equal(checkboxByLabel(element, '包含凭据文件').props.checked, false, 'webview 开关不许影响凭据开关')
  driver.dispose()
})
