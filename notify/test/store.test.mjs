/**
 * Tests for src/store.js — 历史/设置/投递队列的读写、保留期、游标去重。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createStore, DEFAULT_SETTINGS, lineId, normalizeRecord, normalizeSettings } from '../src/store.js'

function withDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-notify-store-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('normalizeSettings：非法值回落到当前值，合法值夹到范围', () => {
  const next = normalizeSettings({ retentionDays: 7, sound: 'crisp', volume: 2, popupEnabled: false, customSoundPath: '  D:\\a.mp3 ' }, DEFAULT_SETTINGS)
  assert.equal(next.retentionDays, 7)
  assert.equal(next.sound, 'crisp')
  assert.equal(next.volume, 1)
  assert.equal(next.popupEnabled, false)
  assert.equal(next.customSoundPath, 'D:\\a.mp3')
  const bad = normalizeSettings({ retentionDays: 'x', sound: 'nope', volume: -1, flashEnabled: 'yes' }, next)
  assert.equal(bad.retentionDays, 7)
  assert.equal(bad.sound, 'crisp')
  assert.equal(bad.volume, 0)
  assert.equal(bad.flashEnabled, true)
})

test('normalizeRecord：空内容返回 null；缺 id/time 自动补；read 默认 false', () => {
  assert.equal(normalizeRecord({}), null)
  assert.equal(normalizeRecord(null), null)
  const record = normalizeRecord({ title: ' 标题 ', text: '正文', sessionId: 's1', workspacePath: 'D:\\p' }, 1_700_000_000_000)
  assert.equal(record.title, '标题')
  assert.equal(record.sessionId, 's1')
  assert.equal(record.workspacePath, 'D:\\p')
  assert.equal(record.read, false)
  assert.match(record.id, /^n-/)
  assert.equal(record.time, new Date(1_700_000_000_000).toISOString())
  const kept = normalizeRecord({ title: 'x', read: true, readAt: '2026-01-01T00:00:00.000Z' }, 1, { keepRead: true })
  assert.equal(kept.read, true)
  assert.equal(kept.readAt, '2026-01-01T00:00:00.000Z')
})

test('add：追加、按 id 去重、未读计数与最新时间', () => withDir(dir => {
  const store = createStore({ dir })
  store.load()
  const first = store.add({ title: '第一条', text: '正文' })
  assert.equal(first.added, true)
  const dup = store.add({ id: first.item.id, title: '重复' })
  assert.equal(dup.added, false)
  assert.equal(store.list().length, 1)
  const second = store.add({ title: '第二条', time: new Date(Date.now() + 1000).toISOString() })
  assert.equal(second.added, true)
  assert.equal(store.list()[0].title, '第二条')
  assert.equal(store.summary().unread, 2)
  assert.equal(store.summary().total, 2)
}))

test('markRead / markAllRead / clear 落盘且可重载', () => withDir(dir => {
  const store = createStore({ dir })
  store.load()
  const a = store.add({ title: 'a' }).item
  store.add({ title: 'b' })
  assert.equal(store.markRead([a.id], true), 1)
  assert.equal(store.summary().unread, 1)
  assert.equal(store.markRead([a.id], false), 1)
  assert.equal(store.summary().unread, 2)
  assert.equal(store.markAllRead(), 2)
  assert.equal(store.summary().unread, 0)
  const reloaded = createStore({ dir })
  reloaded.load()
  assert.equal(reloaded.list().length, 2)
  assert.equal(reloaded.summary().unread, 0)
  assert.equal(reloaded.clear(), 2)
  const again = createStore({ dir })
  again.load()
  assert.equal(again.list().length, 0)
}))

test('保留期：超过 retentionDays 的旧通知被清理；0 = 永久保留', () => withDir(dir => {
  const now = Date.now()
  const store = createStore({ dir, now: () => now })
  store.load()
  store.saveSettings({ retentionDays: 7 })
  const old = store.add({ title: '旧', time: new Date(now - 10 * 86_400_000).toISOString() })
  assert.equal(old.added, false)
  const fresh = store.add({ title: '新', time: new Date(now - 2 * 86_400_000).toISOString() })
  assert.equal(fresh.added, true)
  assert.equal(store.list().length, 1)
  store.saveSettings({ retentionDays: 0 })
  store.add({ title: '很久以前', time: new Date(now - 400 * 86_400_000).toISOString() })
  assert.equal(store.list().length, 2)
  store.saveSettings({ retentionDays: 1 })
  assert.equal(store.list().length, 0)
}))

test('inbox.jsonl 游标：只读完整行、重复轮询不重复、清空历史/重载后不回流', () => withDir(dir => {
  const store = createStore({ dir })
  store.load()
  const inbox = path.join(dir, 'inbox.jsonl')
  appendFileSync(inbox, `${JSON.stringify({ title: '一', text: 'x' })}\n`, 'utf8')
  assert.equal(store.ingestFile().length, 1)
  assert.equal(store.ingestFile().length, 0)
  appendFileSync(inbox, JSON.stringify({ title: '二', text: 'y' }), 'utf8')
  assert.equal(store.ingestFile().length, 0, '没有换行的半行要等完整')
  appendFileSync(inbox, '\n', 'utf8')
  assert.equal(store.ingestFile().length, 1)
  assert.equal(store.list().length, 2)
  store.clear()
  const reloaded = createStore({ dir })
  reloaded.load()
  assert.equal(reloaded.ingestFile().length, 0, '清空历史后重载不应把旧行重新入库')
  assert.equal(reloaded.list().length, 0)
  appendFileSync(inbox, `${JSON.stringify({ title: '三', text: 'z' })}\n`, 'utf8')
  assert.equal(reloaded.ingestFile().length, 1)
  assert.equal(reloaded.list().length, 1)
}))

test('inbox 行没有 id 时用整行哈希当 id；坏行跳过', () => withDir(dir => {
  const store = createStore({ dir })
  store.load()
  const line = JSON.stringify({ title: '无 id', text: 'x' })
  writeFileSync(path.join(dir, 'inbox.jsonl'), `${line}\nnot json\n`, 'utf8')
  const added = store.ingestFile()
  assert.equal(added.length, 1)
  assert.equal(added[0].id, lineId(line))
  assert.equal(store.ingestFile().length, 0)
}))

test('settings.json 落盘与重载', () => withDir(dir => {
  const store = createStore({ dir })
  store.load()
  store.saveSettings({ retentionDays: 14, sound: 'triple', volume: 0.3, flashEnabled: false })
  const raw = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'))
  assert.equal(raw.retentionDays, 14)
  assert.equal(raw.sound, 'triple')
  assert.equal(raw.flashEnabled, false)
  const reloaded = createStore({ dir })
  reloaded.load()
  assert.equal(reloaded.getSettings().sound, 'triple')
  assert.equal(reloaded.getSettings().volume, 0.3)
}))
