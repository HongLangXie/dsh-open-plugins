// replace.js: license gate, work-order text, and the create → rename → prompt sequence.
// Fake sessionController only: no real session is created.
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ALLOWED_LICENSES,
  FORBIDDEN_LICENSES,
  licenseId,
  licenseGate,
  normalizeLicense,
  replacementPrompt,
  startReplacement,
} from '../src/replace.js'
import { fakeCtx, fakeSessionController } from './fake-host.mjs'

const workspace = { workspaceId: 'ws-1', path: 'D:/repo/deep-seek-harness-plug-in', title: '仓库' }

test('licenseId：字符串 / {type} / null 三种输入', () => {
  assert.equal(licenseId('MIT'), 'MIT')
  assert.equal(licenseId('  ISC  '), 'ISC')
  assert.equal(licenseId({ type: 'Apache-2.0' }), 'Apache-2.0')
  assert.equal(licenseId(null), null)
  assert.equal(licenseId(undefined), null)
  assert.equal(licenseId(''), null)
  assert.equal(licenseId({}), null)
  assert.equal(licenseId({ type: 42 }), null)
})

test('licenseGate：宽松许可证放行，传染性许可证拒绝，没声明按保留所有权利', () => {
  for (const license of ['MIT', { type: 'Apache-2.0' }, 'BSD-3-Clause', 'ISC']) {
    const gate = licenseGate(license)
    assert.equal(gate.ok, true, `${license} 应该放行`)
    assert.match(gate.reason, /允许 vendor/)
  }
  for (const license of ['GPL-3.0', 'AGPL-3.0', 'MPL-2.0']) {
    const gate = licenseGate(license)
    assert.equal(gate.ok, false, `${license} 应该拒绝`)
    assert.match(gate.reason, /传染性/)
    assert.match(gate.reason, new RegExp(license.replace('.', '\\.')))
  }
  const missing = licenseGate(null)
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /保留所有权利/)
  const missingText = licenseGate({ type: '   ' })
  assert.equal(missingText.ok, false)
  assert.match(missingText.reason, /保留所有权利/)
})

test('licenseGate：SPDX "OR" 取第一个；白名单外要求人工判断', () => {
  const either = licenseGate('MIT OR Apache-2.0')
  assert.equal(either.ok, true)
  assert.match(either.reason, /MIT/)

  const unknown = licenseGate('WTFPL')
  assert.equal(unknown.ok, false)
  assert.match(unknown.reason, /不在白名单/)
  assert.ok(ALLOWED_LICENSES.includes('0BSD'))
  assert.ok(FORBIDDEN_LICENSES.includes('SSPL-1.0'))
})

test('replacementPrompt：事实齐全，硬约束点明许可证闸门与不许版本豁免', () => {
  const prompt = replacementPrompt({
    name: 'dsh-broken',
    installedVersion: '1.0.0',
    availableVersion: '1.0.0',
    upstream: 'https://www.npmjs.com/package/dsh-broken',
    license: 'MIT',
    broken: ['入口 index.js 不存在'],
    repoPath: 'D:/repo/deep-seek-harness-plug-in',
    silentDays: 30,
  })
  assert.match(prompt, /dsh-broken/)
  assert.match(prompt, /1\.0\.0/)
  assert.match(prompt, /30 天前/)
  assert.match(prompt, /https:\/\/www\.npmjs\.com\/package\/dsh-broken/)
  assert.match(prompt, /入口 index\.js 不存在/)
  assert.match(prompt, /许可证闸门/)
  assert.match(prompt, /MIT/)
  assert.match(prompt, /允许 vendor/)
  assert.match(prompt, /加版本豁免/)
  assert.match(prompt, /OUR-PATCHES\.md/)
  assert.ok(!prompt.includes('不要复制任何代码'), '许可证通过时不该让对方以为不能抄')
})

test('replacementPrompt：GPL 时明确「不要复制任何代码」并交回结论', () => {
  const prompt = replacementPrompt({
    name: 'dsh-gpl',
    upstream: 'https://github.com/someone/dsh-gpl',
    license: 'GPL-3.0',
    broken: ['入口缺失'],
    silentDays: null,
  })
  assert.match(prompt, /许可证闸门/)
  assert.match(prompt, /传染性/)
  assert.match(prompt, /不要复制任何代码/)
  assert.match(prompt, /未通过/)
  assert.match(prompt, /查不到/)
})

test('startReplacement：create 收到 workspaceId，prompt 带非空 requestId 与正确 sessionId', async () => {
  const controller = fakeSessionController()
  const result = await startReplacement({
    ctx: fakeCtx({ sessionController: controller }),
    workspace,
    prompt: '任务正文',
    title: '插件自建填补 dsh-broken 2026-11-12 10:00',
  })

  assert.equal(result.error, undefined)
  assert.equal(result.sessionId, 's1')
  assert.deepEqual(controller.calls.create, [{ workspaceId: 'ws-1' }])
  assert.equal(controller.calls.rename.length, 1)
  assert.equal(controller.calls.rename[0].input.sessionId, 's1')
  assert.equal(controller.calls.rename[0].input.title, '插件自建填补 dsh-broken 2026-11-12 10:00')

  const input = controller.calls.prompt[0].input
  assert.match(input.requestId, /\S+/)
  assert.match(input.requestId, /^guard-check-replace-/)
  assert.equal(input.sessionId, 's1')
  assert.equal(input.mode, 'queue')
  assert.deepEqual(input.content, [{ type: 'text', text: '任务正文' }])
})

test('startReplacement：给了 agentPreset 就一起交给 create', async () => {
  const controller = fakeSessionController()
  await startReplacement({ ctx: fakeCtx({ sessionController: controller }), workspace, prompt: 'x', title: 't', agentPreset: 'guard' })
  assert.deepEqual(controller.calls.create, [{ workspaceId: 'ws-1', agentPreset: 'guard' }])
})

test('startReplacement：create 抛错但错误里带 details.sessionId → 继续投递', async () => {
  const controller = fakeSessionController({
    create() {
      const error = new Error('回包丢了，但会话已经建好')
      error.details = { sessionId: 's-recovered' }
      throw error
    },
  })
  const result = await startReplacement({ ctx: fakeCtx({ sessionController: controller }), workspace, prompt: '任务', title: '标题' })

  assert.equal(result.error, undefined)
  assert.equal(result.sessionId, 's-recovered')
  assert.equal(controller.calls.prompt.length, 1)
  assert.equal(controller.calls.prompt[0].input.sessionId, 's-recovered')
})

test('startReplacement：create 抛错且没有 sessionId → 报建会话失败，不投递', async () => {
  const controller = fakeSessionController({ create() { throw new Error('EACCES') } })
  const result = await startReplacement({ ctx: fakeCtx({ sessionController: controller }), workspace, prompt: '任务', title: '标题' })

  assert.match(result.error, /建会话失败/)
  assert.match(result.error, /EACCES/)
  assert.equal(result.sessionId, undefined)
  assert.equal(controller.calls.prompt.length, 0)
})

test('startReplacement：create 没返回 sessionId → 明确报错', async () => {
  const controller = fakeSessionController({ create: {} })
  const result = await startReplacement({ ctx: fakeCtx({ sessionController: controller }), workspace, prompt: '任务', title: '标题' })
  assert.match(result.error, /没返回 sessionId/)
  assert.equal(controller.calls.prompt.length, 0)
})

test('startReplacement：prompt 抛错 → 返回 error，不假装成功', async () => {
  const controller = fakeSessionController({ prompt() { throw new Error('agent 挂了') } })
  const result = await startReplacement({ ctx: fakeCtx({ sessionController: controller }), workspace, prompt: '任务', title: '标题' })

  assert.equal(result.sessionId, 's1')
  assert.match(result.error, /投递失败/)
  assert.match(result.error, /agent 挂了/)
})

test('startReplacement：宿主没有 sessionController / 没有 prompt → 明确错误', async () => {
  const noService = await startReplacement({ ctx: {}, workspace, prompt: '任务', title: '标题' })
  assert.match(noService.error, /sessionController\.create/)

  const onlyCreate = { async create() { return { sessionId: 's9' } } }
  const noPrompt = await startReplacement({ ctx: fakeCtx({ sessionController: onlyCreate }), workspace, prompt: '任务', title: '标题' })
  assert.equal(noPrompt.sessionId, 's9')
  assert.match(noPrompt.error, /没有 sessionController\.prompt/)
})

test('SPDX 后缀归一：-only / -or-later / + 不影响判断，传染性按家族拒', () => {
  assert.equal(normalizeLicense('AGPL-3.0-only'), 'AGPL-3.0')
  assert.equal(normalizeLicense('GPL-3.0-or-later'), 'GPL-3.0')
  assert.equal(normalizeLicense('MIT+'), 'MIT')
  assert.equal(normalizeLicense('MIT OR Apache-2.0'), 'MIT')

  for (const license of ['AGPL-3.0-only', 'GPL-2.0-or-later', 'LGPL-2.1-only', 'SSPL-1.0', 'MPL-2.0']) {
    const gate = licenseGate(license)
    assert.equal(gate.ok, false, `${license} 不该放行`)
    assert.match(gate.reason, /传染性/)
  }
  // 宽松许可照旧放行
  assert.equal(licenseGate('Apache-2.0').ok, true)
  assert.equal(licenseGate('BSD-3-Clause').ok, true)
  assert.equal(licenseGate('ISC').ok, true)
})
