/**
 * 把恢复计划打印成人能看懂的中文摘要（**纯函数**，不读盘、不写盘）。
 *
 * 为什么从 restore.js 搬出来：那个文件正好顶在 600 行上限（README.md 1.3），
 * 往里加 webview 恢复的一点点代码就会超标。搬出来以后 `restore.js` 仍然 re-export 它，
 * 所以 `import { describePlan } from './restore.js'`（工具层、设置页、测试）一行都不用改。
 *
 * 摘要必须**如实**：计划里带了 Buffer（`plan.sessions[].files[].content`），
 * 打印计划只能用这里，不要 `JSON.stringify(plan)`。
 */
import path from 'node:path'

/** 摘要里每个列表最多列几条，超出用"…还有 N 条"收尾，避免刷屏。 */
const SUMMARY_LIMIT = 20

/** 把计划打印成人能看懂的中文摘要。 */
export function describePlan(plan) {
  const lines = []
  lines.push(`恢复计划（模式：${plan.modeLabel} ${plan.mode}${plan.profileOnly ? '，只恢复插件/配置' : ''}）`)
  lines.push(`目标 DSH_HOME：${plan.dshHome}`)
  if (plan.targetPath) lines.push(`重新指定的工作区路径：${plan.targetPath}`)
  lines.push(`会话覆盖策略：${plan.overwriteSessions ? '允许覆盖同名会话' : 'add-only（已存在的不覆盖）'}`)

  if (!plan.profileOnly) {
    lines.push('')
    lines.push(`工作区（新建 ${plan.counts.workspacesCreate} / 并入 ${plan.counts.workspacesMerge}）：`)
    if (!plan.workspaces.length) lines.push('  （无）')
    for (const item of plan.workspaces.slice(0, SUMMARY_LIMIT)) {
      const verb = item.action === 'create' ? '新建' : item.changed ? '并入' : '无需改动'
      const added = item.added?.length ? `，新增会话 ${item.added.length} 个` : ''
      lines.push(`  - [${verb}] ${item.path}  会话合计 ${item.sessionIds.length} 个${added}`)
    }
    if (plan.workspaces.length > SUMMARY_LIMIT) lines.push(`  …还有 ${plan.workspaces.length - SUMMARY_LIMIT} 个工作区`)

    lines.push('')
    lines.push(`会话（导入 ${plan.counts.sessionsImport} / 覆盖 ${plan.counts.sessionsOverwrite} / 跳过 ${plan.counts.sessionsSkipped}）：`)
    if (!plan.sessions.length) lines.push('  （无）')
    for (const item of plan.sessions.slice(0, SUMMARY_LIMIT)) {
      const route = item.cwd === item.targetCwd ? item.bucket : `${item.bucket}（cwd ${item.cwd ?? '无'} → ${item.targetCwd}）`
      lines.push(`  - [${item.action === 'import' ? '导入' : '覆盖'}] ${item.id} → ${route}`)
    }
    if (plan.sessions.length > SUMMARY_LIMIT) lines.push(`  …还有 ${plan.sessions.length - SUMMARY_LIMIT} 个会话`)
    for (const item of plan.skippedSessions) lines.push(`  - [跳过] ${item.id}：${item.reason}`)

    if (plan.registry) {
      lines.push('')
      lines.push(
        plan.registry.changed
          ? `工作区注册表：${plan.registry.file} 将被改写（原文件备份为 ${path.basename(plan.registry.backupTo ?? '（不存在，无需备份）')}）`
          : `工作区注册表：${plan.registry.file} 无需改动，不写盘`,
      )
    }
  }

  lines.push('')
  lines.push(`profile 文件（${plan.profileFiles.length}）：`)
  if (!plan.profileFiles.length) lines.push('  （无）')
  for (const item of plan.profileFiles.slice(0, SUMMARY_LIMIT)) {
    lines.push(`  - ${item.from} → ${item.to}${item.backupTo ? `（原文件备份为 ${path.basename(item.backupTo)}）` : ''}`)
  }
  if (plan.profileFiles.length > SUMMARY_LIMIT) lines.push(`  …还有 ${plan.profileFiles.length - SUMMARY_LIMIT} 个文件`)
  for (const item of [...plan.settingsFiles, ...(plan.credentialFiles ?? [])]) lines.push(`  - ${item.from} → ${item.to}${item.sidecar ? `（本机已有凭据文件，未覆盖，另存为 ${path.basename(item.to)}）` : ''}`)
  // webview 的会话快照/站点账本：本机已有同名文件时也是"另存 sidecar"，这一点要在计划里说清
  for (const item of plan.webviewFiles ?? []) lines.push(`  - ${item.from} → ${item.to}${item.sidecar ? `（本机已有同名文件，未覆盖，另存为 ${path.basename(item.to)}）` : ''}`)
  // engram 记忆同理：本机已有同名文件时只另存 sidecar，不覆盖本机记忆
  for (const item of plan.engramFiles ?? []) lines.push(`  - ${item.from} → ${item.to}${item.sidecar ? `（本机已有同名文件，未覆盖，另存为 ${path.basename(item.to)}）` : ''}`)
  for (const item of plan.skillFiles.slice(0, SUMMARY_LIMIT)) lines.push(`  - ${item.from} → ${item.to}`)
  if (plan.skillFiles.length > SUMMARY_LIMIT) lines.push(`  …还有 ${plan.skillFiles.length - SUMMARY_LIMIT} 个技能文件`)

  lines.push('')
  lines.push(`需要人工处理（${plan.manualActions.length}）：`)
  if (!plan.manualActions.length) lines.push('  （无）')
  for (const item of plan.manualActions) {
    lines.push(`  - profile ${item.profile} 的 ${item.name}：${item.spec ? `${item.spec} —— ` : ''}${item.reason}`)
  }
  if (plan.ignored.length) {
    lines.push('')
    lines.push(`备份里这些内容本模块不写回（${plan.ignored.length}）：`)
    for (const item of plan.ignored.slice(0, SUMMARY_LIMIT)) lines.push(`  - ${item.from}：${item.reason}`)
    if (plan.ignored.length > SUMMARY_LIMIT) lines.push(`  …还有 ${plan.ignored.length - SUMMARY_LIMIT} 条`)
  }
  return lines.join('\n')
}
