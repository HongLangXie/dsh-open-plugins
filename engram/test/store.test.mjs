/**
 * 存储层：Markdown 读写、原子写、revision 校验、读失败不抛。
 *
 * 守的风险：
 *   - 读盘失败被当成"空记忆"（记忆突然全没了）；
 *   - 使用者正在编辑器里改，插件把它冲掉；
 *   - 半截文件（写到一半崩了）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createStore, MEMORY_FILE, PENDING_FILE, ARCHIVE_FILE, STATE_FILE } from '../src/store.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'engram-store-'))
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // 清理失败不影响测试结论。
  }
}

test('readMemory：目录不存在 → 空记忆、ok=true（不是读失败）', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    const memory = store.readMemory()
    assert.deepEqual(memory.entries, [])
    assert.equal(memory.ok, true)
  } finally {
    cleanup(dir)
  }
})

test('writeMemory → readMemory 往返：条目、权重、来源都保住', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    const write = store.writeMemory([
      { text: '报数字不报形容词', weight: 1, source: 'user' },
      { text: '先拆后做', weight: 0.5, source: 'agent' },
    ])
    assert.equal(write.ok, true)

    const memory = store.readMemory()
    assert.equal(memory.entries.length, 2)
    assert.equal(memory.entries[0].text, '报数字不报形容词')
    assert.equal(memory.entries[0].weight, 1)
    assert.equal(memory.entries[0].source, 'user')
    assert.equal(memory.entries[1].weight, 0.5)
  } finally {
    cleanup(dir)
  }
})

test('writeMemory：重复条目只写一条（按规范化文本去重）', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.writeMemory([{ text: '甲' }, { text: '- 甲。' }, { text: '乙' }])
    assert.equal(store.readMemory().entries.length, 2)
  } finally {
    cleanup(dir)
  }
})

test('writeMemory：空文本被跳过，不写空条目', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.writeMemory([{ text: '' }, { text: '   ' }, { text: '甲' }])
    assert.equal(store.readMemory().entries.length, 1)
  } finally {
    cleanup(dir)
  }
})

test('revision 校验：磁盘被改过 → CONFLICT，不覆盖', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.writeMemory([{ text: '甲' }])
    const first = store.readMemory()

    // 模拟使用者手改文件。
    fs.writeFileSync(path.join(dir, MEMORY_FILE), '# 手改\n\n- 甲\n- 乙\n', 'utf8')

    const write = store.writeMemory([{ text: '丙' }], { expectedRevision: first.revision })
    assert.equal(write.ok, false)
    assert.equal(write.code, 'CONFLICT')
    // 磁盘上仍是使用者改的那份。
    assert.match(fs.readFileSync(path.join(dir, MEMORY_FILE), 'utf8'), /乙/)
  } finally {
    cleanup(dir)
  }
})

test('revision 校验：revision 一致 → 正常写入', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.writeMemory([{ text: '甲' }])
    const memory = store.readMemory()
    const write = store.writeMemory([{ text: '甲' }, { text: '乙' }], { expectedRevision: memory.revision })
    assert.equal(write.ok, true)
    assert.equal(store.readMemory().entries.length, 2)
  } finally {
    cleanup(dir)
  }
})

test('原子写：不留 .tmp 文件', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.writeMemory([{ text: '甲' }])
    const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [])
  } finally {
    cleanup(dir)
  }
})

test('使用者手写的条目没有元数据 → 拿默认权重与 source=manual', () => {
  const dir = tempDir()
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, MEMORY_FILE), '# 手写\n\n- 手写的一条\n', 'utf8')
    const store = createStore({ dir })
    const memory = store.readMemory()
    assert.equal(memory.entries.length, 1)
    assert.equal(memory.entries[0].weight, 1)
    assert.equal(memory.entries[0].source, 'manual')
    assert.equal(memory.entries[0].createdAt, null)
  } finally {
    cleanup(dir)
  }
})

test('state.json 坏掉 → 按"没有元数据"处理，记忆本身不受影响', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.writeMemory([{ text: '甲', weight: 1.5 }])
    fs.writeFileSync(path.join(dir, STATE_FILE), '{ 这不是 JSON', 'utf8')
    const memory = store.readMemory()
    assert.equal(memory.entries.length, 1)
    assert.equal(memory.entries[0].text, '甲')
    assert.equal(memory.entries[0].weight, 1) // 回落到默认
  } finally {
    cleanup(dir)
  }
})

test('读盘失败（非 ENOENT）→ ok=false，且沿用上一版缓存', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.writeMemory([{ text: '甲' }])
    assert.equal(store.readMemory().ok, true)

    // 把 memory.md 换成一个目录：readFileSync 会抛 EISDIR（不是 ENOENT）。
    fs.rmSync(path.join(dir, MEMORY_FILE))
    fs.mkdirSync(path.join(dir, MEMORY_FILE))

    const memory = store.readMemory()
    assert.equal(memory.ok, false)
    assert.equal(memory.entries.length, 1) // 沿用缓存
    assert.equal(memory.entries[0].text, '甲')
  } finally {
    cleanup(dir)
  }
})

test('读盘失败且没有缓存 → ok=false、空条目，不抛', () => {
  const dir = tempDir()
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.mkdirSync(path.join(dir, MEMORY_FILE))
    const store = createStore({ dir })
    const memory = store.readMemory()
    assert.equal(memory.ok, false)
    assert.deepEqual(memory.entries, [])
  } finally {
    cleanup(dir)
  }
})

test('writePending / readPending 往返：origin 与 reason 保住', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    const write = store.writePending([{ text: '推断出来的一条', origin: 'agent', reason: '看你说过两次' }])
    assert.equal(write.ok, true)
    const pending = store.readPending()
    assert.equal(pending.entries.length, 1)
    assert.equal(pending.entries[0].origin, 'agent')
    assert.equal(pending.entries[0].reason, '看你说过两次')
  } finally {
    cleanup(dir)
  }
})

test('writePending：重复条目只留一条', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.writePending([{ text: '甲' }, { text: '- 甲。' }])
    assert.equal(store.readPending().entries.length, 1)
  } finally {
    cleanup(dir)
  }
})

test('appendArchive：只增不删，多次追加都保留', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.appendArchive(['第一条被归档的'])
    store.appendArchive(['第二条被归档的'])
    const text = fs.readFileSync(path.join(dir, ARCHIVE_FILE), 'utf8')
    assert.match(text, /第一条被归档的/)
    assert.match(text, /第二条被归档的/)
  } finally {
    cleanup(dir)
  }
})

test('appendArchive：空数组不建文件', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    store.appendArchive([])
    assert.equal(fs.existsSync(path.join(dir, ARCHIVE_FILE)), false)
  } finally {
    cleanup(dir)
  }
})

test('location：给出四个文件的绝对路径', () => {
  const dir = tempDir()
  try {
    const store = createStore({ dir })
    const location = store.location()
    assert.equal(location.dir, dir)
    assert.equal(location.memory, path.join(dir, MEMORY_FILE))
    assert.equal(location.pending, path.join(dir, PENDING_FILE))
    assert.equal(location.archive, path.join(dir, ARCHIVE_FILE))
    assert.equal(location.state, path.join(dir, STATE_FILE))
  } finally {
    cleanup(dir)
  }
})

test('写入失败（目录不可写）→ ok=false，不抛', () => {
  const dir = tempDir()
  try {
    // 把记忆目录指到一个"父级是文件"的路径上，mkdir 会失败。
    const blocker = path.join(dir, 'blocker')
    fs.writeFileSync(blocker, 'x', 'utf8')
    const store = createStore({ dir: path.join(blocker, 'sub') })
    const write = store.writeMemory([{ text: '甲' }])
    assert.equal(write.ok, false)
    assert.equal(write.code, 'WRITE_FAILED')
  } finally {
    cleanup(dir)
  }
})
