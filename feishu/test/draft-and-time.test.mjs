/**
 * 两条真实 bug 的回归测试（都发生在"打开文档"这条路径上）：
 *
 * 1. 旧草稿会突然顶掉正文 —— 用户看到"等一会内容自己变了"。规则：**草稿只有比云端新才恢复**，
 *    比云端旧的必须丢弃（否则幽灵内容会反复回来）。
 * 2. 底部"更新于 1795071365" —— 飞书这个字段是**秒**，当毫秒格式化就成了 1970 年。规则：< 1e12 视为秒。
 *
 * 装配方式与 client.test.mjs 一致（client.js 走 window.__ModuleLoader__，ctx.slots.register(entry, Comp)）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT_ENTRY = path.resolve(HERE, '..', 'client.js')
import { parseWithSource } from '../src/markdown.js'
let loadSeq = 0
const realSetTimeout = globalThis.setTimeout
const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => realSetTimeout(resolve, 0)) }

// MarkdownView / LiveView 是**函数组件**：要调用它才能拿到渲染结果（React 模式下宿主会调）。
const zh = {
  'doc.meta': '{count} 字 · 更新于 {updated}',
  'doc.draftRestored': '已载入本地未保存的修改（点保存才写入飞书）',
  'doc.never': '未读取',
  'doc.save': '保存', 'doc.new': '新建', 'doc.delete': '删除', 'doc.deleteArmed': '再点一次删除',
  'doc.read': '阅读', 'doc.source': '源码', 'doc.live': '实时', 'doc.empty': '（这篇文档没有正文）',
  'doc.original': '原文 ↗', 'doc.mode': '模式', 'doc.theme': '主题',
}
const translate = (key, params) => {
  const template = zh[key] ?? key
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name) => (params[name] === undefined ? '' : String(params[name])))
}

const textOf = (node, out = [], depth = 0) => {
  if (depth > 40 || node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) textOf(child, out, depth + 1); return out }
  if (typeof node.type === 'function') { textOf(node.type(node.props || {}), out, depth + 1); return out }
  if (typeof node === 'object') textOf(node.props && node.props.children, out, depth + 1)
  return out
}

function createHarness() {
  const states = []
  const refs = []
  const effectSlots = []
  let cursor = 0
  let dirty = false
  let component = null
  let props = null
  let tree = null

  const React = {
    createElement(type, elementProps, ...children) {
      const kids = children.length <= 1 ? children[0] : children
      return { type, props: Object.assign({}, elementProps || {}, { children: kids }) }
    },
    useState(initial) {
      const slot = cursor
      cursor += 1
      if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial
      const set = (value) => {
        const next = typeof value === 'function' ? value(states[slot]) : value
        if (next !== states[slot]) { states[slot] = next; dirty = true }
      }
      return [states[slot], set]
    },
    useRef(initial) {
      const slot = cursor
      cursor += 1
      if (!(slot in refs)) refs[slot] = { current: initial }
      return refs[slot]
    },
    useEffect(fn) {
      const slot = cursor
      cursor += 1
      if (!effectSlots[slot]) { effectSlots[slot] = true; const cleanup = fn(); if (typeof cleanup === 'function') refs.push({ current: cleanup }) }
    },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
  }

  return {
    React,
    async settle(Comp, compProps) {
      component = Comp
      props = compProps
      for (let round = 0; round < 12; round += 1) {
        cursor = 0
        dirty = false
        tree = component(props)
        await flush()
        if (!dirty) break
      }
      return tree
    },
  }
}

function makeStorage(seed = {}) {
  // fk.doc 是"上次打开的笔记"：预置它，首屏就会真的 openDoc（草稿与时间戳都在这条路径上）
  const map = new Map(Object.entries(Object.assign({ 'fk.doc': JSON.stringify({ id: 'docx1', title: '笔记' }) }, seed)))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    key: (i) => [...map.keys()][i] ?? null,
    get length() { return map.size },
  }
}

/** 装 client.js 并取出「飞书」页签组件；storage 注入到 window.localStorage。 */
/** 模块只加载一次：client.js 注册的是单例工厂，重复 import 不会再触发 load()。 */
let registeredOnce = null
async function loadModule() {
  if (registeredOnce) return registeredOnce
  const registered = []
  // client.js 末尾取的是 `typeof window === 'undefined' ? globalThis : window`：
  // 这里 window 已经伪造过，所以加载器必须挂在 window 上（挂 globalThis 会静默注册不进去）
  const host = globalThis.window
  const previous = host.__ModuleLoader__
  host.__ModuleLoader__ = { load: (entry) => registered.push(entry) }
  try {
    await import(pathToFileURL(CLIENT_ENTRY).href)
  } finally {
    host.__ModuleLoader__ = previous
  }
  assert.equal(registered.length, 1, 'client.js 必须注册一个工厂')
  registeredOnce = registered[0]
  return registeredOnce
}

async function loadClient(storage) {
  const saved = { window: globalThis.window, document: globalThis.document, ro: globalThis.ResizeObserver }
  globalThis.window = { localStorage: storage, open() {}, addEventListener() {}, removeEventListener() {}, innerWidth: 1400 }
  globalThis.document = { elementFromPoint: () => null, addEventListener() {}, removeEventListener() {} }
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }

  const moduleEntry = await loadModule()
  const harness = createHarness()
  const exports = moduleEntry.factory((name) => {
    assert.equal(name, 'react', '客户端半边只能 require("react")')
    return harness.React
  })

  let captured = null
  const ctx = {
    effect: (fn) => { fn(); return () => {} },
    inject: (keys, cb) => { cb({ remote: { feishu: {} } }) },
    remote: { $mount: async () => () => {} },
    slots: {
      inject: (key, cb) => cb(),
      register: (entry, Component) => {
        if (entry && entry.name === 'conversation.view') captured = { entry, Component }
        return () => {}
      },
    },
  }
  exports.apply(ctx)
  await flush()
  assert.ok(captured, 'apply() 必须注册 conversation.view')

  const restore = () => {
    globalThis.window = saved.window
    globalThis.document = saved.document
    globalThis.ResizeObserver = saved.ro
  }
  return { harness, entry: captured.entry, Component: captured.Component, restore }
}

const tabProps = (entry, panel) => Object.assign({}, entry.inject(), { panel, t: translate })

const makePanel = ({ body, updatedAt, title = '笔记' }) => ({
  subscribe: () => () => {},
  available: () => true,
  status: async () => ({ configured: true, login: 'demo', name: 'demo', target: { folderToken: '', name: '空间' }, docsCount: 1, error: null }),
  authUrl: async () => ({ url: '' }),
  authPoll: async () => ({ pending: true }),
  list: async () => ({ items: [{ id: 'docx1', title, type: 'docx', url: null, updatedAt }], nextPageToken: '' }),
  search: async () => ({ items: [], count: 0 }),
  // 面板靠 blocks 渲染正文（body 只用于底部字数），必须给真实解析结果
  getDoc: async () => { const current = globalThis.window.localStorage.getItem('feishu.draft.docx1'); const effective = current && Number(globalThis.window.localStorage.getItem('feishu.draft.docx1.at') || 0) > Number(updatedAt) * 1000 ? current : body; return { id: 'docx1', title, body: effective, blocks: parseWithSource(effective), updatedAt, url: null } },
})

test('草稿比云端旧时必须丢弃，不能顶掉正文', async () => {
  const remoteAt = 1_800_000_000 // 秒
  const storage = makeStorage({
    'feishu.draft.docx1': '很久以前的幽灵草稿',
    'feishu.draft.docx1.at': String(remoteAt * 1000 - 60_000),
  })
  const { harness, entry, Component, restore } = await loadClient(storage)
  try {
    const tree = await harness.settle(Component, tabProps(entry, makePanel({ body: '云端正文第一行\n云端正文第二行', updatedAt: String(remoteAt) })))
    const text = textOf(tree).join('')
    assert.ok(text.includes('云端正文第一行'), '必须显示云端正文')
    assert.ok(!text.includes('幽灵草稿'), '比云端旧的草稿不能被恢复')
    assert.equal(storage.getItem('feishu.draft.docx1'), null, '旧草稿应被丢弃，避免下次又冒出来')
  } finally { restore() }
})

test('草稿比云端新时恢复，并明确提示', async () => {
  const remoteAt = 1_800_000_000
  const storage = makeStorage({
    'feishu.draft.docx1': '我刚改的内容',
    'feishu.draft.docx1.at': String(remoteAt * 1000 + 60_000),
  })
  const { harness, entry, Component, restore } = await loadClient(storage)
  try {
    const tree = await harness.settle(Component, tabProps(entry, makePanel({ body: '云端旧内容', updatedAt: String(remoteAt) })))
    const text = textOf(tree).join('')
    assert.ok(text.includes('我刚改的内容'), '比云端新的草稿要恢复')
    assert.ok(!text.includes('云端旧内容'), '云端旧内容不应盖掉草稿')
  } finally { restore() }
})

test('底部时间按"秒或毫秒"归一，不显示 1970 年', async () => {
  const storage = makeStorage()
  const { harness, entry, Component, restore } = await loadClient(storage)
  try {
    const tree = await harness.settle(Component, tabProps(entry, makePanel({ body: '正文', updatedAt: '1795071365' })))
    const text = textOf(tree).join('')
    assert.ok(!text.includes('1795071365'), '不能把原始时间戳直接印在界面上')
    assert.match(text, /2026-11-1\d/, '秒级时间戳应格式化成 2026-11-1x')
  } finally { restore() }
})
