/**
 * Settings, history and where they live (`src/settings.js`).
 *
 * Three things are easy to get wrong and produce no error at all:
 *
 * 1. **Where the files are.** Everything must sit under `<DSH_HOME>/md-to-pdf/`;
 *    writing scratch or state into the workspace is a repository rule violation
 *    (AGENTS.md 铁律 3).
 * 2. **The storage shape.** A bare JSON object / array, UTF-8 without BOM.
 * 3. **The bounds.** `timeoutMs` and `historyLimit` are clamped, so no
 *    configuration can produce an unbounded run or an ever-growing file.
 *
 * Run: node --test test/settings.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  DEFAULT_HISTORY_LIMIT,
  DEFAULT_SETTINGS,
  DEFAULT_TIMEOUT_MS,
  MAX_HISTORY_LIMIT,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  appendHistory,
  clearHistory,
  historyFile,
  loadSettings,
  mergeConfig,
  normalizeSettings,
  pluginDir,
  readHistory,
  readSettings,
  settingsFile,
  tmpDir,
  writeSettings,
} from '../src/settings.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'md-to-pdf-settings-'))

test('默认设置：不配也能跑（目录留空 = 与输入同目录；目录/中转 docx 默认关）', () => {
  assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS)
  assert.deepEqual(normalizeSettings({}), DEFAULT_SETTINGS)
  assert.equal(DEFAULT_SETTINGS.outputDir, '', '默认输出到输入文件旁边')
  assert.equal(DEFAULT_SETTINGS.toc, false)
  assert.equal(DEFAULT_SETTINGS.keepDocx, false)
  assert.equal(DEFAULT_SETTINGS.timeoutMs, DEFAULT_TIMEOUT_MS)
  assert.equal(DEFAULT_TIMEOUT_MS, 120_000, '超时上限默认 120 秒')
  assert.equal(DEFAULT_SETTINGS.historyLimit, DEFAULT_HISTORY_LIMIT)

  // 布尔量只认 true（"给了个真值"不算打开）
  assert.equal(normalizeSettings({ toc: 'yes' }).toc, false)
  assert.equal(normalizeSettings({ toc: 1 }).toc, false)
  assert.equal(normalizeSettings({ toc: true }).toc, true)
  // 不认识的键丢掉
  assert.ok(!Object.hasOwn(normalizeSettings({ 恶意字段: 1 }), '恶意字段'))
  // 字符串字段去掉首尾空白
  assert.equal(normalizeSettings({ outputDir: '  D:\\out  ' }).outputDir, 'D:\\out')
  assert.equal(normalizeSettings({ outputDir: 123 }).outputDir, '')
})

test('超时与历史条数**必须被夹住**：不设上限就等于没有上限', () => {
  assert.equal(MIN_TIMEOUT_MS, 5_000)
  assert.equal(MAX_TIMEOUT_MS, 600_000)
  assert.equal(normalizeSettings({ timeoutMs: 1 }).timeoutMs, MIN_TIMEOUT_MS)
  assert.equal(normalizeSettings({ timeoutMs: 0 }).timeoutMs, MIN_TIMEOUT_MS)
  assert.equal(normalizeSettings({ timeoutMs: -1 }).timeoutMs, MIN_TIMEOUT_MS)
  assert.equal(normalizeSettings({ timeoutMs: 99_999_999 }).timeoutMs, MAX_TIMEOUT_MS)
  assert.equal(normalizeSettings({ timeoutMs: 'abc' }).timeoutMs, DEFAULT_TIMEOUT_MS)
  assert.equal(normalizeSettings({ timeoutMs: null }).timeoutMs, DEFAULT_TIMEOUT_MS)

  assert.equal(normalizeSettings({ historyLimit: 0 }).historyLimit, 1)
  assert.equal(normalizeSettings({ historyLimit: 9999 }).historyLimit, MAX_HISTORY_LIMIT)
  assert.equal(normalizeSettings({ historyLimit: 10.6 }).historyLimit, 11, '取整')
  assert.equal(normalizeSettings({ historyLimit: 'x' }).historyLimit, DEFAULT_HISTORY_LIMIT)
})

test('落盘位置：全部在 <DSH_HOME>/md-to-pdf/ 下（**不落工作区**）', async () => {
  const home = await makeTmp()
  try {
    assert.equal(pluginDir(home), path.join(home, 'md-to-pdf'))
    assert.equal(settingsFile(home), path.join(home, 'md-to-pdf', 'settings.json'))
    assert.equal(historyFile(home), path.join(home, 'md-to-pdf', 'history.json'))
    assert.equal(tmpDir(home), path.join(home, 'md-to-pdf', 'tmp'))

    assert.deepEqual(await readSettings(home), DEFAULT_SETTINGS)
    const saved = await writeSettings(home, { toc: true, timeoutMs: 60_000 })
    assert.deepEqual(saved, { ...DEFAULT_SETTINGS, toc: true, timeoutMs: 60_000 })
    assert.deepEqual(await readSettings(home), saved)

    // 形态：无 BOM、裸 JSON 对象
    const raw = await readFile(settingsFile(home))
    assert.notEqual(raw[0], 0xef, '不许有 UTF-8 BOM')
    assert.equal(String.fromCharCode(raw[0]), '{', '第一层必须就是那个对象')
    assert.deepEqual(Object.keys(JSON.parse(raw.toString('utf8'))).sort(), Object.keys(DEFAULT_SETTINGS).sort())

    // 补丁写入：只改一个字段，另一个保持
    await writeSettings(home, { keepDocx: true })
    assert.deepEqual(await readSettings(home), { ...saved, keepDocx: true })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('loadSettings / mergeConfig：盘上的优先（**包括值为 false 的那些**）', async () => {
  const home = await makeTmp()
  try {
    // 盘上什么都没有 → 吃 profile 的兜底
    assert.deepEqual(await loadSettings(home, { toc: true, timeoutMs: 30_000 }),
      { ...DEFAULT_SETTINGS, toc: true, timeoutMs: 30_000 })

    // 盘上明确写了 false → 不能被 profile 的 true 顶掉
    await writeSettings(home, { toc: false })
    assert.deepEqual(await loadSettings(home, { toc: true }), DEFAULT_SETTINGS)

    const merged = mergeConfig({ toc: true }, { keepDocx: true, timeoutMs: 30_000 })
    assert.equal(merged.toc, true, '文件里有的用文件')
    assert.equal(merged.keepDocx, true, '文件里没有的用兜底')
    assert.equal(merged.timeoutMs, 30_000)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('历史：新的在前、**按上限截断**、清空可用；坏文件不炸', async () => {
  const home = await makeTmp()
  try {
    assert.deepEqual(await readHistory(home), { records: [], total: 0 })

    for (let index = 0; index < 5; index += 1) {
      await appendHistory(home, { at: `2026-10-19T00:0${index}:00.000Z`, ok: true, input: `a${index}.md`, output: `a${index}.pdf`, durationMs: 1000, pages: 1, bytes: 10, missingFonts: [], error: null }, 3)
    }
    const kept = await readHistory(home, 10)
    assert.equal(kept.records.length, 3, '上限 3 就只留 3 条')
    assert.equal(kept.records[0].input, 'a4.md', '最新的一条在最前')
    assert.equal(kept.total, 3, '文件里也确实只有 3 条')

    // 裸 JSON 数组、无 BOM
    const raw = await readFile(historyFile(home))
    assert.notEqual(raw[0], 0xef)
    assert.equal(String.fromCharCode(raw[0]), '[')

    await clearHistory(home)
    assert.deepEqual(await readHistory(home), { records: [], total: 0 })

    // 被手改坏的 history.json 不能把读取弄崩
    await writeFile(historyFile(home), '{"not":"an array"}\n', 'utf8')
    assert.deepEqual(await readHistory(home), { records: [], total: 0 })
    await writeFile(historyFile(home), '[1, null, {"ok":true}, "x"]\n', 'utf8')
    assert.deepEqual((await readHistory(home)).records, [{ ok: true }], '只留对象，别的丢掉')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
