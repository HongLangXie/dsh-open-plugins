// 调度状态落盘：`<DSH_HOME>/guard-check/state.json`。
// 原子写（同目录 tmp + rename），读坏了兜底成空状态——插件加载不能因为状态文件坏掉而失败。
import { readFile, writeFile, rename, rm, mkdir } from 'node:fs/promises'
import path from 'node:path'

export function stateFile(dshHome) {
  return path.join(dshHome, 'guard-check', 'state.json')
}

/** 空状态（每次给新对象）。 */
export function emptyState() {
  return {
    lastKey: null,
    lastRunAt: null,
    lastSessionId: null,
    consecutiveFailures: 0,
    paused: false,
    pausedReason: null,
    lastError: null,
  }
}

export async function readState(dshHome) {
  try {
    const raw = await readFile(stateFile(dshHome), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyState()
    return { ...emptyState(), ...parsed }
  } catch {
    return emptyState()
  }
}

export async function writeState(dshHome, state) {
  const file = stateFile(dshHome)
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  try {
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}
