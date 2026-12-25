/**
 * 动作核心：工具层与（以后的）设置页共用的唯一实现。
 *
 * 两类动作，姿态完全一致——**默认只出计划，`apply: true` 才动手**：
 * - 审计（`getAudit`）：只读，不写任何东西，连隔离区目录都不建。
 * - 清理（`planCleanup` / `applyCleanup`）：把东西**搬进隔离区**（可逐字节还原），不是删除。
 * - 批次（`listQuarantine` / `restoreQuarantine` / `purgeQuarantine`）：还原；以及唯一的不可恢复动作——彻底清空。
 */
import { scanResidue, summarizeAudit } from './scan.js'
import {
  batchDir,
  listBatches,
  purgeBatch as purgeBatchDir,
  quarantineItems,
  quarantineSize,
  readBatch,
  restoreBatch as restoreBatchDir,
} from './quarantine.js'

/** 落在"安全"档的那几类——**只有它们允许批量清理**（设计文档第三节）。 */
export const SAFE_KINDS = ['dangling-link', 'old-install-log']

/**
 * `kinds` 只允许安全档。传别的类别时**拒绝并说明原因**。
 *
 * 以前这里是"直接替换成 SAFE_KINDS"：调用方传 `kinds: ['undeclared-package']` 会静默变成
 * "只清安全档"，看起来成功、实际一个都没动；更糟的是它让人以为"按类别清"这条路对危险档也成立。
 * 危险/需确认档只有一条合法路径：`targets` 逐个点名（人工确认过的路径）。
 */
function assertSafeKinds(kinds) {
  if (!kinds?.length) return
  const unsafe = kinds.filter((kind) => !SAFE_KINDS.includes(kind))
  if (!unsafe.length) return
  throw new Error(
    `refuse-unsafe-kind: ${unsafe.join('、')} 不属于安全档（只允许 ${SAFE_KINDS.join(' / ')}）。` +
    '这类必须用 targets 逐个点名（人工确认过的路径），不能按类别批量清。',
  )
}

/**
 * 自动（定时）清理每次**最多搬动多少个路径**（原则 7：自动动作必须有界）。
 *
 * 为什么要按"路径"而不是按"审计项"计数：一组断链可以含几百条链接（真机实测一组 247 条），
 * 按项计数等于没有上限。被上限截住的部分**留到下一轮**，并在证据里如实写明。
 */
export const MAX_TARGETS_PER_RUN = 200

/** 自动（定时）清理每次的**总量上限**（字节）。安全档里只有旧安装日志占空间。 */
export const MAX_BYTES_PER_RUN = 64 * 1024 * 1024

function fail(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } }
}

function succeeded(value) {
  return { ok: true, value }
}

/**
 * 只读审计：扫一遍 `$DSH_HOME`，按设计文档的分档表给出结果。
 * **不写任何东西**——连隔离区目录都不会创建。
 * @param {string} dshHome
 * @param {{ keepLogs?: number }} [options]
 */
export async function getAudit(dshHome, options = {}) {
  try {
    const audit = await scanResidue(dshHome, options)
    return succeeded(await decorate(audit, dshHome))
  } catch (error) {
    return fail('scan-failed', `审计失败：${String(error?.message ?? error)}`)
  }
}

/** 补上"这批东西现在能不能清"的信息（批次体积、已有隔离区占用）。 */
async function decorate(audit, dshHome) {
  const batches = await listBatches(dshHome)
  const size = await quarantineSize(dshHome)
  return {
    ...audit,
    summary: summarizeAudit(audit),
    quarantine: { batches: batches.length, bytes: size.bytes, files: size.files },
  }
}

/**
 * 挑出"这次要清哪些"。
 *
 * 点名（`targets`）时**必须把匹配不上的路径如实报出来**：审计结果随时间变化，调用方手里的路径
 * 可能已经不存在、或已经不是那个类别了。静默忽略会让人以为"12 个都清了"、实际只清了 11 个
 * 且毫不知情——这个坑真被踩过一次（路径少写了一层）。
 *
 * @param {object[]} items 审计结果里的项
 * @param {{ kinds?: string[], targets?: string[] }} [selection]
 * @returns {{ items: object[], unmatched: string[] }}
 */
export function selectItems(items, { kinds, targets } = {}) {
  // 先验类别：危险/需确认档不许按类别批量清（只能 targets 点名）
  assertSafeKinds(kinds)
  const wanted = kinds?.length ? new Set(kinds) : new Set(SAFE_KINDS)
  const explicit = targets?.length ? new Set(targets.map((item) => String(item))) : null
  if (explicit) {
    const matched = new Set()
    const chosen = []
    for (const item of items) {
      const kept = (item.targets ?? [item.path]).filter((target) => explicit.has(String(target)))
      if (!kept.length) continue
      for (const target of kept) matched.add(String(target))
      // 显式点名：不看档位（调用方明确知道自己在点什么），但隔离层还有一道拒收
      chosen.push({ ...item, targets: kept })
    }
    return { items: chosen, unmatched: [...explicit].filter((target) => !matched.has(target)) }
  }
  return { items: items.filter((item) => wanted.has(item.kind)), unmatched: [] }
}

/**
 * 出计划：要清什么、多少项、多少体积。**不动任何东西。**
 */
export async function planCleanup(dshHome, selection = {}) {
  try {
    assertSafeKinds(selection.kinds)
  } catch (error) {
    return fail('unsafe-kind', String(error?.message ?? error))
  }
  const audit = await scanResidue(dshHome, { keepLogs: selection.keepLogs })
  const { items: chosen, unmatched } = selectItems(audit.items, selection)
  const targets = chosen.flatMap((item) => item.targets ?? [item.path])
  return succeeded({
    kinds: selection.kinds?.length ? selection.kinds : SAFE_KINDS,
    items: chosen.length,
    targets: targets.length,
    bytes: chosen.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
    detail: chosen.map((item) => ({ kind: item.kind, tier: item.tier, label: item.label, count: item.targets?.length ?? 1, bytes: item.bytes ?? 0 })),
    // 点名了、但审计里找不到的路径：如实列出来，别让人以为"都清到了"
    unmatched,
    note: selection.note ?? null,
    // ⚠️ 这里**不能留 `undefined` 属性**：宿主要求工具返回值是"无损 JSON"，
    // 而 `{ kinds: undefined }` 序列化后那个键会消失、与原型不等 → 直接被判为非法输出。
    // 所以缺省值一律写成 `null`。
    selection: { kinds: selection.kinds ?? null, targets: selection.targets ?? null },
  })
}

/**
 * 真的清：搬进隔离区。**必须显式 `apply: true`**，且会重新扫一遍（不信调用方手里的旧清单）。
 */
export async function applyCleanup(dshHome, selection = {}) {
  try {
    assertSafeKinds(selection.kinds)
  } catch (error) {
    return fail('unsafe-kind', String(error?.message ?? error))
  }
  if (selection.apply !== true) {
    const plan = await planCleanup(dshHome, selection)
    if (!plan.ok) return plan
    return succeeded({ applied: false, plan: plan.value, message: '这是计划，还没有动任何东西（要真的清，请再调用一次并带上 apply: true）。' })
  }
  const audit = await scanResidue(dshHome, { keepLogs: selection.keepLogs })
  const { items: chosen, unmatched } = selectItems(audit.items, selection)
  if (!chosen.length) {
    return fail('nothing-to-clean', unmatched.length
      ? `你点名的 ${unmatched.length} 个路径在审计结果里都没匹配上（可能已不存在、或已经不是那个类别了）：\n${unmatched.join('\n')}`
      : '按这个选择没有找到可清的东西')
  }
  try {
    const { dir, manifest } = await quarantineItems(dshHome, chosen, { note: selection.note })
    return succeeded({
      applied: true,
      batch: manifest.id,
      dir,
      moved: manifest.totals.count,
      bytes: manifest.totals.bytes,
      links: manifest.totals.links,
      skipped: manifest.skipped,
      unmatched,
      entries: manifest.entries.map((entry) => ({ originalPath: entry.originalPath, kind: entry.kind, bytes: entry.bytes, residueKind: entry.residueKind })),
      message: `已搬进隔离区（批次 ${manifest.id}）：${manifest.totals.count} 项、${manifest.totals.bytes} 字节。要还原就用批次号，数据一个字节都没丢。`,
    })
  } catch (error) {
    return fail('quarantine-failed', `搬进隔离区失败：${String(error?.message ?? error)}`)
  }
}

/**
 * 从审计结果里挑出"定时清理这一轮能动的东西"：**只碰安全档**，且受两个硬上限约束。
 *
 * 三条不许破的规则（设计文档第九节）：
 * 1. `tier !== 'safe'` 或不属于 {@link SAFE_KINDS} 的项**一律不进结果**（危险/需确认档永远不动）；
 * 2. 搬动的路径总数 ≤ `maxTargets`；超出的留在原位（下一轮再说），并记进 `capped`；
 * 3. 计划总量 ≤ `maxBytes`；整项都放不下就跳过它（不为了清它而破总量上限）。
 *
 * 顺序沿用审计结果的顺序（安全档在前、同档按体积大的在前），所以同一份磁盘状态两次跑出的选择一致。
 *
 * @param {object[]} items 审计结果里的项
 * @param {{ maxTargets?: number, maxBytes?: number }} [limits]
 * @returns {{ items: object[], targets: number, bytes: number, groups: number, capped: {groups:number,targets:number,bytes:number,reason:string} }}
 */
export function boundSafeSelection(items, { maxTargets = MAX_TARGETS_PER_RUN, maxBytes = MAX_BYTES_PER_RUN } = {}) {
  const chosen = []
  const capped = {
    groups: 0,
    targets: 0,
    bytes: 0,
    reason: `超过每次上限（最多 ${maxTargets} 个路径 / ${maxBytes} 字节）的部分留到下一轮`,
  }
  let targets = 0
  let bytes = 0
  for (const item of items ?? []) {
    // ① 只认安全档：这一行是"危险/需确认档永不被自动清"的落点，改它之前先读设计文档第九节
    if (item?.tier !== 'safe' || !SAFE_KINDS.includes(item.kind)) continue
    const all = item.targets?.length ? item.targets : [item.path]
    const itemBytes = item.bytes ?? 0
    const room = Math.max(0, maxTargets - targets)
    // ② 总量上限（以及路径上限已满）：整项跳过，不做"半个目录"那种搬法
    if (room <= 0 || bytes + itemBytes > maxBytes) {
      capped.groups += 1
      capped.targets += all.length
      capped.bytes += itemBytes
      continue
    }
    // ③ 路径上限：一组断链可能很长（真机一组 247 条），只搬得下前 room 条，剩下的留在原位
    const kept = all.slice(0, room)
    if (kept.length < all.length) {
      capped.groups += 1
      capped.targets += all.length - kept.length
      capped.bytes += itemBytes
    }
    chosen.push(kept.length === all.length ? item : { ...item, targets: kept, count: kept.length })
    targets += kept.length
    bytes += itemBytes
  }
  return { items: chosen, targets, bytes, groups: chosen.length, capped }
}

/**
 * 定时清理**唯一允许的动作**：把安全档里挑得下的东西搬进隔离区。
 *
 * 与 `applyCleanup` 的区别（也是它存在的原因）：
 * - 不接受 `kinds` / `targets` —— **没有"点名清需确认档"这条路**，调用方改不了"只清安全档"这件事；
 * - 受 {@link MAX_TARGETS_PER_RUN} / {@link MAX_BYTES_PER_RUN} 两个硬上限约束；
 * - 返回值本身就能直接落盘当证据（清了几项、跳过几项、为什么）。
 *
 * 姿态不变：**搬进隔离区**（可逐字节还原），绝不删除。
 *
 * @param {string} dshHome
 * @param {{ maxTargets?: number, maxBytes?: number, keepLogs?: number, note?: string, now?: number|Date }} [options]
 */
export async function cleanSafeBounded(dshHome, { maxTargets, maxBytes, keepLogs, note, now } = {}) {
  try {
    const audit = await scanResidue(dshHome, { keepLogs })
    const untouchedDanger = audit.items.filter((item) => item.tier !== 'safe').length
    const selection = boundSafeSelection(audit.items, { maxTargets, maxBytes })
    const base = {
      applied: false,
      batch: null,
      dir: null,
      moved: 0,
      bytes: 0,
      links: 0,
      scanned: audit.items.length,
      untouchedDanger,
      planned: { groups: selection.groups, targets: selection.targets, bytes: selection.bytes },
      capped: selection.capped,
      skipped: [],
    }
    if (!selection.items.length) {
      return succeeded({ ...base, reason: 'no-safe-items' })
    }
    const { dir, manifest } = await quarantineItems(dshHome, selection.items, {
      note: note ?? null,
      ...(now ? { now: new Date(now) } : {}),
    })
    return succeeded({
      ...base,
      applied: true,
      reason: 'moved-into-quarantine',
      batch: manifest.id,
      dir,
      moved: manifest.totals.count,
      bytes: manifest.totals.bytes,
      links: manifest.totals.links,
      skipped: manifest.skipped,
    })
  } catch (error) {
    return fail('bounded-clean-failed', `定时清理失败：${String(error?.message ?? error)}`)
  }
}

/** 列出隔离区里的批次。 */
export async function listQuarantine(dshHome) {
  const batches = await listBatches(dshHome)
  const size = await quarantineSize(dshHome)
  return succeeded({ batches, bytes: size.bytes, files: size.files })
}

/**
 * 还原一个批次。默认只报告，`apply: true` 才真的搬回去；`force: true` 才允许覆盖原位已有的东西。
 */
export async function restoreQuarantine(dshHome, id, { apply = false, force = false } = {}) {
  if (!id) return fail('missing-batch', '要还原哪个批次？给批次号（用 residue_batches 列出）')
  let detail
  try {
    detail = await readBatch(dshHome, id)
  } catch (error) {
    return fail('no-such-batch', `没有这个批次：${id}（${String(error?.message ?? error)}）`)
  }
  if (apply !== true) {
    return succeeded({
      applied: false,
      batch: id,
      count: detail.manifest.entries.length,
      missing: detail.missing,
      entries: detail.manifest.entries.map((entry) => ({ originalPath: entry.originalPath, kind: entry.kind })),
      message: '这是还原计划，还没有动任何东西（要真的还原，请再调用一次并带上 apply: true）。',
    })
  }
  try {
    const result = await restoreBatchDir(dshHome, id, { force })
    return succeeded({
      applied: true,
      batch: id,
      restored: result.restored,
      failed: result.failed,
      message: `还原 ${result.restored.length} 项，失败 ${result.failed.length} 项。失败项留在隔离区里，数据没丢。`,
    })
  } catch (error) {
    return fail('restore-failed', `还原失败：${String(error?.message ?? error)}`)
  }
}

/**
 * 彻底清空一个批次。**唯一的不可恢复动作**，所以要求两个显式开关同时给。
 * 只销毁隔离区里已经搬进去的东西，不碰任何活数据。
 */
export async function purgeQuarantine(dshHome, id, { apply = false, confirm = false } = {}) {
  if (!id) return fail('missing-batch', '要清空哪个批次？给批次号')
  if (apply !== true || confirm !== true) {
    return fail('need-confirm', '彻底清空是**不可恢复**的动作：必须同时给 apply: true 与 confirm: true。' +
      '（如果只是想让它别占地方，先想清楚——还原只需要一步，清空之后就没有第二步了。）')
  }
  try {
    const result = await purgeBatchDir(dshHome, id)
    return succeeded({ ...result, dir: batchDir(dshHome, id), message: `已彻底清空批次 ${id}：销毁 ${result.purged.length} 项、回收 ${result.totals.bytes} 字节。` })
  } catch (error) {
    return fail('purge-failed', `清空失败：${String(error?.message ?? error)}`)
  }
}
