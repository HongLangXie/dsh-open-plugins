/**
 * Reading and writing this plugin's own JSON files.
 *
 * Written locally rather than imported from another plugin: plugins must never
 * depend on each other (DSH 插件规范 第九节 第 1 条).
 *
 * Writes are atomic: a temporary file in the same directory is renamed over the
 * target. Same directory matters -- a cross-device rename fails with EXDEV --
 * and the rename keeps a killed host from leaving half a JSON file behind for
 * the next read to choke on.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Read JSON. A missing file is `undefined`, **not** an error. */
export async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** Atomically write JSON (trailing newline, bare object, no BOM). */
export async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const text = `${JSON.stringify(value, null, 2)}\n`
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  await writeFile(tmp, text, 'utf8')
  try {
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}
