/**
 * `live.test.mjs` 与 `tools.test.mjs` 共用的假件与断言工具。
 *
 * **import 时零副作用**（不注册 test、不读盘、不出网）：`node --test` 会把 `test/` 下所有
 * `.mjs` 当测试文件执行，所以这里只导出函数与常量，文件名也不以 `.test.mjs` 结尾。
 */
import assert from 'node:assert/strict'

import { APP_URL_PREFIX, captureLive } from '../src/live.mjs'

/** 一张"够像 PNG"的假图：`pngSize`（capture.mjs）只读 IHDR 的宽高。 */
export function makePng(width = 1920, height = 1233) {
  const buffer = Buffer.alloc(2048)
  buffer.writeUInt32BE(0x89504e47, 0) // PNG 签名前半段（pngSize 只认这一条）
  buffer.writeUInt32BE(0x0d0a1a0a, 4)
  buffer.writeUInt32BE(13, 8) // IHDR 块长
  buffer.write('IHDR', 12, 'latin1')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

/** 主题三件套的假读数（真机上 light / dark 就是这个形状）。 */
export const LIGHT = Object.freeze({ src: 'light', colorScheme: 'light', dark: false })
export const DARK = Object.freeze({ src: 'dark', colorScheme: 'dark', dark: true })

/**
 * 假页面 + 假 CDP：**真的维护一份主题状态**，所以"切了没切、还原成原样没有"是可断言的，不靠数调用次数猜。
 * 认四种 evaluate：`const want =` → 还原快照；`toggleAttribute('data-ds-dark-theme'` → 切主题；
 * `data-running="true"` → 是否生成中（布尔）；其余 → 读页面状态（JSON 字符串）。
 */
export function fakePage({ session = 'session-displayed', phase = 'active', theme = LIGHT, generating = false } = {}) {
  const state = { session, phase, theme: { ...theme }, generating }
  const commands = []
  const evaluations = []
  const cdp = {
    closed: false,
    async send(method, params = {}) {
      commands.push({ method, params })
      if (method === 'Page.enable' || method === 'Runtime.enable') return {}
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression ?? '')
        evaluations.push(expression)
        // 「是不是还在生成」那段：真值直接是 true/false，不是 JSON 字符串。
        if (expression.includes('data-running="true"')) return { result: { value: state.generating } }
        if (expression.includes('const want =')) {
          const match = /const want = (\{[\s\S]*?\});/.exec(expression)
          const want = match ? JSON.parse(match[1]) : null
          if (!want) return { result: { value: false } }
          state.theme = { src: want.src, colorScheme: want.colorScheme, dark: want.dark === true }
          return { result: { value: true } }
        }
        if (expression.includes("toggleAttribute('data-ds-dark-theme'")) {
          const match = /const scheme = ("(?:dark|light)");/.exec(expression)
          const scheme = match ? JSON.parse(match[1]) : ''
          if (!scheme) return { result: { value: false } }
          state.theme = { src: scheme, colorScheme: scheme, dark: scheme === 'dark' }
          return { result: { value: true } }
        }
        return {
          result: {
            value: JSON.stringify({
              session: state.session,
              fromContent: true,
              phase: state.phase,
              hasRegion: true,
              theme: state.theme,
            }),
          },
        }
      }
      if (method === 'Page.captureScreenshot') {
        return { data: makePng().toString('base64') }
      }
      return {}
    },
    close() {
      cdp.closed = true
    },
  }
  return { cdp, commands, evaluations, state }
}

/** 假调试口：`/json/version` 与 `/json/list`。 */
export function fakeHttp({ port = 53050, version = { Browser: 'Electron/44.7.0' }, list } = {}) {
  const calls = []
  const defaultTarget = {
    id: 'PAGE-DSH',
    type: 'page',
    url: `${APP_URL_PREFIX}app/`,
    title: 'DSH',
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/PAGE-DSH`,
  }
  const getJson = async (url) => {
    calls.push(url)
    if (url.endsWith('/json/version')) return version
    if (url.endsWith('/json/list')) return list ?? [defaultTarget]
    throw new Error(`假调试口没这条路由：${url}`)
  }
  return { calls, getJson, defaultTarget }
}

/** 把三个假件装进 `captureLive`；`options` 原样转给它（显式 sessionId / theme / fullPage 都从这里给）。 */
export function harness({ page, portFile = '53050', readError, list, options = {} } = {}) {
  const pageFake = fakePage(page)
  const http = fakeHttp({ list })
  const cdps = []
  const writes = []
  const dirs = []
  const fs = {
    async readFile() {
      if (readError) throw readError
      return portFile
    },
    async mkdir(dir) {
      dirs.push(dir)
    },
    async writeFile(file, buffer) {
      writes.push({ file, bytes: Buffer.from(buffer).length })
    },
  }
  const cdpFactory = async (wsUrl) => {
    cdps.push(wsUrl)
    return pageFake.cdp
  }
  const running = captureLive({
    dshHome: 'D:\\fake-dsh-home',
    cdpFactory,
    fs,
    getJson: http.getJson,
    ...options,
  })
  return { running, pageFake, http, cdps, writes, dirs }
}

/**
 * 宿主判定"无损 JSON"的方式：`undefined` 属性会被 stringify 整个丢掉，往返就不等了。
 * 这里递归找 undefined / 非有限数字，比单纯 `JSON.stringify` 更能点名位置。
 */
export function assertLossless(value, where = '$') {
  if (value === undefined) assert.fail(`${where} 是 undefined —— 宿主会判"不是无损 JSON"`)
  if (typeof value === 'number' && !Number.isFinite(value)) assert.fail(`${where} 是 ${value} —— JSON 会把它变成 null`)
  if (typeof value === 'function') assert.fail(`${where} 是函数 —— 不能过 JSON 边界`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertLossless(item, `${where}[${index}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) assertLossless(inner, `${where}.${key}`)
  }
}

/** 主题脚本的段数（只看"改主题"的那两段，不看读状态的）。 */
export function themeEvaluations(evaluations) {
  return evaluations.filter(
    (expression) => expression.includes('const want =') || expression.includes("toggleAttribute('data-ds-dark-theme'"),
  )
}
