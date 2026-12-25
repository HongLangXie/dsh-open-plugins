/**
 * git 工作树的读写：把内存里的备份树落到磁盘，以及从磁盘读回来。
 *
 * 单独一个文件，是因为它被"推送"和"恢复"两条路都要用：
 * 推送时先 fetch 到远端内容 → 覆盖成本地采集结果 → 提交；
 * 恢复时先 fetch 到远端内容 → 读成内存树 → 交给 restore.js 做计划。
 *
 * **镜像语义**：写入时会把工作树里多出来的文件删掉（远端/本地是"完整状态"而不是"增量"），
 * 但 `.git` 与 `.gitattributes` 永远不碰——前者是仓库本体，后者是我们用来禁掉行尾转换的护栏。
 */
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { dirExists, safeReadDir, walkFiles, writeFileAtomic } from './paths.js'

/** 永不删除、也不参与备份树比对的路径（相对工作树根）。 */
const PROTECTED = new Set(['.git', '.gitattributes'])

/**
 * 把备份树写进工作树，并删掉树里已经没有的文件。
 * @param {string} root 工作树根
 * @param {Map<string, Buffer>} files 相对路径 → 内容（相对路径用 `/`）
 * @returns {Promise<{ written: number, deleted: string[], unchanged: number }>}
 */
export async function syncWorkTree(root, files) {
  const written = []
  const unchanged = []
  for (const [rel, buffer] of files) {
    const target = path.join(root, ...rel.split('/'))
    let same = false
    try {
      const current = await readFile(target)
      same = current.equals(buffer)
    } catch {
      same = false
    }
    if (same) {
      unchanged.push(rel)
      continue
    }
    await writeFileAtomic(target, buffer)
    written.push(rel)
  }

  const deleted = []
  const wanted = new Set([...files.keys()])
  for (const entry of await walkFiles(root)) {
    const rel = entry.rel
    const top = rel.split('/')[0]
    if (PROTECTED.has(top)) continue
    if (!wanted.has(rel)) {
      await rm(entry.abs, { force: true })
      deleted.push(rel)
    }
  }

  return { written: written.length, deleted, unchanged: unchanged.length }
}

/**
 * 从磁盘工作树读回一份备份树。
 * 只读 `manifest.json` 里登记过的文件，外加 manifest 自己——这样工作树里万一混进别的东西，
 * 也不会被当成备份的一部分（**备份树是外部输入，宁可少读也不要多读**）。
 * @param {string} root 工作树根
 * @returns {Promise<{ files: Map<string, Buffer>, manifest: object|undefined, missing: string[] }>}
 */
export async function readBackupTree(root) {
  const files = new Map()
  if (!(await dirExists(root))) return { files, manifest: undefined, missing: [] }

  let manifest
  try {
    manifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'))
    files.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'))
  } catch {
    // 没有 manifest 就不是我们写的备份树；交给调用方判断（planRestore 会报"格式不认识"）
    return { files, manifest: undefined, missing: [] }
  }

  const missing = []
  const declared = Object.keys(manifest?.files ?? {})
  for (const rel of declared) {
    const target = path.join(root, ...rel.split('/'))
    try {
      files.set(rel, await readFile(target))
    } catch {
      missing.push(rel)
    }
  }

  // 有些关键文件可能没进 manifest（旧版本写的备份），补读一次
  for (const rel of ['README.md', 'workspaces.json']) {
    if (files.has(rel)) continue
    try {
      files.set(rel, await readFile(path.join(root, ...rel.split('/'))))
    } catch {
      // 没有就没有
    }
  }

  return { files, manifest, missing }
}

/** 工作树里当前有哪些顶层项（状态展示用）。 */
export async function listWorkTreeTop(root) {
  if (!(await dirExists(root))) return []
  return (await safeReadDir(root)).map((entry) => entry.name).sort()
}
