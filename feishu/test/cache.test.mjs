/**
 * Offline tests for the panel cache: TTL clamping, key sanitising, read/write, size cap,
 * and the "stale vs fresh" accounting that the panel's cache line shows.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  MAX_ENTRY_BYTES, cacheKeyOf, cachePath, cacheStatus, clearCache,
  normalizeTtlMinutes, readCacheEntry, writeCacheEntry,
} from '../src/cache.js'

async function withHome(run) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'feishu-cache-'))
  try {
    await run(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test('normalizeTtlMinutes: default 30, clamped to 1 minute .. 7 days', () => {
  assert.equal(normalizeTtlMinutes(undefined), 30)
  assert.equal(normalizeTtlMinutes('abc'), 30)
  assert.equal(normalizeTtlMinutes(0), 30)
  assert.equal(normalizeTtlMinutes(-5), 30)
  assert.equal(normalizeTtlMinutes(1), 1)
  assert.equal(normalizeTtlMinutes(0.4), 1)
  assert.equal(normalizeTtlMinutes(999999), 7 * 24 * 60)
  assert.equal(normalizeTtlMinutes('15'), 15)
})

test('cacheKeyOf: unsafe characters never reach the filesystem', () => {
  assert.equal(cacheKeyOf('doxcnABC123'), 'doxcnABC123')
  assert.match(cacheKeyOf('../../etc/passwd'), /^[A-Za-z0-9_-]+$/)
  assert.equal(cacheKeyOf('../../etc/passwd').includes('/'), false, 'no path separators survive')
  assert.equal(cacheKeyOf('../../etc/passwd').includes('..'), false, 'no traversal survives')
  assert.equal(cacheKeyOf('a/b c'), 'a_b_c')
  assert.equal(cacheKeyOf(''), '')
  assert.equal(cachePath('/tmp/x', ''), '')
  assert.equal(cacheKeyOf('x'.repeat(300)).length, 128, 'keys are capped at 128 chars')
})

test('write then read round-trips the body and its timestamp', () =>
  withHome(async (home) => {
    const written = await writeCacheEntry(home, 'doc1', { title: '标题', content: '# 正文', now: 111 })
    assert.equal(written.ok, true)
    const hit = await readCacheEntry(home, 'doc1')
    assert.equal(hit.title, '标题')
    assert.equal(hit.content, '# 正文')
    assert.equal(hit.fetchedAt, 111)
    assert.ok(hit.bytes > 0)
  }))

test('empty content is not cached; corrupt entries read as "no cache"', () =>
  withHome(async (home) => {
    assert.equal((await writeCacheEntry(home, 'doc2', { content: '' })).reason, 'empty')
    assert.equal(await readCacheEntry(home, 'doc2'), null)

    await writeCacheEntry(home, 'doc3', { content: 'x' })
    await writeFile(cachePath(home, 'doc3'), '{not json', 'utf8')
    assert.equal(await readCacheEntry(home, 'doc3'), null, 'a corrupt file is treated as absent')
  }))

test('oversized bodies are refused instead of filling the disk', () =>
  withHome(async (home) => {
    const big = 'x'.repeat(MAX_ENTRY_BYTES + 10)
    const result = await writeCacheEntry(home, 'big', { content: big })
    assert.deepEqual(result, { ok: false, reason: 'too-large' })
  }))

test('cacheStatus counts entries, bytes and stale ones against the TTL', () =>
  withHome(async (home) => {
    const now = 10 * 60_000
    await writeCacheEntry(home, 'fresh', { content: 'a', now })
    await writeCacheEntry(home, 'old', { content: 'b', now: now - 60 * 60_000 })
    const status = await cacheStatus(home, 30, now)
    assert.equal(status.entries, 2)
    assert.equal(status.stale, 1)
    assert.equal(status.ttlMinutes, 30)
    assert.ok(status.bytes > 0)
  }))

test('clearCache: everything, or only entries older than the TTL', () =>
  withHome(async (home) => {
    const now = 10 * 60_000
    await writeCacheEntry(home, 'fresh', { content: 'a', now })
    await writeCacheEntry(home, 'old', { content: 'b', now: now - 120 * 60_000 })

    const stale = await clearCache(home, { olderThanMs: 30 * 60_000 }, now)
    assert.equal(stale.removed, 1)
    assert.ok(stale.bytes > 0)
    assert.ok(await readCacheEntry(home, 'fresh'), 'the fresh entry survives')
    assert.equal(await readCacheEntry(home, 'old'), null)

    const all = await clearCache(home, {}, now)
    assert.equal(all.removed, 1)
    assert.equal((await cacheStatus(home, 30, now)).entries, 0)
  }))

test('a missing cache directory is not an error', () =>
  withHome(async (home) => {
    assert.equal(await readCacheEntry(home, 'nope'), null)
    assert.deepEqual(await cacheStatus(home, 30), { entries: 0, bytes: 0, stale: 0, ttlMinutes: 30 })
    assert.deepEqual(await clearCache(home, {}), { removed: 0, bytes: 0 })
    await assert.rejects(() => readFile(cachePath(home, 'nope'), 'utf8'))
  }))
