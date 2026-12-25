/**
 * 记账：事故要**活过一次重启**。
 *
 * 设计说明第五节。为什么必须落盘：崩溃/重启之后"上一次是怎么停的"才是最有用的信息；
 * 进程内记忆一崩就没了，而使用者抱怨的正是"停了没人知道"。
 *
 * 三条纪律：
 * 1. **同一事故只记一次**（同会话 + 同轮 + 同类）；
 * 2. 内存与磁盘都只留最近 `KEEP` 条（环形），文件不会无限长；
 * 3. **读不到就放行**：文件坏了/字段没了，只当作"没有记录"，绝不抛异常把宿主搞挂。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** 保留多少条（内存与磁盘同一个上限）。 */
export const KEEP = 200

/** journal 文件路径：`<DSH_HOME>/sentinel/journal.json`。 */
export function journalFile(dshHome) {
  return path.join(dshHome, 'sentinel', 'journal.json')
}

/** 事故的唯一身份（用来去重）。 */
export function incidentKey(incident) {
  return `${incident.sessionId ?? '-'}|${incident.turn ?? '-'}|${incident.kind}`
}

/**
 * 读 journal。任何问题都返回空账本（**不抛**）。
 * @returns {Promise<{ version: number, incidents: object[] }>}
 */
export async function readJournal(dshHome) {
  try {
    const text = await readFile(journalFile(dshHome), 'utf8')
    const parsed = JSON.parse(text)
    const incidents = Array.isArray(parsed?.incidents) ? parsed.incidents.filter((item) => item && typeof item === 'object') : []
    return { version: 1, incidents: incidents.slice(-KEEP) }
  } catch {
    return { version: 1, incidents: [] }
  }
}

/** 原子写（先写 `.tmp` 再 rename，避免读到写了一半的文件）。 */
export async function writeJournal(dshHome, journal) {
  const file = journalFile(dshHome)
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  const payload = { version: 1, incidents: (journal.incidents ?? []).slice(-KEEP) }
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
  return payload
}

/**
 * 记账器：内存里一份，写入时顺手去重与截断。
 * @param {object} options
 * @param {string} options.dshHome
 * @param {(incident: object) => void} [options.onRecord] 记下一条时回调（用来打日志/上报）
 */
export function createJournal({ dshHome, onRecord } = {}) {
  /** @type {object[]} */
  let incidents = []
  const seen = new Set()
  let loaded = false
  let writeChain = Promise.resolve()

  async function load() {
    if (loaded) return
    const journal = await readJournal(dshHome)
    incidents = journal.incidents
    for (const incident of incidents) seen.add(incidentKey(incident))
    loaded = true
  }

  /** 记一条。返回"真的记下了吗"（重复的返回 false）。 */
  async function record(incident) {
    await load()
    const key = incidentKey(incident)
    if (seen.has(key)) return false
    seen.add(key)
    const entry = { at: new Date().toISOString(), ...incident }
    incidents.push(entry)
    if (incidents.length > KEEP) {
      const dropped = incidents.splice(0, incidents.length - KEEP)
      for (const item of dropped) seen.delete(incidentKey(item))
    }
    // 串行化写入，避免并发写互相覆盖
    writeChain = writeChain.then(() => writeJournal(dshHome, { incidents })).catch(() => {})
    await writeChain
    try {
      onRecord?.(entry)
    } catch {
      // 回调出错不影响记账
    }
    return true
  }

  /** 只读快照（新的在前）。 */
  async function list({ limit = 50 } = {}) {
    await load()
    return incidents.slice(-limit).reverse()
  }

  /** 清空（界面上的"清空账本"）：内存与磁盘一起。 */
  async function clear() {
    incidents = []
    seen.clear()
    loaded = true
    writeChain = writeChain.then(() => writeJournal(dshHome, { incidents: [] })).catch(() => {})
    await writeChain
  }

  return { record, list, clear, load }
}

/**
 * 上次进程留下的"没跑完"的事故——启动时报给使用者听。
 * 判据：账本里**高严重度**的事故（它们代表"这轮真的没跑完"）。
 */
export function unfinishedFrom(incidents) {
  return (incidents ?? []).filter((incident) => incident?.severity === 'high')
}
