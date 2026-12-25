/**
 * 插件自己的落地读写：读 JSON、原子写 JSON。
 *
 * 为什么自己写这一份：**插件之间不许互相依赖**（`README.md` 1.3 第 2 条），
 * 所以不 import `git-backup` 的 paths.js。这里只有两个函数，够用即可。
 *
 * 原子写的理由与 git-backup 相同：先写同目录的临时文件再改名（同目录 → 不会跨盘，
 * 跨盘 rename 会 EXDEV），避免宿主被杀时留下半截 JSON 让下一次读取解析失败。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** 读 JSON；文件不存在返回 undefined（**不是错误**）。 */
export async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** 原子写 JSON（末尾带换行；**裸 JSON 对象**，不套信封）。 */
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
