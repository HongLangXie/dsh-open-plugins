/**
 * preface 的行为测试。
 *
 * 假 ctx 必须模拟 Cordis 的 inject 规则：**取未声明的服务要炸**，
 * 否则单测全绿、真机第一次调用才崩（docs/设计/插件规范.md 第五节）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply, inject, name } from '../index.js'
import {
  createInstructionsReader,
  createSectionText,
  isDelegated,
  normalizeText,
} from '../src/instructions.js'
import {
  DEFAULT_MAX_CHARS,
  DEFAULT_ORDER,
  SECTION_NAME,
  normalizeSettings,
  resolveInstructionsFile,
} from '../src/settings.js'

/** 一个保证不存在的路径：让 reader 走 ENOENT 兜底，测试不去碰真实正文。 */
function missingFile() {
  return path.join(os.tmpdir(), `preface-test-${Date.now()}-${Math.random().toString(16).slice(2)}.md`)
}

function makeCtx() {
  /** @type {object[]} */
  const registered = []
  const base = {
    logger: { info() {}, warn() {} },
    effect(fn) {
      return fn()
    },
    systemPrompt: {
      section(section) {
        registered.push(section)
        return () => {}
      },
    },
  }
  const ctx = new Proxy(base, {
    get(target, key) {
      if (key in target) return target[key]
      throw new Error(`假 ctx 被取用了未声明的服务：${String(key)}（应当先声明 inject）`)
    },
  })
  return { ctx, registered }
}

test('元数据：名字与依赖', () => {
  assert.equal(name, 'preface')
  assert.deepEqual(inject, ['systemPrompt'])
})

test('默认配置', () => {
  const settings = normalizeSettings({}, { DSH_HOME: 'C:\\dsh-home' })
  assert.equal(settings.enabled, true)
  assert.equal(settings.order, DEFAULT_ORDER)
  assert.equal(settings.maxChars, DEFAULT_MAX_CHARS)
  assert.equal(settings.skipSubagents, true)
  assert.equal(settings.instructionsFile, path.join('C:\\dsh-home', 'preface', 'instructions.md'))
})

test('配置覆盖：order / maxChars / skipSubagents / 正文路径', () => {
  const settings = normalizeSettings(
    { order: -5, maxChars: 120, skipSubagents: false, instructionsFile: 'relative/here.md', enabled: true },
    { DSH_HOME: 'C:\\dsh-home' },
  )
  assert.equal(settings.order, -5)
  assert.equal(settings.maxChars, 120)
  assert.equal(settings.skipSubagents, false)
  assert.equal(settings.instructionsFile, path.resolve('relative/here.md'))
})

test('非法数字回落到默认值，enabled:false 生效', () => {
  const settings = normalizeSettings({ order: Number.NaN, maxChars: -3, enabled: false })
  assert.equal(settings.order, DEFAULT_ORDER)
  assert.equal(settings.maxChars, DEFAULT_MAX_CHARS)
  assert.equal(settings.enabled, false)
})

test('正文默认落在 $DSH_HOME 下；没给 DSH_HOME 时回落到 ~/.dsh', () => {
  const withHome = resolveInstructionsFile(undefined, { DSH_HOME: 'D:\\x' })
  assert.equal(withHome, path.join('D:\\x', 'preface', 'instructions.md'))
  const fallback = resolveInstructionsFile(undefined, {})
  assert.match(fallback, /[\\/]\.dsh[\\/]preface[\\/]instructions\.md$/)
})

test('isDelegated：origin=subagent 与 delegationDepth>0 都算，顶层不算', () => {
  assert.equal(isDelegated({ session: { header: { origin: 'subagent' } } }), true)
  assert.equal(isDelegated({ session: { header: { delegationDepth: 1 } } }), true)
  assert.equal(isDelegated({ session: { header: { delegationDepth: 0 } } }), false)
  assert.equal(isDelegated({ session: { header: {} } }), false)
  assert.equal(isDelegated({ header: { delegationDepth: 2 } }), true)
  assert.equal(isDelegated(undefined), false)
})

test('normalizeText：去 BOM、CRLF→LF、去首尾空白', () => {
  assert.equal(normalizeText('\uFEFF  a\r\nb  \r\n'), 'a\nb')
})

test('normalizeText：空内容返回空串（= 使用者主动关掉这一段）', () => {
  assert.equal(normalizeText(''), '')
  assert.equal(normalizeText('   \n\t '), '')
  assert.equal(normalizeText(undefined), '')
})

test('normalizeText：超长截断并留说明', () => {
  const out = normalizeText('x'.repeat(50), 10, '/tmp/a.md')
  assert.equal(out.startsWith('x'.repeat(10)), true)
  assert.match(out, /已截断/)
  assert.match(out, /\/tmp\/a\.md/)
})

test('reader：文件不存在时用内置正文（插件不能"装上了但什么都没发生"）', () => {
  const read = createInstructionsReader({ file: missingFile(), maxChars: 8000 })
  const text = read()
  assert.match(text, /常设指令/)
  assert.match(text, /先拆后做/)
})

test('reader：文件存在时用文件内容，且 mtime/size 未变不重读', () => {
  let reads = 0
  const io = {
    statSync: () => ({ mtimeMs: 111, size: 7 }),
    readFileSync: () => {
      reads += 1
      return '文件正文'
    },
  }
  const read = createInstructionsReader({ file: 'X:\\a.md', maxChars: 8000, io })
  assert.equal(read(), '文件正文')
  assert.equal(read(), '文件正文')
  assert.equal(read(), '文件正文')
  assert.equal(reads, 1, '内容没变时只应读盘一次')
})

test('reader：文件变了就重读', () => {
  let mtimeMs = 1
  const io = {
    statSync: () => ({ mtimeMs, size: 2 }),
    readFileSync: () => `v${mtimeMs}`,
  }
  const read = createInstructionsReader({ file: 'X:\\a.md', maxChars: 8000, io })
  assert.equal(read(), 'v1')
  mtimeMs = 2
  assert.equal(read(), 'v2')
})

test('reader：读盘抛非 ENOENT 时不死，回落内置正文', () => {
  const io = {
    statSync: () => ({ mtimeMs: 1, size: 1 }),
    readFileSync: () => {
      throw Object.assign(new Error('拒绝访问'), { code: 'EACCES' })
    },
  }
  const read = createInstructionsReader({ file: 'X:\\a.md', maxChars: 8000, io })
  assert.match(read(), /常设指令/)
})

test('reader：空文件 = 关掉这一段，不用内置正文顶替', () => {
  const io = {
    statSync: () => ({ mtimeMs: 1, size: 0 }),
    readFileSync: () => '   \n  ',
  }
  const read = createInstructionsReader({ file: 'X:\\a.md', maxChars: 8000, io })
  assert.equal(read(), '')
})

test('sectionText：顶层 agent 拿到正文，子智能体拿到空串', () => {
  const text = createSectionText({ settings: { skipSubagents: true }, read: () => '正文' })
  assert.equal(text({ agent: { session: { header: { delegationDepth: 0 } } } }), '正文')
  assert.equal(text({ agent: { session: { header: { delegationDepth: 1 } } } }), '')
  assert.equal(text({ agent: { session: { header: { origin: 'subagent' } } } }), '')
})

test('sectionText：skipSubagents:false 时子智能体也拿', () => {
  const text = createSectionText({ settings: { skipSubagents: false }, read: () => '正文' })
  assert.equal(text({ agent: { session: { header: { delegationDepth: 1 } } } }), '正文')
})

test('sectionText：read 抛异常时返回空串，绝不冒泡到组装', () => {
  const text = createSectionText({
    settings: { skipSubagents: true },
    read: () => {
      throw new Error('boom')
    },
  })
  assert.equal(text({ agent: {} }), '')
})

test('apply：注册一个系统提示词段（order / interpolate / text 是函数）', () => {
  const { ctx, registered } = makeCtx()
  // 开关文件：只打开 session-on。默认关的会话拿到的正文里不该有并行段。
  const modesFile = path.join(os.tmpdir(), `preface-modes-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
  fs.mkdirSync(path.dirname(modesFile), { recursive: true })
  fs.writeFileSync(modesFile, JSON.stringify({ version: 1, sessions: { 'session-on': { on: true, at: 1 } } }), 'utf8')

  apply(ctx, { instructionsFile: missingFile(), modesFile })
  assert.equal(registered.length, 1)
  const [section] = registered
  assert.equal(section.name, SECTION_NAME)
  assert.equal(section.order, DEFAULT_ORDER)
  assert.equal(section.interpolate, false, '正文不许被当成模板插值')
  assert.equal(typeof section.text, 'function')

  // 开着的会话：并行段在，标记不在。
  const on = section.text({ agent: { session: { id: 'session-on', header: {} } } })
  assert.match(on, /先拆后做/)
  assert.doesNotMatch(on, /delegation:/)

  // 关着的会话（默认）：并行段消失，标记之外的正文仍在。
  const off = section.text({ agent: { session: { id: 'session-off', header: {} } } })
  assert.doesNotMatch(off, /先拆后做/)
  assert.doesNotMatch(off, /一次派够/)
  assert.match(off, /报数字不报形容词|少起子进程|直接做/, '标记之外的要求一个字都不能少')
})

test('apply：enabled:false 时什么都不注册', () => {
  const { ctx, registered } = makeCtx()
  apply(ctx, { enabled: false })
  assert.equal(registered.length, 0)
})

test('apply：宿主缺少 systemPrompt.section() 时只告警不抛', () => {
  const warnings = []
  const ctx = new Proxy(
    {
      logger: { info() {}, warn: (line) => warnings.push(line) },
      effect: (fn) => fn(),
      systemPrompt: {},
    },
    {
      get(target, key) {
        if (key in target) return target[key]
        throw new Error(`未声明服务：${String(key)}`)
      },
    },
  )
  assert.doesNotThrow(() => apply(ctx, { instructionsFile: missingFile() }))
  assert.equal(warnings.length, 1)
})
