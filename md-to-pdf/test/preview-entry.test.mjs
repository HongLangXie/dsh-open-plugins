/**
 * `client.js` — the "转成 PDF" button that lives in the **file preview header**.
 *
 * That header belongs to `dsh-better-sidebar`, whose public API has no way to add
 * a control to someone else's preview header, so the button is mounted into the
 * header DOM directly. That makes two things worth pinning down without a browser:
 *
 *   1. it finds the header through the two facts it relies on (native tab host +
 *      `editorPathInput` whose `title` is the absolute path) and only for `.md`;
 *   2. a click converts exactly that path — not "some file that was open once".
 *
 * Run: node --test test/preview-entry.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { REMOTE_NAMESPACE } from '../src/remote.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const SOURCE = await readFile(path.join(pluginDir, 'client.js'), 'utf8')

// ---------- a DOM just large enough for the installer ----------
function makeElement(tag) {
  const node = {
    tagName: tag, type: '', textContent: '', title: '', disabled: false,
    style: { cssText: '', marginTop: '' }, children: [], listeners: {}, attributes: {}, parentNode: null,
    appendChild(child) { this.children.push(child); child.parentNode = this; return child },
    remove() { const parent = this.parentNode; if (parent) parent.children = parent.children.filter((item) => item !== this); this.parentNode = null },
    setAttribute(name, value) { this.attributes[name] = value },
    addEventListener(name, fn) { (this.listeners[name] || (this.listeners[name] = [])).push(fn) },
    click() { for (const fn of this.listeners.click || []) fn() },
    querySelector(selector) {
      if (selector === '[data-md-to-pdf]') return this.children.find((child) => child.attributes['data-md-to-pdf'] === '1') || null
      return null
    },
  }
  return node
}

function makeDocument(inputs) {
  const body = makeElement('body')
  const created = []
  return {
    body,
    created,
    createElement(tag) { const node = makeElement(tag); created.push(node); return node },
    querySelectorAll(selector) {
      if (selector.includes('editorPathInput')) return inputs
      if (selector === '[data-md-to-pdf]') return created.filter((node) => node.attributes['data-md-to-pdf'] === '1')
      return []
    },
  }
}

class FakeObserver {
  constructor(callback) { this.callback = callback; this.disconnected = false }
  observe() {}
  disconnect() { this.disconnected = true }
}

/** Walk a fake tree and join every text node. */
function textOf(node) {
  const parts = []
  const visit = (current) => {
    if (current === null || current === undefined) return
    if (typeof current.textContent === 'string' && current.textContent !== '') parts.push(current.textContent)
    for (const child of current.children || []) visit(child)
  }
  visit(node)
  return parts.join('｜')
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Boot the client half against a fake page. `files` are the preview headers that
 * exist on screen: one `{ path }` per open tab.
 */
async function boot(options = {}) {
  const headers = []
  const inputs = []
  for (const file of options.files || []) {
    const header = makeElement('div')
    const input = makeElement('input')
    input.title = file.path
    input.closest = (selector) => (String(selector).includes('editorHeader') ? header : null)
    header.appendChild(input)
    headers.push(header)
    inputs.push(input)
  }
  const document = makeDocument(inputs)
  const previous = { document: globalThis.document, MutationObserver: globalThis.MutationObserver }
  globalThis.document = document
  globalThis.MutationObserver = FakeObserver

  const record = { ...RECORD, ...(options.record || {}) }
  const calls = []
  const opened = []
  const service = {
    async convert(request) {
      calls.push(request)
      if (options.throwSync) { const error = new Error('宿主半边还没就绪：服务不可用，这次发不出去。'); error.name = 'Unavailable'; throw error }
      if (options.fail) {
        return {
          ok: false,
          error: {
            code: options.failCode || 'input-missing',
            message: options.failMessage || ('输入文件不存在：' + request.input),
          },
        }
      }
      return { ok: true, value: { ...record, input: request.input } }
    },
  }
  const session = { async openWorkspacePath(request) { opened.push(request); return { ok: true, value: {} } } }

  const loads = []
  const fakeWindow = { __ModuleLoader__: { load: (config) => loads.push(config) } }
  // Zero-require is a design rule for this half (plain DOM, no React): a require
  // call is an assertion failure, not a stub to satisfy.
  const fakeRequire = (name) => { throw new Error(`client.js 不该 require 任何东西，却 require 了 ${name}`) }
  const run = new Function('window', 'require', 'console', SOURCE)
  run(fakeWindow, fakeRequire, { log() {}, warn() {}, error() {} })
  const exportsObject = loads[0].factory(fakeRequire)

  const slots = []
  const disposers = []
  const ctx = {
    effect: (fn) => { const disposer = fn(); if (typeof disposer === 'function') disposers.push(disposer); return () => {} },
    inject: (keys, callback) => {
      if (callback) callback({ remote: { [REMOTE_NAMESPACE]: service, session } })
    },
    // A trap, not an API: this plugin has no settings row any more.
    slots: { inject: (name, fn) => { slots.push({ kind: 'inject', name }); return fn() }, register: (slotOptions) => { slots.push({ kind: 'register', options: slotOptions }); return () => {} } },
    remote: { $mount: async () => async () => {} },
    logger: { info() {} },
  }
  exportsObject.apply(ctx)
  await tick(260) // the installer debounces its first scan by 200ms

  return {
    document, headers, inputs, calls, opened, slots,
    restore() {
      for (const disposer of disposers) disposer()
      globalThis.document = previous.document
      globalThis.MutationObserver = previous.MutationObserver
    },
  }
}

const RECORD = {
  outputPath: 'D:\\docs\\guide.pdf',
  docxPath: null,
  bytes: 497_566,
  pages: 4,
  durationMs: 6_318,
  missingFonts: ['Courier'],
}

test('只在 .md 的预览头部插入按钮，且插在头部那一行里', async () => {
  const page = await boot({ files: [{ path: 'D:\\docs\\guide.md' }, { path: 'D:\\docs\\a.txt' }] })
  try {
    const mdButton = page.headers[0].children.find((child) => child.tagName === 'button')
    assert.ok(mdButton, '.md 的预览头部必须有按钮')
    assert.equal(mdButton.textContent, '转成 PDF')
    const txt = page.headers[1].children.filter((child) => child.tagName === 'button')
    assert.deepEqual(txt, [], '非 markdown 的文件不许出现这个按钮')
  } finally {
    page.restore()
  }
})

test('点按钮 → 把该头部所指文件的**绝对路径**交给宿主（`title` 就是绝对路径）', async () => {
  const page = await boot({ files: [{ path: 'D:\\docs\\notes.md' }] })
  try {
    const button = page.headers[0].children.find((child) => child.tagName === 'button')
    button.click()
    await tick()
    assert.deepEqual(page.calls, [{ input: 'D:\\docs\\notes.md' }])
  } finally {
    page.restore()
  }
})

test('成功卡片：路径、页数/大小/耗时、缺字体；「打开 PDF」「所在目录」走宿主', async () => {
  const page = await boot({ files: [{ path: 'D:\\docs\\guide.md' }], record: RECORD })
  try {
    page.headers[0].children.find((child) => child.tagName === 'button').click()
    await tick()

    const card = page.document.body.children[0]
    assert.ok(card, '转完必须有一张卡片（不是静默）')
    const texts = textOf(card)
    assert.match(texts, /已生成 PDF/)
    assert.match(texts, /guide\.pdf/)
    assert.match(texts, /4 页/)
    assert.match(texts, /6\.3 秒/)
    assert.match(texts, /缺字体：Courier/)

    const buttons = []
    const collect = (node) => { if (node.tagName === 'button') buttons.push(node); for (const child of node.children || []) collect(child) }
    collect(card)
    buttons.find((item) => item.textContent === '打开 PDF').click()
    await tick()
    assert.deepEqual(page.opened[0], { path: 'D:\\docs\\guide.pdf' })
    buttons.find((item) => item.textContent === '所在目录').click()
    await tick()
    assert.deepEqual(page.opened[1], { path: 'D:\\docs\\guide.pdf', action: 'reveal' })
  } finally {
    page.restore()
  }
})

test('失败码照原样上屏（不许静默无反应）', async () => {
  const page = await boot({ files: [{ path: 'D:\\docs\\nope.md' }], fail: true })
  try {
    page.headers[0].children.find((child) => child.tagName === 'button').click()
    await tick()
    const texts = textOf(page.document.body.children[0])
    assert.match(texts, /转换失败/)
    assert.match(texts, /input-missing/)
    assert.match(texts, /nope\.md/)
    assert.doesNotMatch(texts, /缺东西就先装/, '路径问题不许冒充环境问题')
  } finally {
    page.restore()
  }
})

test('缺程序时卡片要教用户怎么装（这就是本插件代替设置页的那段话）', async () => {
  const page = await boot({
    files: [{ path: 'D:\\docs\\a.md' }],
    fail: true,
    failCode: 'python-missing',
    failMessage: '没有找到Python（带 python-docx 的那个）。\n可以这样修（任选一条）：\n  1) 让 dsh 装：把这段报错原样贴给会话',
  })
  try {
    page.headers[0].children.find((child) => child.tagName === 'button').click()
    await tick()
    const texts = textOf(page.document.body.children[0])
    assert.match(texts, /python-missing/)
    assert.match(texts, /让 dsh 装/, '宿主给的修法要原样上屏')
    assert.match(texts, /缺东西就先装/, '还要明说"把上面这段贴给会话"——没有设置页可点了')
  } finally {
    page.restore()
  }
})

test('没有 DOM（纯 Node / 旧宿主）时不安装按钮也不抛错，且一条设置项都不注册', async () => {
  const loads = []
  const fakeWindow = { __ModuleLoader__: { load: (config) => loads.push(config) } }
  const fakeRequire = (name) => { throw new Error(`client.js 不该 require 任何东西，却 require 了 ${name}`) }
  const run = new Function('window', 'require', 'console', SOURCE)
  run(fakeWindow, fakeRequire, { log() {}, warn() {}, error() {} })
  const exportsObject = loads[0].factory(fakeRequire)
  const slots = []
  exportsObject.apply({
    effect: (fn) => { fn() },
    inject: (keys, callback) => { if (callback) callback({ remote: {} }) },
    slots: { inject: (name, fn) => fn(), register: (slotOptions) => { slots.push(slotOptions); return () => {} } },
    remote: { $mount: async () => async () => {} },
    logger: { info() {} },
  })
  assert.deepEqual(slots, [], '设置列表里不许再出现 md-to-pdf（0.1.6 起没有设置页，缺环境由报错自己说清）')
})

test('转换结束后按钮必须回到「转成 PDF」（成功、失败都不许停在转换中）', async () => {
  const ok = await boot({ files: [{ path: 'D:\\docs\\a.md' }] })
  try {
    const button = ok.headers[0].children.find((child) => child.tagName === 'button')
    button.click()
    assert.equal(button.disabled, true)
    assert.equal(button.textContent, '转换中…')
    await tick()
    assert.equal(button.textContent, '转成 PDF', '成功后要恢复')
    assert.equal(button.disabled, false)
  } finally {
    ok.restore()
  }

  const bad = await boot({ files: [{ path: 'D:\\docs\\b.md' }], fail: true })
  try {
    const button = bad.headers[0].children.find((child) => child.tagName === 'button')
    button.click()
    await tick()
    assert.equal(button.textContent, '转成 PDF', '失败后也要恢复')
    assert.equal(button.disabled, false)
  } finally {
    bad.restore()
  }
})

test('宿主半边同步抛错（服务还没就绪）：出错误卡片，按钮照样恢复', async () => {
  const page = await boot({ files: [{ path: 'D:\\docs\\c.md' }], throwSync: true })
  try {
    const button = page.headers[0].children.find((child) => child.tagName === 'button')
    button.click()
    await tick()
    assert.equal(button.textContent, '转成 PDF')
    assert.match(textOf(page.document.body.children[0]), /没有就绪|不可用|无法/)
  } finally {
    page.restore()
  }
})
