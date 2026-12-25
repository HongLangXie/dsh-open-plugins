/**
 * Fakes shared by the browser-session tests: a fake Youdao page API, the
 * async-function wrapper the bridge applies, and a fake local bridge.
 *
 * Nothing here touches the network: `fakePageApi()` answers the four personal
 * API endpoints from an in-memory tree, so a generated script really runs.
 */
import { jsonResponse, makeHarness, makeTempHome } from './helpers.mjs'

export const ROOT_ID = 'ROOT-ID-0001'
export const PAGE_COOKIE = 'YNOTE_CSTK=CSTK-TEST-SECRET-9f8e7d; YNOTE_LOGIN=me%40example.com; YNOTE_SESS=SESS-TEST-SECRET-1a2b3c'
export const SECRETS = ['CSTK-TEST-SECRET-9f8e7d', 'SESS-TEST-SECRET-1a2b3c']

/** Content that would break any hand-built string concatenation. */
export const NASTY = [
  "单引号 ' 双引号 \" 反斜杠 \\ 反引号 ` 美元 ${process.exit(1)}",
  '</script><script>alert(1)</script>',
  '换行\n再换行\r\n',
  'emoji 🚀📝',
].join(' | ')

// ------------------------------------------------------------------- the page

export function fakePageApi(options = {}) {
  const nodes = [
    { id: ROOT_ID, name: '根目录', parentId: '', dir: true, body: '' },
    ...(options.nodes ?? []),
  ]
  const calls = []
  const pushes = []
  const byId = (id) => nodes.find((node) => node.id === id) ?? null
  const childrenOf = (id) => nodes.filter((node) => node.parentId === id)
  const entryOf = (node) => ({
    id: node.id,
    name: node.name,
    dir: node.dir,
    modifyTimeForSort: Date.parse('2026-10-01T08:30:00Z'),
  })
  const byPath = (raw) => {
    let parent = nodes[0]
    let current = nodes[0]
    for (const part of String(raw).split('/').filter(Boolean)) {
      current = nodes.find((node) => node.parentId === parent.id && node.name === part) ?? null
      if (!current) return null
      parent = current
    }
    return current
  }

  const fetchImpl = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl), 'https://note.youdao.com')
    const form = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {}
    calls.push({
      url: url.toString(),
      pathname: url.pathname,
      search: url.searchParams,
      method: init.method ?? 'GET',
      form,
    })
    if (typeof options.failWith === 'function') {
      const override = options.failWith(url, init)
      if (override) return override
    }
    if (url.pathname === '/yws/api/personal/file') {
      const node = byPath(url.searchParams.get('path') ?? '/')
      return jsonResponse(200, node ? { fileEntry: entryOf(node) } : {})
    }
    if (url.pathname.startsWith('/yws/api/personal/file/')) {
      const dirId = decodeURIComponent(url.pathname.split('/').pop())
      const children = childrenOf(dirId)
      return jsonResponse(200, { count: children.length, entries: children.map((node) => ({ fileEntry: entryOf(node) })) })
    }
    if (url.pathname === '/yws/api/personal/sync') {
      const syncMethod = url.searchParams.get('method')
      if (syncMethod === 'download') {
        const node = byId(form.fileId)
        if (!node) return jsonResponse(200, JSON.stringify({ success: false, error: 'file not found' }))
        return jsonResponse(200, node.body ?? '')
      }
      if (syncMethod === 'push') {
        pushes.push(form)
        if (options.pushFailure) return jsonResponse(200, JSON.stringify({ success: false, error: options.pushFailure }))
        if (form.req_from === 'create') {
          nodes.push({ id: form.fileId, name: form.name, parentId: form.parentId, dir: false, body: form.bodyString })
        } else {
          const node = byId(form.fileId)
          if (node) node.body = form.bodyString
        }
        return jsonResponse(200, JSON.stringify({ success: true }))
      }
    }
    return jsonResponse(404, 'not found')
  }

  return { fetchImpl, calls, pushes, nodes, rootId: ROOT_ID }
}

/** The script is an **async function body**, exactly as browser_evaluate takes it. */
export function compileScript(script) {
  return new Function('fetch', 'document', 'crypto', `return (async () => {\n${script}\n})()`)
}

export async function runBuilt(built, options = {}) {
  const page = options.page ?? fakePageApi()
  const crypto = options.crypto === undefined ? globalThis.crypto : options.crypto
  return compileScript(built.script)(page.fetchImpl, { cookie: options.cookie ?? PAGE_COOKIE }, crypto)
}

/** A minimal node the read/list tests can target. */
export function sampleNodes() {
  return [
    { id: 'DIR-WORK', name: '工作', parentId: ROOT_ID, dir: true, body: '' },
    { id: 'NOTE-WEEK', name: '周报.md', parentId: 'DIR-WORK', dir: false, body: '# 周报\n\n本周做了什么。' },
    { id: 'NOTE-RICH', name: '富文本.note', parentId: 'DIR-WORK', dir: false, body: '<?xml version="1.0"?><note><p>富文本正文</p></note>' },
    { id: 'NOTE-TOP', name: '随手记.md', parentId: ROOT_ID, dir: false, body: '顶层的笔记' },
  ]
}

export function pageWithSamples(options = {}) {
  return fakePageApi({ nodes: sampleNodes(), ...options })
}

// ------------------------------------------------------------------- the bridge

export function fakeBridge(options = {}) {
  const page = options.page ?? pageWithSamples()
  const document = options.document ?? { cookie: PAGE_COOKIE }
  const calls = []
  const statusBody = options.statusBody ?? {
    ok: true, listening: true, port: 9777, extensionConnected: true, protocolCompatible: true,
  }
  const fetchImpl = async (rawUrl, init = {}) => {
    const url = new URL(String(rawUrl))
    const entry = {
      url: url.toString(),
      pathname: url.pathname,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body ?? '',
    }
    calls.push(entry)
    if (url.pathname === '/api/status') return jsonResponse(options.statusHttp ?? 200, statusBody)
    if (url.pathname !== '/api/command') return jsonResponse(404, { ok: false, error: 'not found' })
    if (typeof options.onCommand === 'function') {
      const custom = await options.onCommand(entry, init)
      if (custom) return custom
    }
    const payload = JSON.parse(entry.body)
    if (payload.command === 'nav') return jsonResponse(200, { ok: true, result: { tabId: 7, value: null } })
    if (payload.command === 'eval') {
      const value = await new Function(
        'fetch', 'document', 'crypto',
        `return ${payload.params.expression}`,
      )(page.fetchImpl, document, globalThis.crypto)
      return jsonResponse(200, { ok: true, result: { tabId: 7, value } })
    }
    return jsonResponse(400, { ok: false, error: `unknown command ${payload.command}` })
  }
  return { fetchImpl, calls, page, commands: () => calls.filter((call) => call.pathname === '/api/command') }
}

export async function harnessWith(fetchImpl) {
  const dshHome = await makeTempHome()
  return { dshHome, harness: makeHarness({ dshHome, fetchImpl }) }
}
