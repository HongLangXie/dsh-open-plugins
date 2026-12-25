// 一次自检的完整动作：进程内体检 → 建会话 → 投递结论任务 → 等它跑完 → 归档。
// 体检不再 spawn 任何外部脚本：判据在 `./check.js` 里，插件自包含（2026-11-03 起不再需要仓库路径）。
// 全部宿主服务走 ctx.get（软依赖）：缺哪个就返回人话失败，绝不让插件加载失败。
import path from 'node:path'
import { buildReport } from './check.js'
import { planRun, afterFailure, afterSuccess } from './plan.js'
import { normalizeSettings, readSettings } from './settings.js'
import { readState, writeState } from './state.js'
import { waitSessionIdle } from './host.js'
import { runUpdatePhase } from './phase.js'
import { runCompatPhase } from './compat.js'

/** 等会话跑完的轮询间隔。 */
const POLL_MS = 5000
/** 投递给模型的输出上限，避免把几 MB 塞进上下文。 */
const MAX_REPORT_CHARS = 4000

/** profile 目录：优先用宿主给的环境变量，否则按 DSH_HOME + profile 名拼。 */
export function resolveProfileDir(dshHome) {
  const explicit = process.env.DSH_PROFILE_DIR
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
  const name = process.env.DSH_PROFILE
  return path.join(dshHome, 'profiles', typeof name === 'string' && name.trim() ? name.trim() : 'desktop')
}

function service(ctx, key) {
  if (typeof ctx?.get !== 'function') return null
  try {
    return ctx.get(key) ?? null
  } catch {
    return null
  }
}

function signal(ms) {
  try {
    if (typeof AbortSignal?.timeout === 'function') return AbortSignal.timeout(ms)
  } catch {
    // 落到下面
  }
  try {
    return new AbortController().signal
  } catch {
    return undefined
  }
}

/** 取工作区快照（第一帧就够，读完整量即可退出）。 */
async function listWorkspaces(ctx) {
  const controller = service(ctx, 'workspaceController')
  if (!controller || typeof controller.follow !== 'function') return null
  const stream = await controller.follow(signal(15000))
  if (!stream) return null
  for await (const frame of stream) {
    const value = frame?.value ?? frame
    if (Array.isArray(value?.items)) return value.items
  }
  return []
}

function pickWorkspace(items, wantedPath) {
  if (!Array.isArray(items) || items.length === 0) return null
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  if (wantedPath) {
    const hit = items.find((w) => norm(w.path) === norm(wantedPath))
    if (hit) return hit
  }
  return items[0]
}

/**
 * The task text handed to the summary session.
 *
 * `report` is `{ ok, text }` — interpolating the object directly put the literal string
 * "[object Object]" into every self-check session (a real defect, seen in
 * session-7600f967 on 2026-11-12: the model spent its answer saying the payload was
 * unreadable). Always read `.text`.
 */
export function summaryPrompt(report) {
  const text = typeof report === 'string' ? report : String(report?.text ?? '')
  return [
    '这是一次**自动自检**（guard-check 插件在你之前已经跑完了命令行检查，结果附在下面）。',
    '你的任务只有一件：用 3-5 行说清楚——①第三方插件有没有变化 ②功能探针有没有失败 ③要不要人处理。',
    '**不要调用任何工具，不要读写文件，不要改动任何东西。**回答完就结束。',
    '',
    '检查输出：',
    text,
  ].join('\n')
}

/**
 * 起会话并投递自检任务。
 * @returns {Promise<{sessionId?: string, error?: string}>}
 */
async function startSession(ctx, { workspace, settings, report }) {
  const controller = service(ctx, 'sessionController')
  if (!controller || typeof controller.create !== 'function') return { error: '宿主没有 sessionController.create' }

  const created = await controller.create({
    workspaceId: workspace.workspaceId,
    ...(settings.agentPreset ? { agentPreset: settings.agentPreset } : {}),
  })
  const sessionId = created?.sessionId
  if (!sessionId) return { error: 'sessionController.create 没返回 sessionId' }

  // 给会话一个能认出来的标题，归档后翻列表也知道它是什么（create 本身不接受标题）。
  if (typeof controller.rename === 'function') {
    const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
    await controller.rename({ sessionId, title: `第三方插件自检 ${stamp}` }, signal(30_000)).catch(() => {})
  }

  const prompt = summaryPrompt(report)

  const requestId = `guard-check-${Date.now()}`
  if (typeof controller.prompt === 'function') {
    // prompt 的第二个参数是必需 signal：宿主内部会 signal.throwIfAborted()，不给就抛。
    await controller.prompt(
      {
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      },
      signal(60_000),
    )
  } else {
    return { sessionId, error: '宿主没有 sessionController.prompt（会话已建但任务没投递）' }
  }
  return { sessionId }
}

/** 等会话跑完：优先用宿主 `sessionController.wait`（事件驱动、带原因），没有才退回轮询 list。 */
async function waitUntilIdle(ctx, sessionId, minutes) {
  const controller = service(ctx, 'sessionController')
  if (!controller) return { idle: false, reason: 'no-session-controller' }
  return waitSessionIdle(controller, sessionId, minutes * 60 * 1000, { pollMs: POLL_MS })
}

async function archiveSession(ctx, sessionId) {
  const controller = service(ctx, 'workspaceController')
  if (!controller || typeof controller.archiveSession !== 'function') {
    return { archived: false, error: '宿主没有 workspaceController.archiveSession' }
  }
  try {
    await controller.archiveSession({ sessionId, stopActivity: true })
    return { archived: true }
  } catch (error) {
    return { archived: false, error: String(error?.message ?? error) }
  }
}

/** 环境不就绪：记账（会被连错 3 次暂停正常兜住），不要每 60 秒重扫一遍。 */
async function notReady(reason, ctx, dshHome, state, now) {
  await writeState(dshHome, afterFailure({ state, error: reason, now: now() })).catch(() => {})
  return { ran: false, reason }
}

/**
 * 跑一轮：到点才跑、跑完落状态、失败计数到 3 就暂停。
 *
 * @param {object} options
 * @param {object} options.ctx 宿主 ctx
 * @param {string} options.dshHome
 * @param {object} [options.patchSettings] profile 里的 config（当兜底默认值）
 * @param {Function} [options.now] 假时钟（测试用）
 * @param {boolean} [options.force] 忽略「到点没有」，直接跑一次
 * @returns {Promise<object>} 这一轮的结果（人话）
 */
export async function runOnce({ ctx, dshHome, patchSettings = {}, now = () => new Date(), force = false }) {
  // 必须走 normalizeSettings：直接 merge 会让没写进盘上的字段变成 undefined
  // （waitMinutes 少了 → 等会话那一步被跳过，会话还没跑完就被归档）。
  const disk = await readSettings(dshHome)
  const settings = normalizeSettings({ disk, patch: patchSettings })
  const state = await readState(dshHome)
  const plan = force
    ? { due: true, key: `manual:${now().toISOString()}`, reason: '手动触发' }
    : planRun({ settings, state, now: now() })
  if (!plan.due) return { ran: false, reason: plan.reason }

  const profileDir = resolveProfileDir(dshHome)
  const built = await buildReport({ dshHome, profileDir })
  const workspaces = await listWorkspaces(ctx)
  // "No workspace" is a real failure: returning quietly here made the 60s tick scan every
  // package fingerprint again, forever, without ever tripping the pause.
  if (workspaces === null) return await notReady('宿主没有 workspaceController，起不了会话', ctx, dshHome, state, now)
  // 体检不让人选"在哪儿跑"：优先宿主给的工作区路径，否则用第一个。
  const workspace = pickWorkspace(workspaces, process.env.DSH_WORKSPACE)
  if (!workspace) return await notReady('没有可用工作区', ctx, dshHome, state, now)

  // 先体检、再谈更新：先知道谁坏了，才谈升谁、替谁。
  // DSH 升版后的「版本门槛」排在更新之前：不先让它能加载，谈升级没有意义。
  const compat = await runCompatPhase({
    dshHome,
    profileDir,
    settings,
    now: now(),
    ctx,
  }).catch((error) => ({
    text: `\n版本适配失败：${String(error?.message ?? error)}`,
    adapted: [],
    needRestart: [],
    reports: [],
    exemption: null,
    ok: false,
  }))

  const phase = await runUpdatePhase({
    ctx,
    dshHome,
    profileDir,
    built,
    settings,
    now: now(),
    workspaces,
  }).catch((error) => ({
    text: `更新阶段失败：${String(error?.message ?? error)}`,
    applied: [],
    failed: [{ name: '(更新阶段)', stage: 'phase', error: String(error?.message ?? error) }],
    replaced: [],
    skipped: [],
    rows: [],
  }))

  const reportText = [built.text, compat.text, phase.text].filter(Boolean).join('\n')
  const failures = built.problems.length + (phase.failed?.length ?? 0)
  const report = { ok: failures === 0, text: reportText.slice(-MAX_REPORT_CHARS) }

  const started = await startSession(ctx, { workspace, settings, report })
  if (started.error && !started.sessionId) {
    await writeState(dshHome, afterFailure({ state, error: started.error, now: now() }))
    return { ran: false, reason: started.error }
  }

  // 任务没投递出去时不要干等（以前这里会等满 waitMinutes 再归档）。
  const idle = started.error ? { idle: false, reason: 'prompt-failed' } : await waitUntilIdle(ctx, started.sessionId, settings.waitMinutes)
  const archived = settings.archive ? await archiveSession(ctx, started.sessionId) : { archived: false, error: null }
  const notes = []
  if (!report.ok) notes.push(`体检/更新有 ${failures} 项失败`)
  if (started.error) notes.push(`会话任务没投递：${started.error}`)
  if (!idle.idle && !started.error) notes.push(`会话 ${settings.waitMinutes} 分钟内没跑完（${idle.reason}），仍按归档处理`)
  if (archived.error) notes.push(`归档失败：${archived.error}`)
  if (phase.applied?.length) notes.push(`已自动更新 ${phase.applied.length} 个插件`)
  if (phase.failed?.length) notes.push(`更新失败 ${phase.failed.length} 个`)
  if (phase.replaced?.length) notes.push(`已起自建会话 ${phase.replaced.length} 个`)
  if (compat?.needRestart?.length) notes.push(`已适配 ${compat.needRestart.length} 个插件的版本门槛，需重启一次生效：${compat.needRestart.join('、')}`)
  if (compat?.exemption?.granted?.length) notes.push(`已临时放行 ${compat.exemption.granted.length} 个被版本门槛挡住的插件（宿主精确版本豁免，崩了由 crash-guard 只关它）`)
  if (compat?.exemption?.failed?.length) notes.push(`临时放行失败 ${compat.exemption.failed.length} 个`)
  if (compat?.exemption?.revoked?.length) notes.push(`已自动移除过期管理 ${compat.exemption.revoked.length} 个（版本已符合/已升级/已卸载，撤销了它们的豁免）`)
  if (compat?.exemption?.cleanupErrors?.length) notes.push(`清理过期豁免有 ${compat.exemption.cleanupErrors.length} 条失败`)


  await writeState(dshHome, afterSuccess({ state, key: plan.key, now: now(), sessionId: started.sessionId, manual: force }))
  return {
    ran: true,
    reason: plan.reason,
    sessionId: started.sessionId,
    workspace: workspace.title ?? workspace.path,
    archived: archived.archived,
    notes,
  }
}
