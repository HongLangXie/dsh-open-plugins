/**
 * 通知的 HTTP 路由（走 ctx.connection.fetch.register，/api 前缀由宿主统一鉴权）。
 *
 *   GET  /api/notify/state     全部通知 + 未读数 + 设置
 *   GET  /api/notify/events    SSE：new（新通知）/ change（已读、清除、设置变化）
 *   POST /api/notify/read      { ids?, all?, read? }
 *   POST /api/notify/clear     { confirm: true }
 *   POST /api/notify/settings  设置补丁
 *   POST /api/notify/dismiss   停止任务栏闪烁（弹窗被点击/窗口获得焦点时调用）
 *   POST /api/notify/send      { title, text?, source?, sessionId?, workspacePath? }
 *   GET  /api/notify/sound     自定义提示音文件（settings.customSoundPath）
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const PREFIX = '/api/notify'
const MAX_SOUND_BYTES = 10 * 1024 * 1024
const SOUND_TYPES = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
}

export function createEvents() {
  const listeners = new Set()
  return {
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    emit(event) {
      for (const fn of [...listeners]) {
        try { fn(event) } catch { /* 一个订阅者出错不影响其他订阅者 */ }
      }
    },
  }
}

function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

async function readBody(request) {
  try {
    const value = await request.json()
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

function sse(request, subscribe) {
  const encoder = new TextEncoder()
  let cleanup = () => {}
  const stream = new ReadableStream({
    start(controller) {
      let closed = false
      const write = (text) => {
        if (closed) return
        try { controller.enqueue(encoder.encode(text)) } catch { close() }
      }
      const beat = setInterval(() => write(': beat\n\n'), 25_000)
      const off = subscribe((event) => write(`data: ${JSON.stringify(event)}\n\n`))
      const close = () => {
        if (closed) return
        closed = true
        clearInterval(beat)
        off()
        request.signal?.removeEventListener?.('abort', close)
        try { controller.close() } catch { /* 已关闭 */ }
      }
      cleanup = close
      request.signal?.addEventListener?.('abort', close, { once: true })
      if (request.signal?.aborted) { close(); return }
      write('retry: 3000\n: open\n\n')
    },
    cancel() { cleanup() },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'private, no-cache, no-transform',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    },
  })
}

export function createRoutes({ store, events, flash, notify, logger }) {
  const get = (p, fetch) => ({ path: `${PREFIX}${p}`, methods: ['GET'], requestBody: 'buffered', fetch })
  const post = (p, fetch) => ({ path: `${PREFIX}${p}`, methods: ['POST'], requestBody: 'buffered', fetch })

  const state = get('/state', async () => {
    const { unread, total, latest } = store.summary()
    return json(200, { items: store.list(), unread, total, latest, settings: store.getSettings() })
  })

  const stream = get('/events', async (request) => sse(request, events.subscribe))

  const read = post('/read', async (request) => {
    const body = await readBody(request)
    if (body.all === true) {
      store.markAllRead()
    } else if (Array.isArray(body.ids)) {
      store.markRead(body.ids, body.read !== false)
    } else {
      return json(400, { error: '需要 ids 或 all。' })
    }
    events.emit({ type: 'change' })
    return json(200, { ok: true, unread: store.summary().unread })
  })

  const clear = post('/clear', async (request) => {
    const body = await readBody(request)
    if (body.confirm !== true) return json(400, { error: '清除历史需要 confirm: true。' })
    const removed = store.clear()
    flash?.stop?.()
    events.emit({ type: 'change' })
    return json(200, { ok: true, removed })
  })

  const settings = post('/settings', async (request) => {
    const body = await readBody(request)
    const next = store.saveSettings(body)
    events.emit({ type: 'change' })
    return json(200, { ok: true, settings: next })
  })

  const dismiss = post('/dismiss', async () => {
    flash?.stop?.()
    return json(200, { ok: true })
  })

  const send = post('/send', async (request) => {
    const body = await readBody(request)
    const { item, added } = notify({
      title: body.title,
      text: body.text,
      source: body.source,
      sessionId: body.sessionId,
      workspacePath: body.workspacePath,
    })
    if (item === null) return json(400, { error: '至少给 title 或 text 之一。' })
    return json(200, { ok: true, id: item.id, added, unread: store.summary().unread })
  })

  const sound = get('/sound', async () => {
    const file = store.getSettings().customSoundPath
    if (!file) return json(404, { error: '没有设置自定义提示音。' })
    try {
      if (!existsSync(file) || !statSync(file).isFile()) return json(404, { error: '自定义提示音文件不存在。' })
      if (statSync(file).size > MAX_SOUND_BYTES) return json(413, { error: '自定义提示音文件超过 10 MB。' })
      const type = SOUND_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
      return new Response(readFileSync(file), {
        status: 200,
        headers: { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
      })
    } catch (error) {
      logger?.warn?.(`notify: 读自定义提示音失败：${error.message}`)
      return json(500, { error: '读自定义提示音失败。' })
    }
  })

  return [state, stream, read, clear, settings, dismiss, send, sound]
}
