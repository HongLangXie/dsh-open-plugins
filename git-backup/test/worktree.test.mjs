/**
 * worktree.js 的测试。
 *
 * 重点验证**镜像语义**与**保护区**：
 * ① 树里没有的文件要删掉（否则远端会残留上一台机器的会话）；
 * ② `.git` 与 `.gitattributes` 永远不能删（删了仓库就废了 / 行尾转换护栏就没了）；
 * ③ 读回时只认 manifest 登记过的文件（备份树是外部输入，宁可少读不要多读）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { listWorkTreeTop, readBackupTree, syncWorkTree } from '../src/worktree.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-worktree-'))

/** 造一份最小的备份树（带 manifest，键顺序固定）。 */
function makeTree(entries) {
  const manifest = {
    formatVersion: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    machine: 'test-machine',
    stats: { sessions: 1, workspaces: 1, files: 1, totalBytes: 5 },
    files: {},
  }
  const files = new Map()
  for (const [rel, text] of Object.entries(entries)) {
    const buffer = Buffer.from(text, 'utf8')
    files.set(rel, buffer)
    manifest.files[rel] = { sha256: 'x'.repeat(64), size: buffer.length }
  }
  files.set('manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'))
  return { files, manifest }
}

test('syncWorkTree：写入新文件、报告未变、删掉树里没有的', async () => {
  const dir = await makeTmp()
  try {
    // 先放一个"上一台机器留下的"文件
    await mkdir(path.join(dir, 'sessions', '--old--'), { recursive: true })
    await writeFile(path.join(dir, 'sessions', '--old--', 'stale.jsonl.zstd'), 'old')

    const tree = makeTree({ 'README.md': 'hello', 'profile/desktop/package.json': '{}' })
    const first = await syncWorkTree(dir, tree.files)
    assert.equal(first.written, 3, 'manifest + README + package.json')
    assert.deepEqual(first.deleted, ['sessions/--old--/stale.jsonl.zstd'], '上一台机器的残留必须被删掉')
    assert.equal(await readFile(path.join(dir, 'README.md'), 'utf8'), 'hello')

    // 再同步同样内容：应当全部未变、零删除（这是"覆盖式提交不产生 churn"的基础）
    const second = await syncWorkTree(dir, tree.files)
    assert.equal(second.written, 0)
    assert.equal(second.unchanged, 3)
    assert.deepEqual(second.deleted, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syncWorkTree：.git 与 .gitattributes 是保护区，永远不删', async () => {
  const dir = await makeTmp()
  try {
    await mkdir(path.join(dir, '.git', 'objects'), { recursive: true })
    await writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(path.join(dir, '.gitattributes'), '* -text\n')

    const tree = makeTree({ 'README.md': 'x' })
    const result = await syncWorkTree(dir, tree.files)

    assert.ok(!result.deleted.some((rel) => rel.startsWith('.git')), `.git 不能被删：${result.deleted}`)
    assert.equal(await readFile(path.join(dir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n')
    assert.equal(await readFile(path.join(dir, '.gitattributes'), 'utf8'), '* -text\n', '.gitattributes 不能被删')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readBackupTree：只读 manifest 登记过的文件，工作树里混进的杂物不算备份', async () => {
  const dir = await makeTmp()
  try {
    const tree = makeTree({ 'README.md': 'hello', 'sessions/--a--/s1/session.jsonl.zstd': 'binary-ish' })
    await syncWorkTree(dir, tree.files)
    // 混进一个没登记的文件
    await writeFile(path.join(dir, 'evil.txt'), 'not part of backup')

    const read = await readBackupTree(dir)
    assert.ok(read.manifest, '应当读出 manifest')
    assert.deepEqual([...read.files.keys()].sort(), [
      'README.md',
      'manifest.json',
      'sessions/--a--/s1/session.jsonl.zstd',
    ])
    assert.ok(!read.files.has('evil.txt'), '未登记的文件不能被当成备份内容')
    assert.deepEqual(read.missing, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readBackupTree：清单登记了但文件取不到时，如实报告缺哪些', async () => {
  const dir = await makeTmp()
  try {
    const tree = makeTree({ 'README.md': 'x', 'workspaces.json': '{}' })
    await syncWorkTree(dir, tree.files)
    await rm(path.join(dir, 'workspaces.json'))

    const read = await readBackupTree(dir)
    assert.deepEqual(read.missing, ['workspaces.json'])
    assert.ok(!read.files.has('workspaces.json'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readBackupTree：空目录/不是备份树时返回"没有 manifest"，而不是崩', async () => {
  const dir = await makeTmp()
  try {
    const empty = await readBackupTree(path.join(dir, 'nope'))
    assert.equal(empty.manifest, undefined)

    await writeFile(path.join(dir, 'README.md'), 'not a backup')
    const notOurs = await readBackupTree(dir)
    assert.equal(notOurs.manifest, undefined)
    assert.equal(notOurs.files.size, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('listWorkTreeTop：目录不存在返回空数组', async () => {
  const dir = await makeTmp()
  try {
    assert.deepEqual(await listWorkTreeTop(path.join(dir, 'nope')), [])
    await mkdir(path.join(dir, 'b'))
    await mkdir(path.join(dir, 'a'))
    assert.deepEqual(await listWorkTreeTop(dir), ['a', 'b'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
