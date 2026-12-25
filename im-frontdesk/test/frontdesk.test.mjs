/**
 * Tests for dsh-plugin-im-frontdesk.
 *
 * Run from this directory:  node --test test/*.test.mjs
 *
 * The plugin produces text for the system prompt of every request, so the
 * tests focus on the two promises that matter: "correct text for IM sessions
 * only" and "never throws, whatever the context or the filesystem does".
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply, inject, name } from '../index.js'
import { isDelegated, isImSession } from '../src/detect.js'
import {
  BUILTIN_INSTRUCTIONS,
  createInstructionsReader,
  createSectionText,
  normalizeText,
} from '../src/instructions.js'
import { DEFAULT_MAX_CHARS, DEFAULT_ORDER, SECTION_NAME, normalizeSettings } from '../src/settings.js'

/** A context shaped like the one the host passes to `section.text()`. */
const imContext = (id = 'im:feishu:chat-1') => ({ agent: { session: { header: { id } } } })
const webContext = (id = 'web:local:abc') => ({ agent: { session: { header: { id } } } })

/** Run `apply` against a fake host and return the registered section. */
function mount(config = {}) {
  const sections = []
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    systemPrompt: {
      section(options) {
        sections.push(options)
        return { dispose() {} }
      },
    },
    // The host always has `ctx.on`; `apply` also wires the hard gate through it.
    on() {
      return () => {}
    },
    effect(factory) {
      return factory()
    },
  }
  apply(ctx, config)
  return { ctx, sections, section: sections[0] ?? null }
}

/** Windows 上临时目录可能刚写完还被占用，rm 会抛 EPERM；重试几次再放弃。 */
async function rmWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  // 最后一次仍失败就吞掉：清理失败不该让用例红（临时目录由系统回收）
}

/** Create a temp dir removed when the test ends. */
function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'im-frontdesk-'))
  t.after(() => rmWithRetry(dir))
  return dir
}

test('入口导出：name / inject / 段落名字稳定', () => {
  assert.equal(name, 'im-frontdesk')
  assert.deepEqual(inject, ['systemPrompt'])
  assert.equal(SECTION_NAME, 'im-frontdesk:instructions')
})

test('IM 会话：返回正文文件内容', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'instructions.md')
  writeFileSync(file, '# 自定义前台词\n\n只回一句。')
  const { section } = mount({ instructionsFile: file })
  assert.equal(section.text(imContext()), '# 自定义前台词\n\n只回一句。')
})

test('非 IM 会话：返回空串', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'instructions.md')
  writeFileSync(file, '不该出现')
  const { section } = mount({ instructionsFile: file })
  assert.equal(section.text(webContext()), '')
})

test('子智能体（origin=subagent）即使会话 id 是 im: 也返回空串', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'instructions.md')
  writeFileSync(file, '不该出现')
  const { section } = mount({ instructionsFile: file })
  const context = { agent: { session: { header: { id: 'im:feishu:chat-1', origin: 'subagent' } } } }
  assert.equal(section.text(context), '')
})

test('子智能体（delegationDepth>0）即使会话 id 是 im: 也返回空串', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'instructions.md')
  writeFileSync(file, '不该出现')
  const { section } = mount({ instructionsFile: file })
  const context = { agent: { session: { header: { id: 'im:feishu:chat-1', delegationDepth: 2 } } } }
  assert.equal(section.text(context), '')
})

test('context 缺失或畸形：一律空串且不抛', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'instructions.md')
  writeFileSync(file, '不该出现')
  const { section } = mount({ instructionsFile: file })

  const hostile = {
    get agent() {
      throw new Error('boom')
    },
  }
  const cases = [undefined, null, {}, [], 0, 'im:feishu:chat-1', true, { agent: null }, { agent: 5 }, { agent: { session: null } }, hostile]
  for (const context of cases) {
    assert.equal(section.text(context), '', `context=${String(context)} 应当返回空串`)
  }
})

test('正文文件不存在：退回内置兜底正文', (t) => {
  const dir = tempDir(t)
  const { section } = mount({ instructionsFile: path.join(dir, 'not-created.md') })
  const text = section.text(imContext())
  assert.equal(text, BUILTIN_INSTRUCTIONS)
  assert.match(text, /IM 前台工作方式/)
  assert.match(text, /派子智能体|subagent/)
})

test('正文超长：按 maxChars 截断并留一行说明', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'instructions.md')
  writeFileSync(file, 'x'.repeat(500))
  const { section } = mount({ instructionsFile: file, maxChars: 20 })
  const text = section.text(imContext())
  assert.ok(text.startsWith('x'.repeat(20)))
  assert.match(text, /已截断/)
  assert.equal(text.slice(0, 20), 'x'.repeat(20))
})

test('mtime 缓存命中：文件没变不重读，mtime 变了才重读', () => {
  let reads = 0
  let mtime = 1000
  let body = 'first'
  const io = {
    statSync: () => ({ mtimeMs: mtime, size: body.length }),
    readFileSync: () => {
      reads += 1
      return body
    },
  }
  const read = createInstructionsReader({ file: 'mem.md', maxChars: 6000, io })

  assert.equal(read(), 'first')
  assert.equal(reads, 1)
  assert.equal(read(), 'first')
  assert.equal(reads, 1, '第二次应当命中缓存，不再读文件')

  body = 'forth' // 同长度、同 mtime：仍应命中缓存
  assert.equal(read(), 'first')
  assert.equal(reads, 1)

  mtime = 2000 // mtime 变了：重读
  assert.equal(read(), 'forth')
  assert.equal(reads, 2)
})

test('读取失败但已有缓存：沿用上一版内容，不抛', () => {
  let fail = false
  const io = {
    statSync() {
      if (fail) {
        const error = new Error('EACCES: permission denied')
        error.code = 'EACCES'
        throw error
      }
      return { mtimeMs: 1, size: 3 }
    },
    readFileSync: () => 'abc',
  }
  const read = createInstructionsReader({ file: 'mem.md', maxChars: 6000, io })
  assert.equal(read(), 'abc')
  fail = true
  assert.equal(read(), 'abc')
})

test('配置默认值：enabled=true / order=20 / maxChars=6000 / 正文在 DSH_HOME 下', () => {
  const home = path.join(os.tmpdir(), 'im-frontdesk-dsh-home')
  const settings = normalizeSettings({}, { DSH_HOME: home })
  assert.equal(settings.enabled, true)
  assert.equal(settings.order, DEFAULT_ORDER)
  assert.equal(settings.maxChars, DEFAULT_MAX_CHARS)
  assert.equal(settings.instructionsFile, path.join(home, 'im-frontdesk', 'instructions.md'))

  const noEnv = normalizeSettings({}, {})
  assert.equal(noEnv.instructionsFile, path.join(os.homedir(), '.dsh', 'im-frontdesk', 'instructions.md'))
})

test('配置非法值：回退默认值，不抛', () => {
  const home = path.join(os.tmpdir(), 'im-frontdesk-dsh-home')
  const settings = normalizeSettings(
    { enabled: false, order: 'latest', maxChars: -3, instructionsFile: 42 },
    { DSH_HOME: home },
  )
  assert.equal(settings.enabled, false)
  assert.equal(settings.order, DEFAULT_ORDER)
  assert.equal(settings.maxChars, DEFAULT_MAX_CHARS)
  assert.equal(settings.instructionsFile, path.join(home, 'im-frontdesk', 'instructions.md'))

  for (const junk of [null, 'nope', [], 7]) {
    const fallback = normalizeSettings(junk, { DSH_HOME: home })
    assert.equal(fallback.order, DEFAULT_ORDER)
    assert.equal(fallback.maxChars, DEFAULT_MAX_CHARS)
  }
})

test('段落注册参数：interpolate=false、order 可配、name 唯一', (t) => {
  const dir = tempDir(t)
  const file = path.join(dir, 'instructions.md')

  const defaults = mount({ instructionsFile: file })
  assert.equal(defaults.section.name, SECTION_NAME)
  assert.equal(defaults.section.order, DEFAULT_ORDER)
  assert.equal(defaults.section.interpolate, false)
  assert.equal(typeof defaults.section.text, 'function')

  const custom = mount({ instructionsFile: file, order: 35 })
  assert.equal(custom.section.order, 35)
})

test('enabled=false：不注册任何段落', () => {
  const { sections, section } = mount({ enabled: false })
  assert.equal(section, null)
  assert.equal(sections.length, 0)
})

test('normalizeText：去 BOM、CRLF→LF、trim、空正文返回空串', () => {
  assert.equal(normalizeText('\ufeffa\r\nb\r\n', 100), 'a\nb')
  assert.equal(normalizeText('  \r\n\r\n  ', 100), '')
  assert.equal(normalizeText(undefined, 100), '')
  assert.equal(normalizeText('abc', 0), 'abc')
})

test('detect：isImSession / isDelegated 只读上下文、不抛', () => {
  assert.equal(isImSession(imContext()), true)
  assert.equal(isImSession({ agent: { session: { id: 'im:wecom:9' } } }), true)
  assert.equal(isImSession(webContext()), false)
  assert.equal(isImSession(undefined), false)
  assert.equal(isImSession({}), false)
  assert.equal(isImSession('im:feishu:1'), false)

  assert.equal(isDelegated(imContext()), false)
  assert.equal(isDelegated({ agent: { session: { header: { origin: 'subagent' } } } }), true)
  assert.equal(isDelegated({ agent: { session: { header: { delegationDepth: 1 } } } }), true)
  assert.equal(isDelegated({ agent: { session: { header: { delegationDepth: 0 } } } }), false)
  assert.equal(isDelegated(null), false)
  assert.equal(isDelegated(7), false)
})

test('createSectionText：判据顺序不影响结果（先子智能体，后 IM）', () => {
  let reads = 0
  const text = createSectionText({
    settings: { maxChars: 100 },
    read: () => {
      reads += 1
      return 'BODY'
    },
  })
  assert.equal(text(webContext()), '')
  assert.equal(reads, 0)
  assert.equal(text({ agent: { session: { header: { id: 'im:x', origin: 'subagent' } } } }), '')
  assert.equal(reads, 0)
  assert.equal(text(imContext()), 'BODY')
  assert.equal(reads, 1)
})
