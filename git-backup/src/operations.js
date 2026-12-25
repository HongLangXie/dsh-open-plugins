/**
 * 操作核心：备份、预览、恢复、状态的**唯一实现**。
 *
 * 为什么单独一层：这些动作有**两个调用方**——agent 工具（`tools.js`）与设置页（`panel.js`）。
 * 两份各写一遍必然分叉（例如"恢复默认只出计划"这条规则只在一处生效）。
 * 所以：本文件只做事情、返回普通对象；两个调用方只负责把结果翻译成人话或信封。
 *
 * 依赖方向：operations → (settings/token/collect/restore/git/worktree)，反向没有。
 */
import { hostname } from 'node:os'

import { BACKUP_FORMAT_VERSION, listSessions } from './paths.js'
import path from 'node:path'
import { installProfileDeps } from './install.js'
import { checkConfigured, mergeConfig, readSettings, workTreeDir, writeSettings } from './settings.js'
import { clearAutoPause, describeAuto, pauseAuto, readAutoState } from './auto-state.js'
import { clearToken, describeToken, readToken, writeToken } from './token.js'
import { collectBackup, manualFollowUps, sameContent } from './collect.js'
import { applyRestore, planRestore } from './restore.js'
// `describePlan` 只有一份实现，在 restore.js 里（它最懂计划对象的形状）。
// 这里转出去，是为了让工具层与界面层都从 operations 取，不必各自去 import restore。
export { describePlan } from './restore.js'
import { commitRolling, countCommits, ensureRepo, fetchAndReset, pinSnapshot, readRemoteManifest } from './git.js'
import { isValidBranchName } from './branch-name.js'
import { listRemoteBranches } from './branches.js'
import { guardPushTarget, probeRepoVisibility } from './repo-guard.js'
import { readBackupTree, syncWorkTree } from './worktree.js'
import { activeProfile, effectiveBranch, mergeSceneRestore, readSceneScope } from './scene-scope.js'

/**
 * 取当前生效的设置：盘上的 settings.json 优先，profile 传进来的只做兜底。
 * @param {string} dshHome
 * @param {object} configDefaults
 */
export async function loadSettings(dshHome, configDefaults = {}) {
  return mergeConfig(await readSettings(dshHome), configDefaults)
}

/**
 * 本机概况：有多少工作区、多少会话、工作树在哪。
 * @param {string} dshHome
 */
export async function localOverview(dshHome) {
  const sessions = await listSessions(dshHome)
  const workspaces = new Set()
  for (const session of sessions) if (session.cwd) workspaces.add(session.cwd)
  return { workspaces: [...workspaces], sessionCount: sessions.length }
}

/** 把失败包成统一形状，界面与工具都好处理。 */
function fail(code, message, details) {
  return { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } }
}

function succeed(value) {
  return { ok: true, value }
}

/**
 * 状态：配置、令牌、本机规模、远端概况。
 *
 * **`deep` 是"要不要去碰远端与本机会话"的开关，不是可有可无的调试参数**：
 *  - `deep: true`（默认，**agent 工具用它**）：照旧包含本机概况与远端查询（会 `git fetch` 整个备份分支、
 *    并扫一遍全部会话，几十 MB / 82 个会话时是秒级到十几秒）。工具是"人问一句才跑一次"，值得等。
 *  - `deep: false`（**设置页用它**）：只读盘上的本地信息（settings、自动备份状态、令牌是否已设置）。
 *    设置页每次打开都会调它，如果这里去 `fetch` 那 37 MB 的分支，页面就会长时间停在"读取中…"，
 *    使用者以为"退出去再进来内容全丢了"。所以这条路**一行 git / 网络都不碰**，
 *    `local` 与 `remote`/`remoteError` 的形状照旧给出去（值为 null），客户端不会崩。
 *
 * @param {object} ctx 宿主上下文（读令牌/凭据）
 * @param {{ dshHome: string, configDefaults?: object, lastAction?: object|null, deep?: boolean }} options
 * @returns {Promise<{ ok: true, value: object } | { ok: false, error: object }>}
 */
export async function getStatus(ctx, { dshHome, configDefaults = {}, lastAction = null, deep = true } = {}) {
  const settings = await loadSettings(dshHome, configDefaults)
  const check = checkConfigured(settings)
  // 自动备份的概况（**只读**）：设置页与状态工具都要显示"为什么没跑 / 下次什么时候"
  // 它只读 `<DSH_HOME>/git-backup/auto.json`，两条路都要有。
  const auto = describeAuto({ dshHome, settings, state: await readAutoState(dshHome) })

  // 令牌状态也只在本地（credentials 的 describeRecord，不发请求），设置页要拿它显示"已设置/未设置"
  const tokenInfo = settings.repoUrl
    ? await describeToken(ctx, settings.repoUrl)
    : { configured: false, key: '' }
  // 场景作用域：有场景配置时远端分支按场景隔离（<branch>/<sceneId>），预检/备份/恢复都走这条分支
  const scene = await readSceneScope(dshHome, activeProfile(settings))
  const branch = effectiveBranch(settings.branch, scene)

  // 浅读时这两块保持形状但空着：`null` 在界面/工具里就是"这次没查"，不会显示成 0
  let local = { workspaces: null, sessions: null }
  let remote = null
  let remoteError = null

  if (deep === true) {
    const overview = await localOverview(dshHome)
    local = { workspaces: overview.workspaces.length, sessions: overview.sessionCount }

    if (settings.repoUrl && branch) {
      try {
        const token = await readToken(ctx, settings.repoUrl)
        const dir = workTreeDir(dshHome, settings.repoUrl)
        await ensureRepo({ dir, url: settings.repoUrl, branch, token })
        const manifest = await readRemoteManifest({ dir, branch, token })
        remote = {
          commits: await countCommits({ dir, branch }),
          machine: manifest?.machine ?? null,
          time: manifest?.createdAt ?? null,
          sessions: manifest?.stats?.sessions ?? null,
          workspaces: manifest?.stats?.workspaces ?? null,
        }
      } catch (error) {
        remoteError = String(error?.message ?? error)
      }
    }
  }

  return succeed({
    repo: settings.repoUrl,
    branch: settings.branch,
    effectiveBranch: branch,
    scene: scene ? { id: scene.id, name: scene.name } : null,
    profile: settings.profile,
    includeSettings: settings.includeSettings,
    includeSkills: settings.includeSkills,
    includeRepoPlugins: settings.includeRepoPlugins,
    includeSessions: settings.includeSessions,
    // 设置页要拿它来回填"把 .credentials.yaml 也备份吗"那个开关，所以状态里必须有它
    includeCredentials: settings.includeCredentials,
    // 同款：设置页要回填"把 webview 的运行数据（站点登录态 / 历史 / 收藏）也备份吗"
    includeWebview: settings.includeWebview,
    // 自动备份：设置页要用它回填表单，工具要拿它报"为什么没跑"
    auto,
    tokenSet: tokenInfo.configured === true,
    tokenKey: tokenInfo.key ?? '',
    machine: hostname(),
    node: process.version,
    configured: check.ok,
    configMessage: check.ok ? '' : check.message,
    local,
    remote,
    remoteError,
    lastAction: lastAction?.action ?? null,
    lastResult: lastAction?.result ?? null,
    lastTime: lastAction?.time ?? null,
  })
}

/** 设置页与工具能改的字段（**唯一白名单**：漏一个症状是"改了没反应"）。 */
export const SETTING_KEYS = Object.freeze([
  'repoUrl', 'branch', 'profile',
  'includeSettings', 'includeSkills', 'includeRepoPlugins', 'includeSessions', 'includeCredentials', 'includeWebview',
  'autoBackup', 'autoIntervalMinutes', 'autoDaily', 'autoMode', 'autoSkipUnchanged',
])

/** 保存配置（仓库地址、分支、开关、自动备份触发条件）。令牌不在这里。 */
export async function saveConfig(dshHome, patch) {
  const allowed = {}
  for (const key of SETTING_KEYS) {
    if (patch && patch[key] !== undefined) allowed[key] = patch[key]
  }
  if (!Object.keys(allowed).length) return fail('nothing-to-save', '没有要保存的字段')
  // 改之前先看一眼：**"把总开关从关切到开"是使用者表达"重新启用"的最自然动作**，
  // 所以只有真的发生 false → true 这一跳才顺手解除暂停（不然每次自动保存都会把暂停抹掉）
  const before = await readSettings(dshHome)
  const saved = await writeSettings(dshHome, allowed)
  let resumed = false
  if (allowed.autoBackup === true && before.autoBackup !== true) {
    await clearAutoPause(dshHome)
    resumed = true
  }
  const check = checkConfigured(saved)
  return succeed({
    message: [
      check.ok ? '已保存，配置完整。' : `已保存。${check.message}`,
      resumed ? '自动备份已重新启用（失败计数清零）。' : '',
    ].filter(Boolean).join(''),
    settings: saved,
    resumedAutoBackup: resumed,
  })
}

/**
 * 解除自动备份的暂停（界面上的「重新启用」、工具 `git_backup_auto action=resume`）。
 * 暂停是"连错到上限自己停下"的结果，只有人明确说一句才恢复——这就是那句话的入口。
 */
export async function resumeAuto({ dshHome } = {}) {
  const state = await clearAutoPause(dshHome)
  return succeed({
    message: '自动备份已重新启用（失败计数清零）。到点条件满足时最多 1 分钟内会开始下一次自动备份；要立刻来一次就点「备份」。',
    state,
  })
}

/** 手动暂停自动备份（工具用；不改触发条件的设置）。 */
export async function suspendAuto({ dshHome, reason = '手动暂停' } = {}) {
  const state = await pauseAuto(dshHome, reason)
  return succeed({ message: `自动备份已暂停：${state.pausedReason}。（设置页点「重新启用」恢复）`, state })
}

/** 写令牌（界面用；agent 工具的 set 路径也走它）。 */
export async function setToken(ctx, dshHome, repoUrl, token) {
  const settings = repoUrl ? { repoUrl } : await loadSettings(dshHome)
  if (!settings.repoUrl) return fail('no-repo', '还没配置仓库地址，无法确定令牌属于哪个仓库')
  if (!token) return fail('empty-token', '令牌不能为空')
  await writeToken(ctx, settings.repoUrl, token)
  return succeed({ message: `已保存 ${settings.repoUrl} 的令牌（不会回显、不进备份）。` })
}

/** 清令牌。 */
export async function removeToken(ctx, dshHome, repoUrl) {
  const settings = repoUrl ? { repoUrl } : await loadSettings(dshHome)
  if (!settings.repoUrl) return fail('no-repo', '还没配置仓库地址')
  await clearToken(ctx, settings.repoUrl)
  return succeed({ message: `已清除 ${settings.repoUrl} 的令牌。` })
}

/**
 * 预览：远端有什么、本机将发生什么。**不动任何东西**（但如果工作树还没建过，会建它）。
 */
export async function previewBackup(ctx, { dshHome, configDefaults = {} }) {
  const settings = await loadSettings(dshHome, configDefaults)
  const check = checkConfigured(settings)
  if (!check.ok) return fail('not-configured', check.message)
  const scene = await readSceneScope(dshHome, activeProfile(settings))
  const branch = effectiveBranch(settings.branch, scene)

  const token = await readToken(ctx, settings.repoUrl)
  const dir = workTreeDir(dshHome, settings.repoUrl)
  await ensureRepo({ dir, url: settings.repoUrl, branch, token })
  await fetchAndReset({ dir, url: settings.repoUrl, branch, token })
  const remote = await readBackupTree(dir)

  // 预览也要把"这个远端谁能读"摆出来：用户很可能随手填了个公开仓库，
  // 而这份备份里**有会话正文**。先看见，再决定。
  const visibility = await probeRepoVisibility({ url: settings.repoUrl })
  const guard = guardPushTarget({ visibility })

  const local = await collectBackup(dshHome, {
    profile: settings.profile || undefined,
    includeSettings: settings.includeSettings,
    includeSkills: settings.includeSkills,
    includePlugins: settings.includeRepoPlugins,
    includeSessions: settings.includeSessions,
    includeCredentials: settings.includeCredentials,
    // webview 的运行数据（站点登录态 / 历史 / 收藏）：与 includeCredentials 是两个独立开关
    includeWebview: settings.includeWebview,
    scene,
    branch,
  })

  const sessionKey = (rel) => rel.split('/').slice(0, 3).join('/')
  const remoteSessions = new Set(Object.keys(remote.manifest?.files ?? {}).filter((rel) => rel.startsWith('sessions/')).map(sessionKey))
  const localSessions = new Set([...local.files.keys()].filter((rel) => rel.startsWith('sessions/')).map(sessionKey))
  const onlyRemote = [...remoteSessions].filter((key) => !localSessions.has(key))
  const onlyLocal = [...localSessions].filter((key) => !remoteSessions.has(key))

  return succeed({
    branch,
    scene: scene ? { id: scene.id, name: scene.name } : null,
    remoteManifest: remote.manifest
      ? {
        machine: remote.manifest.machine,
        createdAt: remote.manifest.createdAt,
        sessions: remote.manifest.stats?.sessions ?? null,
        workspaces: remote.manifest.stats?.workspaces ?? null,
      }
      : null,
    remoteMissing: remote.missing ?? [],
    localStats: local.manifest.stats,
    onlyRemote,
    onlyLocal,
    manualFollowUps: manualFollowUps(local.manifest),
    visibility,
    // 守卫的结论直接给出来，界面/工具据此提前警告（推送时还会再拦一次）
    pushAllowed: guard.ok,
    pushWarning: guard.ok ? (guard.warning ?? null) : guard.message,
  })
}

/**
 * 推送备份。
 * @param {'rolling'|'pin'} mode rolling=覆盖那个滚动提交；pin=固化一个新快照
 * @param {boolean} [skipIfUnchanged] 内容与远端**完全一致**时不做无意义的强推（自动备份用它；手动按钮不传）
 */
export async function pushBackup(ctx, { dshHome, configDefaults = {}, mode = 'rolling', message, skipIfUnchanged = false }) {
  const settings = await loadSettings(dshHome, configDefaults)
  const check = checkConfigured(settings)
  if (!check.ok) return fail('not-configured', check.message)
  const scene = await readSceneScope(dshHome, activeProfile(settings))
  const branch = effectiveBranch(settings.branch, scene)

  // **推送前先守卫**：这份备份含会话正文，推到匿名可读的仓库等于把对话公开。
  // 放在最前面（连 token 都还没读）是为了"不该做的事一行都别做"。
  const visibility = await probeRepoVisibility({ url: settings.repoUrl })
  const guard = guardPushTarget({ visibility })
  if (!guard.ok) return fail(guard.code, guard.message, { visibility })

  const token = await readToken(ctx, settings.repoUrl)
  const dir = workTreeDir(dshHome, settings.repoUrl)
  await ensureRepo({ dir, url: settings.repoUrl, branch, token })
  await fetchAndReset({ dir, url: settings.repoUrl, branch, token })

  // 判重要用**远端上一次的 manifest**。读不到就当"不能判重"（照常推送）——判重只是省事，
  // 不能变成"因为读不到所以不备了"。只在覆盖式上做：固化快照的语义是"标记一个位置"，内容没变也要留。
  let remoteManifest
  const judging = skipIfUnchanged === true && mode === 'rolling'
  if (judging) {
    try {
      remoteManifest = await readRemoteManifest({ dir, branch, token })
    } catch {
      remoteManifest = undefined
    }
  }

  const tree = await collectBackup(dshHome, {
    profile: settings.profile || undefined,
    includeSettings: settings.includeSettings,
    includeSkills: settings.includeSkills,
    includePlugins: settings.includeRepoPlugins,
    includeSessions: settings.includeSessions,
    includeCredentials: settings.includeCredentials,
    // webview 的运行数据（站点登录态 / 历史 / 收藏）：与 includeCredentials 是两个独立开关
    includeWebview: settings.includeWebview,
    scene,
    branch,
  })

  if (judging && sameContent(remoteManifest, tree.manifest)) {
    return succeed({
      mode,
      skipped: 'unchanged',
      commit: null,
      created: false,
      amended: false,
      written: 0,
      deleted: [],
      unchanged: tree.manifest.stats.contentFiles,
      stats: tree.manifest.stats,
      commits: await countCommits({ dir, branch }),
      manualFollowUps: manualFollowUps(tree.manifest),
    })
  }

  const sync = await syncWorkTree(dir, tree.files)
  const sceneTag = scene ? `[${scene.name}] ` : ''
  const finalMessage = message || `${sceneTag}备份 ${hostname()} ${new Date().toISOString()}`
  const committed = mode === 'pin'
    ? await pinSnapshot({ dir, branch, token, message: finalMessage })
    : await commitRolling({ dir, branch, token, message: finalMessage })
  const commits = await countCommits({ dir, branch })

  return succeed({
    mode,
    branch,
    scene: scene ? { id: scene.id, name: scene.name } : null,
    skipped: null,
    commit: committed?.commit ?? null,
    // `created === false` 表示"内容与上一条完全相同，没有产生新提交"——
    // 必须透出去，否则界面会谎报"已固化一个快照"（git.js 在无可提交内容时就是这么返回的）
    created: committed?.created ?? null,
    amended: committed?.amended ?? null,
    written: sync.written,
    deleted: sync.deleted,
    unchanged: sync.unchanged,
    stats: tree.manifest.stats,
    commits,
    manualFollowUps: manualFollowUps(tree.manifest),
  })
}

/**
 * 恢复。**默认只出计划**（`apply` 必须显式给 true）。
 * @param {object} options { mode, targetPath, profileOnly, overwriteSessions, apply }
 */
export async function restoreBackup(ctx, { dshHome, configDefaults = {}, ...options }) {
  const settings = await loadSettings(dshHome, configDefaults)
  const check = checkConfigured(settings)
  if (!check.ok) return fail('not-configured', check.message)
  const profile = activeProfile(settings)
  const scene = await readSceneScope(dshHome, profile)
  const branch = effectiveBranch(settings.branch, scene)

  const mode = ['rebuild', 'repath', 'merge'].includes(options.mode) ? options.mode : 'merge'
  if (mode === 'repath' && !options.targetPath) {
    return fail('missing-target', 'mode=repath 需要同时给 targetPath（新的工作区路径）')
  }

  const token = await readToken(ctx, settings.repoUrl)
  const dir = workTreeDir(dshHome, settings.repoUrl)
  await ensureRepo({ dir, url: settings.repoUrl, branch, token })
  await fetchAndReset({ dir, url: settings.repoUrl, branch, token })
  let tree = await readBackupTree(dir)
  if (!tree.manifest) {
    return fail('no-manifest', `远端分支 ${branch} 上没有认出我们的备份（缺 manifest.json，或格式版本不是 ${BACKUP_FORMAT_VERSION}）`)
  }
  if (scene) {
    const remoteScene = tree.manifest.scene?.id ?? null
    if (remoteScene !== scene.id) {
      return fail(
        'scene-mismatch',
        `远端分支 ${branch} 上的备份属于场景「${remoteScene ?? '未标记（旧版备份）'}」，当前场景是「${scene.name}」（${scene.id}），拒绝恢复以免混场景。`,
      )
    }
    // 依赖与本机合并：备份只带当前场景插件；本机别的场景的插件依赖保留（已安装但不启用）
    tree = await mergeSceneRestore(tree, { dshHome, scene, profile })
  }

  const plan = await planRestore(tree, {
    dshHome,
    mode,
    targetPath: options.targetPath,
    profileOnly: options.profileOnly === true,
    overwriteSessions: options.overwriteSessions === true,
  })

  if (options.apply !== true) {
    return succeed({
      applied: false,
      plan,
      manifest: tree.manifest,
      missing: tree.missing,
      profiles: profilesInTree(tree),
    })
  }
  const result = await applyRestore(plan, { dshHome })

  // **恢复的最后一步**：写回 `package.json` / 锁文件只是"声明"，第三方插件一个都还没装。
  // 使用者的场景是换机，所以必须能真的把它们装上——但这一步会跑 pnpm（重、会动 node_modules），
  // 所以**必须显式要求**（`installPlugins: true`），并在报告里如实转述成败。
  let installs
  if (options.installPlugins === true) {
    installs = await installRestoredProfiles({
      dshHome,
      tree,
      run: options.installRunner,
      timeoutMs: options.installTimeoutMs,
    })
  }

  return succeed({
    applied: true,
    branch,
    scene: scene ? { id: scene.id, name: scene.name } : null,
    plan,
    result,
    manifest: tree.manifest,
    missing: tree.missing,
    profiles: profilesInTree(tree),
    installs,
  })
}

/**
 * 检测：仓库连得上吗、谁能读、以及**要用的那个分支存不存在**。
 *
 * 为什么值得单独一个动作：配好仓库之后最容易卡住的两件事就是"地址/令牌不对"与"分支名写错"，
 * 而这两件事在真的推一次之前都看不出来（推失败时报的是 git 的原始错误，对使用者不友好）。
 *
 * **只读**：不提交、不推送，只 `ls-remote`。
 * @param {object} ctx 宿主上下文（用来读令牌）
 * @param {{ dshHome: string, configDefaults?: object }} options
 */
export async function checkRemote(ctx, { dshHome, configDefaults = {} }) {
  const settings = await loadSettings(dshHome, configDefaults)
  const check = checkConfigured(settings)
  if (!check.ok) return fail('not-configured', check.message)
  const scene = await readSceneScope(dshHome, activeProfile(settings))
  const branch = effectiveBranch(settings.branch, scene)

  // 先把"分支名写错"单独挑出来报：否则它会伪装成"仓库连不上"，把人带到错方向去（真机上踩过）。
  if (!isValidBranchName(branch)) {
    return fail('bad-branch', `分支名不合法：${branch}（只能用字母/数字/._-/，且不能以 - 开头）`)
  }

  const token = await readToken(ctx, settings.repoUrl)
  const dir = workTreeDir(dshHome, settings.repoUrl)
  try {
    await ensureRepo({ dir, url: settings.repoUrl, branch, token })
  } catch (error) {
    return fail('repo-unreachable', `仓库连不上（地址或令牌不对？）：${String(error?.message ?? error)}`)
  }

  const visibility = await probeRepoVisibility({ url: settings.repoUrl })
  const listing = await listRemoteBranches({ dir, token })
  if (!listing.ok) {
    return fail('repo-unreachable', `列不出远端分支（地址或令牌不对？）：${listing.failure}`)
  }

  const branchExists = listing.branches.includes(branch)
  return succeed({
    repoUrl: settings.repoUrl,
    branch,
    configuredBranch: settings.branch,
    scene: scene ? { id: scene.id, name: scene.name } : null,
    reachable: true,
    visibility,
    branches: listing.branches,
    branchExists,
    // 分支不存在**不是错误**——第一次推送本来就会创建它。这里只是"提前说清楚"，
    // 并给界面一个"要不要现在创建"的问句。
    advice: branchExists
      ? null
      : `分支 ${branch} 还不存在。第一次推送（覆盖式）会创建它；也可以直接用「创建该分支」。`,
  })
}

/**
 * 创建一个还不存在的分支。**用第一次备份去创建**——空分支对备份仓库没有意义。
 * 因此它走 `pushBackup`，公开仓库守卫等一系列约束一条不少。
 *
 * @param {object} ctx
 * @param {{ dshHome: string, configDefaults?: object, apply?: boolean, message?: string }} options
 */
export async function createBranch(ctx, { dshHome, configDefaults = {}, apply = false, message } = {}) {
  const checked = await checkRemote(ctx, { dshHome, configDefaults })
  if (!checked.ok) return checked
  const value = checked.value
  if (value.branchExists) {
    return fail('branch-exists', `分支 ${value.branch} 已经存在（远端现有：${value.branches.join('、') || '（没有分支）'}），不需要创建。`)
  }
  if (apply !== true) {
    return succeed({
      applied: false,
      branch: value.branch,
      visibility: value.visibility,
      message: `将创建分支 ${value.branch}：用一次覆盖式备份作为它的第一条提交。这是计划，还没有动任何东西。`,
    })
  }
  const pushed = await pushBackup(ctx, {
    dshHome,
    configDefaults,
    mode: 'rolling',
    message: message ?? `创建分支 ${value.branch}`,
  })
  if (!pushed.ok) return pushed
  return succeed({
    applied: true,
    branch: value.branch,
    commit: pushed.value.commit,
    commits: pushed.value.commits,
    message: `分支 ${value.branch} 已创建（第一条提交就是刚才这次备份，远端现有 ${pushed.value.commits} 条提交）。`,
  })
}

/**
 * 对备份树里出现过的每个 profile 跑一次安装。
 * 抽成独立函数是为了能**离线**验证接线（喂一棵合成树 + 假 runner），不必起真仓库。
 * @param {object} options
 * @param {string} options.dshHome
 * @param {{ files: Map<string, Buffer> }} options.tree
 * @param {(args: string[], options?: object) => Promise<object>} [options.run]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<Array<object>>}
 */
export async function installRestoredProfiles({ dshHome, tree, run, timeoutMs } = {}) {
  const installs = []
  for (const profile of profilesInTree(tree)) {
    const install = await installProfileDeps({
      dshHome,
      profileDir: path.join(dshHome, 'profiles', profile),
      run,
      timeoutMs,
    })
    installs.push({ profile, ...install })
  }
  return installs
}

/**
 * 备份树里出现过哪些 profile（`profile/<名字>/...` 的那些 `<名字>`）。
 * 从树的文件键推出来，不去依赖 plan 的形状——plan 是恢复层的内部结构，不该被这里耦合。
 * @param {{ files: Map<string, Buffer> }} tree
 * @returns {string[]}
 */
export function profilesInTree(tree) {
  const names = new Set()
  for (const rel of tree?.files?.keys?.() ?? []) {
    const matched = /^profile\/([^/]+)\//.exec(rel)
    if (matched) names.add(matched[1])
  }
  return [...names].sort()
}
