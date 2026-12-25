/**
 * `last.json` 的读写（自愈结论 + 快照结果的落盘）。
 *
 * 为什么单独一个文件：`index.js` 与 `snapshot-schedule.js` 都要写同一份台账，
 * 放在任一侧都会造成循环依赖；抽出来两边共用，口径只有一份。
 *
 * 两条纪律：
 * 1. **读失败返回 null**：台账不存在 / 坏掉都不该让调用方抛。
 * 2. **写失败不抛**：插件把宿主搞挂是最糟的结局（与 `src/profile.js` 同一口径）。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** 读上一次的结论；读不到/坏掉都返回 null。 */
export async function readLedger(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** 落盘（原子写；失败不管）。 */
export async function writeLedger(file, outcome) {
  try {
    await mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    await writeFile(tmp, `${JSON.stringify(outcome, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch {
    // 落盘失败不影响自愈本身
  }
}
