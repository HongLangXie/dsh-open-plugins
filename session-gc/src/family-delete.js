/**
 * 整族删除：把一个会话和它的全部子孙按**深度倒序**删掉。
 *
 * ## 为什么单独一个文件
 *
 * `delete-op.js` 负责"怎么删一个会话"（五处痕迹、隔离区、记账），
 * 本文件负责"按什么顺序删一族"。两者拆开之后，那个危险的文件（`delete-op.js`）
 * 仍然能在一屏内读完——这是插件规范第三节那条 450 行软线的用意。
 *
 * ## 为什么必须倒序
 *
 * 先把子孙搬走再删父会话。中途失败时，留下的是"父还在、部分子已被搬走"——
 * 使用者还能从父会话看到家族还在，隔离区里也能还原。
 * 反过来（先删父）一旦失败，留下的是"父没了、子还在"，那就是孤儿。
 *
 * 这正是 `@was35/dsh-reclaim` 的 `lib/family.js` 与
 * `better-dsh-session-deletetool` 的家族树都要处理的那种状态。
 *
 * ## 每个成员独立判活
 *
 * 族里任何一个成员这一刻是活的，`deleteOneSession` 会**单独跳过那一个**，
 * 不整族放弃。调用方（`retention.js` 第 6 道闸门）已经在选候选时整族判过一遍，
 * 所以这里再跳过通常意味着"选中之后它被加载了"——属于竞态保护。
 */
import { deleteOneSession } from './delete-op.js'

/**
 * 删**一整族**会话：按深度倒序，深的先删。
 *
 * @param {object} ctx
 * @param {object} options
 * @param {string} options.dshHome
 * @param {object[]} options.members 整族的会话（`inventory.listSessions()` 的条目）
 * @param {string} options.batchId
 * @param {boolean} [options.requireArchived] 是否要求每个成员都已归档（整族模式传 false）
 * @param {object[]} [options.tempEntries]
 * @param {boolean} [options.cleanTempFiles]
 * @returns {Promise<object>} 一族的结果
 */
export async function deleteSessionFamily(ctx, options) {
  const members = Array.isArray(options.members) ? options.members : []
  // 深的先删：delegationDepth 大的在前；没有深度的按 id 稳定排序。
  const ordered = [...members].sort((left, right) => {
    const dl = Number(left?.delegationDepth ?? 0)
    const dr = Number(right?.delegationDepth ?? 0)
    if (dr !== dl) return dr - dl
    return String(left?.id ?? '').localeCompare(String(right?.id ?? ''))
  })

  const records = []
  for (const member of ordered) {
    records.push(await deleteOneSession(ctx, {
      dshHome: options.dshHome,
      session: member,
      batchId: options.batchId,
      requireArchived: options.requireArchived === true,
      tempEntries: options.tempEntries,
      cleanTempFiles: options.cleanTempFiles,
    }))
  }

  const deleted = records.filter((record) => record.ok)
  const failed = records.filter((record) => !record.ok)
  return {
    ok: failed.length === 0,
    rootId: ordered[0]?.id ?? null,
    familySize: ordered.length,
    deleted: deleted.length,
    failed: failed.length,
    bytes: deleted.reduce((sum, record) => sum + (record.bytes ?? 0), 0),
    tempBytes: deleted.reduce((sum, record) => sum + (record.temp?.bytes ?? 0), 0),
    records,
    failures: failed.map((record) => ({
      sessionId: record.sessionId,
      blockers: record.blockers,
      error: record.error,
    })),
  }
}

/**
 * 把整族删除的一族结果压成一行证据（`schedule.js` 写进 `evidence.families`）。
 * @param {string} rootId
 * @param {object} family `deleteSessionFamily()` 的返回
 * @returns {object}
 */
export function familyEvidence(rootId, family) {
  return {
    rootId,
    size: family.familySize,
    deleted: family.deleted,
    failed: family.failed,
    bytes: family.bytes,
    tempBytes: family.tempBytes,
    failures: family.failures.slice(0, 10),
  }
}
