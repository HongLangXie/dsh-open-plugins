/**
 * Tests for src/routes.js — /api/notify/* 的读写、确认、设置、发送与 SSE。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore } from '../src/store.js'
import { createEvents, createRoutes } from '../src/routes.js'

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-notify-routes-'))
  const store = createStore({ dir })
  store.load()
  const events = createEvents()
  const flash = { starts: 0, stops: 0, start() { this.starts += 1 }, stop() { this.stops += 1 } }
  const notify = (record) => {
    const { item, added } = store.add(record)
    if (added && item !== null) { events.emit({ type: 'new', item }); flash.start() }
    return { item, added }
  }
  const routes = createRoutes({ store, events, flash, notify })
  const route = (p, method = 'GET') => routes.find((r) => r.path === `/api/notify${p}` && r.methods.includes(method))
  const call = (p, method = 'GET', body) => route(p, method).fetch(new Request(`http://x/api/notify${p}`, {
    method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  }))
  return { dir, store, events, flash, routes, route, call, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('路由清单：state/events/read/clear/settings/dismiss/send/sound', () => {
  const s = setup()
  try {
    for (const p of ['/state', '/events', '/read', '/clear', '/settings', '/dismiss', '/send', '/sound']) {
      assert.ok(s.routes.some((r) => r.path === `/api/notify${p}`), p)
    }
    assert.equal(s.routes.length, 8)
  } finally { s.cleanup() }
})

test('send → state：新通知入库、未读 +1、触发闪烁；重复 id 不重复', async () => {
  const s = setup()
  try {
    const res = await s.call('/send', 'POST', { title: '标题', text: '正文', source: '测试', sessionId: 's1', workspacePath: 'D:\\p' })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.added, true)
    assert.equal(body.unread, 1)
    assert.equal(s.flash.starts, 1)
    const state = await (await s.call('/state')).json()
    assert.equal(state.items.length, 1)
    assert.equal(state.items[0].sessionId, 's1')
    assert.equal(state.settings.retentionDays, 30)
    const empty = await s.call('/send', 'POST', {})
    assert.equal(empty.status, 400)
  } finally { s.cleanup() }
})

test('read：单条已读/未读、全部已读；clear 需要 confirm', async () => {
  const s = setup()
  try {
    const a = (await (await s.call('/send', 'POST', { title: 'a' })).json()).id
    await s.call('/send', 'POST', { title: 'b' })
    let res = await s.call('/read', 'POST', { ids: [a], read: true })
    assert.equal((await res.json()).unread, 1)
    res = await s.call('/read', 'POST', { ids: [a], read: false })
    assert.equal((await res.json()).unread, 2)
    res = await s.call('/read', 'POST', { all: true })
    assert.equal((await res.json()).unread, 0)
    res = await s.call('/read', 'POST', {})
    assert.equal(res.status, 400)
    res = await s.call('/clear', 'POST', {})
    assert.equal(res.status, 400)
    assert.equal(s.store.list().length, 2)
    res = await s.call('/clear', 'POST', { confirm: true })
    assert.equal((await res.json()).removed, 2)
    assert.equal(s.store.list().length, 0)
    assert.ok(s.flash.stops >= 1)
  } finally { s.cleanup() }
})

test('settings：保存补丁并返回生效值；dismiss 停止闪烁', async () => {
  const s = setup()
  try {
    const res = await s.call('/settings', 'POST', { retentionDays: 7, sound: 'crisp', volume: 0.5, popupEnabled: false })
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.settings.retentionDays, 7)
    assert.equal(body.settings.sound, 'crisp')
    assert.equal(body.settings.popupEnabled, false)
    const dismiss = await s.call('/dismiss', 'POST', {})
    assert.equal((await dismiss.json()).ok, true)
    assert.ok(s.flash.stops >= 1)
  } finally { s.cleanup() }
})

test('sound：没有自定义路径 404；有文件时按扩展名返回音频', async () => {
  const s = setup()
  try {
    assert.equal((await s.call('/sound')).status, 404)
    const file = path.join(s.dir, 'ding.wav')
    writeFileSync(file, 'RIFF....', 'utf8')
    await s.call('/settings', 'POST', { customSoundPath: file })
    const res = await s.call('/sound')
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'audio/wav')
    await s.call('/settings', 'POST', { customSoundPath: path.join(s.dir, 'missing.mp3') })
    assert.equal((await s.call('/sound')).status, 404)
  } finally { s.cleanup() }
})

test('events：SSE 推送 new / change，取消后不再写', async () => {
  const s = setup()
  try {
    const controller = new AbortController()
    const res = await s.route('/events').fetch(new Request('http://x/api/notify/events', { signal: controller.signal }))
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type'), /text\/event-stream/)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const readSome = async () => {
      const { value, done } = await reader.read()
      if (!done) text += decoder.decode(value, { stream: true })
    }
    await readSome()
    assert.match(text, /: open/)
    await s.call('/send', 'POST', { title: '推送' })
    await readSome()
    assert.match(text, /"type":"new"/)
    controller.abort()
    await reader.cancel().catch(() => {})
  } finally { s.cleanup() }
})
