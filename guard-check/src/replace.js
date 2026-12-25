/**
 * The "fill the gap yourself" path: when a package is broken and its author has published
 * nothing for `staleDays`, waiting cannot fix it — so a new session takes the upstream
 * source, vendors it into this repository, and makes it work again.
 *
 * This module builds the work order and the license gate. It does not write code: the
 * session does. Bounded by the caller (one replacement per run, per-package cooldown).
 */
import { service } from './host.js'

/** Licenses the repository may vendor (README 1.4): permissive, no copyleft. */
export const ALLOWED_LICENSES = Object.freeze([
  'MIT', 'MIT-0', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'Unlicense', 'CC0-1.0',
])

/** Licenses that must never enter `plugins/` (README 1.4.1). */
export const FORBIDDEN_LICENSES = Object.freeze(['GPL-2.0', 'GPL-3.0', 'AGPL-3.0', 'LGPL-2.1', 'LGPL-3.0', 'SSPL-1.0', 'MPL-2.0', 'EPL-2.0'])

/** Normalize `license` (string or `{ type }`) to an SPDX-ish id. */
export function licenseId(value) {
  if (!value) return null
  const text = typeof value === 'string' ? value : typeof value?.type === 'string' ? value.type : null
  return text ? text.trim() : null
}

/** SPDX 后缀（`-only` / `-or-later` / `+`）对"能不能用"没有影响，归一掉再比对。 */
export function normalizeLicense(id) {
  return String(id ?? '')
    .trim()
    .replace(/\s+OR\s+.*$/i, '')
    .replace(/-(?:only|or-later)$/i, '')
    .replace(/\+$/, '')
    .trim()
}

/** 传染性家族按前缀判：真实 SPDX 里是 `AGPL-3.0-only`，精确匹配会漏。 */
const FORBIDDEN_FAMILY = /^(?:A?GPL|LGPL|SSPL|MPL|EPL|CDDL|CPL)(?:[-\d.]|$)/i

/**
 * @returns {{ok: boolean, reason: string}} `ok` means "a session may copy this code".
 */
export function licenseGate(license) {
  const id = licenseId(license)
  if (!id) return { ok: false, reason: '上游没有声明许可证 —— 按「保留所有权利」处理，只能读思路、不能复制代码' }
  const normalized = normalizeLicense(id)
  if (ALLOWED_LICENSES.includes(normalized)) return { ok: true, reason: `许可证 ${normalized} 允许 vendor` }
  if (FORBIDDEN_LICENSES.includes(normalized) || FORBIDDEN_FAMILY.test(normalized)) {
    return { ok: false, reason: `许可证 ${normalized} 是传染性的，不得进 plugins/` }
  }
  return { ok: false, reason: `许可证 ${normalized} 不在白名单内，需人工判断` }
}

/**
 * The task text handed to the replacement session. Written as a work order, not a chat:
 * the session may run in a fresh context with no memory of this plugin.
 *
 * @param {{name: string, installedVersion?: string, availableVersion?: string,
 *          upstream?: string|null, license?: string|null, broken: string[],
 *          repoPath?: string|null, silentDays?: number|null}} input
 */
export function replacementPrompt({ name, installedVersion, availableVersion, upstream, license, broken = [], repoPath, silentDays }) {
  const gate = licenseGate(license)
  const lines = [
    `# 任务：为损坏且无人维护的插件「${name}」做一份能用的替代`,
    '',
    '这是 guard-check 插件自动发起的**填补空缺**任务。触发条件：这个第三方包在本机已经损坏，',
    '而作者长期没有发布新版本，等更新等不到。',
    '',
    '## 事实',
    `- 包名：${name}${installedVersion ? `（本机装的是 ${installedVersion}）` : ''}`,
    `- 上游最新版本：${availableVersion ?? '未知'}`,
    `- 上游地址：${upstream ?? '未知'}`,
    `- 作者最近一次发布：${silentDays === null || silentDays === undefined ? '查不到（无法等待）' : `${silentDays} 天前`}`,
    `- 损坏表现：${broken.length ? broken.join('；') : '见下（探针判定失败）'}`,
    `- 许可证：${license ?? '未声明'} —— ${gate.reason}`,
    repoPath ? `- 仓库：${repoPath}` : '- 仓库：本会话工作区（应包含 deep-seek-harness-plug-in）',
    '',
    '## 硬约束（违反即停）',
    '1. **许可证闸门**：' + (gate.ok
      ? `通过（${gate.reason}）。必须保留上游 LICENSE 与版权头，并在插件 README 的「来源」节写明仓库地址、许可证、复制了哪一部分。`
      : `**未通过**：${gate.reason}。此时**不要复制任何代码**，只写一份「上游许可证不允许 vendor」的结论交回，然后结束。`),
    '2. 只按仓库 `docs/设计/插件规范.md` 与 `AGENTS.md` 动手；不要在 `reference/` 里开发，不要把参考料搬进 `plugins/`。',
    '3. 只动 `plugins/<目标插件>/` 与本任务需要的文档（README、设计文档、台账、归属表）；不要改别的插件、不要改宿主、不要动别人未提交的改动。',
    '4. 装进 profile 之前先跑 `pnpm run check` 与 `pnpm run test`，必须 0 错、全过；提交一律走 `pnpm run commit -- <显式路径> -- <信息文件>`（禁止 `git add -A`）。',
    '5. 拿不准就停下来问人，**不要猜**版本兼容，也**不要**加版本豁免绕过宿主兼容性检查（仓库铁律 7）。',
    '',
    '## 建议步骤',
    '1. 先读仓库根 `AGENTS.md`、`README.md`、`docs/设计/插件规范.md`，再读 `docs/设计/插件来源与归属.md` 与 `台账.md`。',
    `2. 取上游源码：优先 \`pnpm run pull <owner/repo>\`（不要 \`git clone\`）；自建骨架用 \`pnpm run new <名字>\`，不要手抄别的插件。`,
    '3. 判断能不能修：如果只是**本机组装问题**（依赖缺失、版本错位），优先修组装；确实要改代码才 vendor 进 `plugins/`。',
    '4. vendor 时：保留上游 LICENSE 与版权头，写 `OUR-PATCHES.md` 逐条记改动与理由，`package.json` 加 `dsh.vendored`，版本号用 `-vendored.N` 后缀。',
    '5. 用 `plugin_manager` 把这台机器上损坏的那个包换成本仓库这份（先卸再装 `link:`），装完自证工具可用。',
    '6. 收尾：`pnpm run catalog`、更新 `台账.md` 与 `docs/设计/插件来源与归属.md`、跑 check/test、按仓库规范提交。',
    '',
    '## 交回格式',
    '最后用 5-8 行说清：修好了没有 / 改了哪些文件 / check 与 test 的数字 / 装没装进 profile / 还剩什么要人定。',
  ]
  return lines.join('\n')
}

/**
 * Create the replacement session and deliver the work order.
 *
 * Mirrors the proven path in `orchestrator`: create → make sure the agent
 * exists → followup with a message that carries a real `id`. A message without `id`
 * corrupts the session (2026-10-15 incident), so this never builds a bare text prompt.
 */
export async function startReplacement({ ctx, workspace, prompt, title, agentPreset = '' }) {
  const controller = service(ctx, 'sessionController')
  if (!controller || typeof controller.create !== 'function') return { error: '宿主没有 sessionController.create' }
  let created
  try {
    created = await controller.create({
      workspaceId: workspace.workspaceId,
      ...(agentPreset ? { agentPreset } : {}),
    })
  } catch (error) {
    const sessionId = error?.details?.sessionId ?? error?.sessionId ?? null
    if (!sessionId) return { error: `建会话失败：${String(error?.message ?? error)}` }
    created = { sessionId }
  }
  const sessionId = created?.sessionId
  if (!sessionId) return { error: 'sessionController.create 没返回 sessionId' }
  if (typeof controller.rename === 'function') {
    await controller.rename({ sessionId, title }, AbortSignal.timeout?.(30_000)).catch(() => {})
  }
  const requestId = `guard-check-replace-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  if (typeof controller.prompt !== 'function') return { sessionId, error: '宿主没有 sessionController.prompt（会话已建但任务没投递）' }
  try {
    await controller.prompt(
      { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: prompt }] },
      AbortSignal.timeout?.(60_000),
    )
  } catch (error) {
    return { sessionId, error: `投递失败：${String(error?.message ?? error)}` }
  }
  return { sessionId }
}
