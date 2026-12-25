/**
 * 恢复：把备份树还原到一台机器的 `$DSH_HOME`。
 *
 * 这个模块只做两件事，且**永远分开**：算（{@link planRestore}）与动（{@link applyRestore}）。
 * 分开的理由是设计文档第六节第 5 条：恢复是覆盖用户数据的操作，必须先让人看见
 * "将新增哪些工作区、导入哪些会话、跳过哪些"，再决定动不动手。
 *
 * 三条硬约束在这里落地：
 *
 * 1. **add-only**：会话按 id 去重，本机已存在的不覆盖（除非 `overwriteSessions: true`）。
 *    会话有**两个落点**——物理目录 `sessions/<桶>/<encodeSegment(id)>/` 与注册表里的
 *    `sessionIds`——两处都要写；只写一处，DSH 那边的症状就是"会话看不见"。
 * 2. **写注册表前先备份原文件**（`workspace.json.bak-<时间戳>`），profile 的 `package.json` 同理。
 *    合并时 `global.workspaceIds` / `archivedSessionIds` / `pinnedSessionIds` 取并集，
 *    `unit` 与 `tables` 的其它字段一个字节不动。
 * 3. **备份树是外部输入**（远端仓库内容）：每个写回本机的路径都要过 `isInside(dshHome, target)`，
 *    越界一律**抛错**，不静默跳过——静默跳过会让人以为恢复成功了。
 *
 * 计划对象是**自足**的：它带着将要写入的 Buffer（`content`），`applyRestore` 不再回头读备份树。
 * 于是"计划 → 应用"之间就算备份目录被改动，也不会写出半新半旧的结果。
 * 正因为带了 Buffer，**打印计划请用 {@link describePlan}**，不要 `JSON.stringify(plan)`。
 *
 * 工作区那一半的规则（谁跟谁是同一个工作区、`sessionIds` 怎么并）在 `restore-workspaces.js` 里，
 * 那边是纯计算，这边只管路径校验与落盘。
 *
 * 零依赖：只用 node: 内置模块 + 本目录的 paths.js。
 */
import path from 'node:path'

import {
  compress,
  compressionOf,
  copyFileAtomic,
  decodeSegment,
  decompress,
  dirExists,
  encodeSegment,
  fileExists,
  isInside,
  listSessions,
  parseGenerationLogFilename,
  projectKey,
  readJson,
  resolveDshHome,
  sessionRoot,
  writeFileAtomic,
  writeJsonAtomic,
} from './paths.js'
import { buildNextRegistry, planWorkspaces } from './restore-workspaces.js'
// patch 的结构判据与 crash-guard 自愈共用同一个函数；profile 文件名白名单与采集端共用同一份常量。
import { isValidPatchList } from './yaml.js'
import { PROFILE_FILES } from './collect.js'
// 摘要与 webview 那两半各自一个文件（本文件顶在 600 行上限）；describePlan 在这里**转出去**，
// 于是 `import { describePlan } from './restore.js'` 的调用方一行都不用改。
import { describePlan } from './restore-describe.js'
import { applyWebviewFiles, planWebviewFiles } from './webview-data.js'
import { ENGRAM_DIR, applyEngramFiles, planEngramFiles } from './engram-data.js'
export { describePlan }
/** 三种工作区模式的界面名。 */
const MODE_LABELS = {
  rebuild: '按原路径重建',
  repath: '重新指定路径',
  merge: '同路径合并',
}
/** 摘要用的短时间戳（文件名后缀）：把 ISO 里的 `:` `.` 换成 `-`。 */
function stamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}
/** profile 下允许写回的文件名（白名单，来自采集端的同一份常量）。 */
const PROFILE_FILE_SET = new Set(PROFILE_FILES)
/** 宿主启动时直接读的覆盖层：内容不合法会让 DSH **完全打不开**，所以写前必须验结构。 */
const PATCH_FILE = 'cordis.patch.yml'
/** 校验 `cordis.patch.yml` 内容：复用 crash-guard 的 isValidPatchList（只判结构，不解析 !!js 值）。 */
function patchProblem(content) {
  const text = Buffer.isBuffer(content) ? content.toString('utf8') : String(content ?? '')
  const result = isValidPatchList(text)
  return result.ok ? null : result.reason
}
/**
 * 把一个备份树里的相对路径切成段，并**在这里**就掐掉目录穿越。
 *
 * `..`、`.`、空段、盘符（`C:`）、混进段里的分隔符一律直接抛错：
 * 这类路径既不该出现在备份里，也无法用 isInside 之外的常识去"修正"，
 * 猜一个解释再写盘是最糟的选择。
 *
 * @param {string} rel
 * @returns {string[]}
 */
function splitRel(rel) {
  if (typeof rel !== 'string' || rel === '') throw new Error('备份树里的文件路径必须是非空字符串')
  const normalized = rel.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`恢复被拒绝：备份树里出现了绝对路径 ${rel}`)
  }
  const parts = normalized.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..' || part.includes(':') || /[\\/]/.test(part)) {
      throw new Error(`恢复被拒绝：备份树里的路径段不合法（${part}），拒绝写入 ${rel}`)
    }
  }
  return parts
}

/** 把 `tree.files` 归一成 `{ rel, parts, buffer }` 列表；Map / 普通对象都认。 */
function treeEntries(tree) {
  const files = tree?.files
  if (!files) throw new Error('planRestore: 备份树里没有 files（需要 Map<相对路径, Buffer>）')
  const raw = files instanceof Map ? [...files.entries()] : Object.entries(files)
  return raw.map(([rel, content]) => ({
    rel,
    parts: splitRel(rel),
    buffer: Buffer.isBuffer(content) ? content : Buffer.from(content ?? ''),
  }))
}

/**
 * 算出写回本机的目标，并当场校验它没有越出 DSH_HOME。
 * 抽成函数是为了"每个写入目标都必须过一遍"这件事在代码里只有一个入口。
 */
function insideHome(dshHome, target, from) {
  const resolved = path.resolve(target)
  if (!isInside(dshHome, resolved)) {
    throw new Error(`恢复被拒绝：备份树里的路径越出了 DSH_HOME（${from} → ${resolved}）`)
  }
  return resolved
}

/** 读一个会话日志文件 Buffer 的 header（第一行）。 */
function readHeader(buffer, name) {
  const text = decompress(buffer, compressionOf(name)).toString('utf8')
  const newline = text.indexOf('\n')
  const firstLine = newline === -1 ? text : text.slice(0, newline)
  const header = JSON.parse(firstLine)
  if (!header || typeof header !== 'object') throw new Error('header 不是对象')
  return header
}

/**
 * 改写会话日志 Buffer 里 header 的 `cwd`，事件行一字节不动。
 *
 * 与 paths.js 的 `rewriteSessionCwd` 是同一套做法，区别是这里操作内存里的 Buffer：
 * 计划阶段就要把"改写后的内容"算出来，apply 才能只按计划写盘。
 */
function bufferWithCwd(buffer, name, newCwd) {
  const compression = compressionOf(name)
  const text = decompress(buffer, compression).toString('utf8')
  const newline = text.indexOf('\n')
  const firstLine = newline === -1 ? text : text.slice(0, newline)
  const rest = newline === -1 ? '' : text.slice(newline)
  const header = JSON.parse(firstLine)
  if (header.cwd === newCwd) return { buffer, changed: false, header }
  header.cwd = newCwd
  const rebuilt = `${JSON.stringify(header)}${rest}`
  return { buffer: compress(Buffer.from(rebuilt, 'utf8'), compression), changed: true, header }
}

/** 从 `package.json` 里挑出换机后必然失效的本机路径依赖（`file:` / `link:` / `portal:`）。 */
function collectManualPlugins(profile, buffer, out, seen) {
  let pkg
  try {
    pkg = JSON.parse(buffer.toString('utf8'))
  } catch {
    out.push({ profile, name: '(package.json)', spec: '', reason: '这个 package.json 解析不了，插件清单需要人工核对' })
    return
  }
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const section = pkg?.[field]
    if (!section || typeof section !== 'object') continue
    for (const [name, spec] of Object.entries(section)) {
      if (typeof spec !== 'string') continue
      if (!/^(file|link|portal):/i.test(spec) && !path.isAbsolute(spec)) continue
      const key = `${profile}/${name}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        profile,
        name,
        spec,
        reason: '这是本机路径依赖，换台机器必然失效；恢复后要改成能解析的版本或重新指向新路径',
      })
    }
  }
}

/** 本机已有的会话 id 集合（以 header 为准，不信目录名）。 */
async function existingSessionIds(dshHome) {
  const ids = new Set()
  for (const session of await listSessions(dshHome)) ids.add(session.id)
  return ids
}

/**
 * 只算不动：把"要做什么"列出来。
 *
 * @param {{files: Map<string,Buffer>, manifest: object}} tree 采集出来的备份树
 * @param {object} options
 *   dshHome            目标 DSH_HOME（默认取 `resolveDshHome()`）
 *   mode               'rebuild' 按原路径重建 / 'repath' 重新指定路径 / 'merge' 同路径合并
 *   targetPath         仅 mode==='repath' 时用：把所有会话归到这一个工作区路径
 *   overwriteSessions  默认 false（add-only）
 *   profileOnly        true 时只恢复插件/配置，不碰工作区与会话
 * @returns {Promise<object>} 计划对象（自带 `summaryText`，也可用 `describePlan(plan)` 重新打印）
 */
export async function planRestore(tree, options = {}) {
  const dshHome = path.resolve(options.dshHome ?? resolveDshHome())
  const mode = options.mode ?? 'merge'
  if (!MODE_LABELS[mode]) throw new Error(`planRestore: 不认识的工作区模式 ${String(mode)}（只支持 rebuild / repath / merge）`)
  const profileOnly = options.profileOnly === true
  const overwriteSessions = options.overwriteSessions === true
  const targetPath = options.targetPath
  if (mode === 'repath' && !profileOnly && (typeof targetPath !== 'string' || targetPath.trim() === '')) {
    throw new Error('planRestore: repath 模式必须给 targetPath（说明所有会话归到哪一个工作区路径）')
  }

  const now = new Date()
  const suffix = stamp(now)
  const entries = treeEntries(tree)
  // webview 的运行数据（会话快照 + 站点/历史/收藏）走单独一条路，算法在 webview-data.js 里：
  // 先把它算成计划，主循环再跳过这些条目——否则它们会落进下面那句"备份布局里没有这个位置"。
  const webviewFiles = await planWebviewFiles(dshHome, entries.filter((entry) => entry.parts[0] === 'webview'), suffix)
  const engramFiles = await planEngramFiles(dshHome, entries.filter((entry) => entry.parts[0] === ENGRAM_DIR), suffix)

  const profileFiles = []
  const settingsFiles = []
  const credentialFiles = []
  const skillFiles = []
  const manualActions = []
  const ignored = []
  const seenPlugins = new Set()
  /** @type {Map<string, {bucket:string, seg:string, files:object[]}>} */
  const sessionGroups = new Map()

  // 第一趟：分类。写回本机的路径在这一趟就全部算好并过完 isInside。
  for (const entry of entries) {
    const [head, ...rest] = entry.parts
    if (head === 'webview' || head === ENGRAM_DIR) continue   // 已经由 planWebviewFiles / planEngramFiles 处理完
    if (head === 'profile') {
      if (rest.length < 2) {
        ignored.push({ from: entry.rel, reason: 'profile/ 下缺少 profile 名或文件名，不恢复' })
        continue
      }
      // 白名单：`profile/<名>/` 下**只允许**采集清单里的那几个文件名，且不许再往下分层。
      // 备份树是外部输入，`profile/desktop/node_modules/x/index.js` 这种路径不该被写进 profile。
      if (rest.length !== 2 || !PROFILE_FILE_SET.has(rest[1])) {
        ignored.push({
          from: entry.rel,
          reason: `profile/ 下只恢复 ${PROFILE_FILES.join(' / ')}，这个路径不在采集清单里，不写回`,
        })
        continue
      }
      const to = insideHome(dshHome, path.join(dshHome, 'profiles', ...rest), entry.rel)
      // `cordis.patch.yml` 写坏 = DSH 启动即报 `must be a top-level YAML array`，连 crash-guard
      // 都救不了（它自己也在被摘的 profile 里）。所以**内容不合法就拒绝写**，只记进 ignored。
      if (rest[1] === PATCH_FILE) {
        const problem = patchProblem(entry.buffer)
        if (problem) {
          ignored.push({
            from: entry.rel,
            reason: `cordis.patch.yml 内容不合法（${problem}），拒绝写入：写进去 DSH 会启动失败`,
          })
          continue
        }
      }
      // 所有 profile 文件写前都留 `.bak-<时间戳>`：patch / settings / 锁文件被写坏时，
      // 至少还能从同目录拿回原样（只给 package.json 留备份救不了"打不开"）。
      const backupTo = (await fileExists(to)) ? `${to}.bak-${suffix}` : null
      profileFiles.push({ profile: rest[0], from: entry.rel, to, backupTo, content: entry.buffer })
      if (rest[1] === 'package.json') collectManualPlugins(rest[0], entry.buffer, manualActions, seenPlugins)
    } else if (head === 'settings.yaml') {
      // settings.yaml 只能是备份根下的**单个**文件；写成目录形状说明这份备份不是我们采出来的，直接拒绝。
      if (rest.length !== 0) throw new Error(`恢复被拒绝：settings.yaml 只能是备份根下的单个文件，但出现了 ${entry.rel}`)
      const to = insideHome(dshHome, path.join(dshHome, 'settings.yaml'), entry.rel)
      // 与 profile 文件同一条规矩：覆盖前先留一份原样备份。
      settingsFiles.push({ from: entry.rel, to, backupTo: (await fileExists(to)) ? `${to}.bak-${suffix}` : null, content: entry.buffer })
    } else if (head === '.credentials.yaml') {
      if (rest.length !== 0) throw new Error(`恢复被拒绝：.credentials.yaml 只能是备份根下的单个文件（${entry.rel}）`)
      const to = insideHome(dshHome, path.join(dshHome, '.credentials.yaml'), entry.rel)
      const sidecar = await fileExists(to) // 凭据**绝不覆盖**：本机已有就另存 sidecar（与"会话只增不改"同一条规矩）。
      credentialFiles.push({ from: entry.rel, to: sidecar ? `${to}.restored-${suffix}` : to, sidecar, content: entry.buffer })
    } else if (head === 'skills') {
      if (rest.length === 0) {
        ignored.push({ from: entry.rel, reason: 'skills/ 下缺少名字，不恢复' })
        continue
      }
      skillFiles.push({ from: entry.rel, to: insideHome(dshHome, path.join(dshHome, 'skills', ...rest), entry.rel), content: entry.buffer })
    } else if (head === 'sessions') {
      if (rest.length !== 3) {
        ignored.push({ from: entry.rel, reason: 'sessions/ 下不是"桶/会话目录/世代文件"结构，不恢复' })
        continue
      }
      const key = `${rest[0]}/${rest[1]}`
      if (!sessionGroups.has(key)) sessionGroups.set(key, { bucket: rest[0], seg: rest[1], files: [] })
      sessionGroups.get(key).files.push({ name: rest[2], rel: entry.rel, buffer: entry.buffer })
    } else {
      ignored.push({ from: entry.rel, reason: '备份布局里没有这个位置，本模块不写回' })
    }
  }

  const profileNames = [...new Set(profileFiles.map((f) => f.profile))].sort()
  const sessions = []
  const skippedSessions = []
  /** 恢复**之前**本机已有的会话 id；后面算工作区归属时还要用。 */
  let known = new Set()
  if (!profileOnly) {
    known = await existingSessionIds(dshHome)
    const seenIds = new Set()
    for (const key of [...sessionGroups.keys()].sort()) {
      const group = sessionGroups.get(key)
      const generations = group.files
        .map((file) => ({ ...file, version: parseGenerationLogFilename(file.name, compressionOf(file.name)) }))
        .filter((file) => file.version !== undefined)
        .sort((a, b) => a.version - b.version)
      for (const file of group.files.filter((f) => parseGenerationLogFilename(f.name, compressionOf(f.name)) === undefined)) {
        ignored.push({ from: file.rel, reason: '不是会话世代文件（session[.vN].jsonl[.zstd]），不恢复' })
      }
      if (generations.length === 0) {
        skippedSessions.push({ id: decodeSegment(group.seg), from: key, reason: '这个会话目录里没有认得出的世代文件（session[.vN].jsonl[.zstd]）' })
        continue
      }

      const headers = new Map()
      let broken
      for (const file of generations) {
        try {
          headers.set(file.name, readHeader(file.buffer, file.name))
        } catch (error) {
          if (!broken) broken = { name: file.name, message: error?.message ?? String(error) }
        }
      }
      const top = [...generations].reverse().find((file) => headers.has(file.name))
      if (!top) {
        skippedSessions.push({ id: decodeSegment(group.seg), from: key, reason: `会话 header 读不出来（${broken?.name}: ${broken?.message}），不猜` })
        continue
      }
      const header = headers.get(top.name)
      const id = typeof header.id === 'string' && header.id ? header.id : decodeSegment(group.seg)
      if (!id) {
        skippedSessions.push({ id: group.seg, from: key, reason: '会话 id 既不在 header 里也解不出来，不猜' })
        continue
      }
      if (seenIds.has(id)) {
        skippedSessions.push({ id, from: key, reason: '备份树里出现了重复的会话 id（已按先出现的那个导入）' })
        continue
      }
      const cwd = typeof header.cwd === 'string' && header.cwd ? header.cwd : undefined
      const finalCwd = mode === 'repath' ? targetPath : cwd
      if (!finalCwd) {
        skippedSessions.push({ id, from: key, reason: 'header 里没有 cwd，不知道该放回哪个桶（repath 模式可指定 targetPath 绕过）' })
        continue
      }
      // repath 要把 header 也改了，所以**每个世代都得读得出来**；
      // 只改最高世代会让低世代文件和它自己说的 cwd 不一致，那才是真正的"事后查不清"。
      if (mode === 'repath' && broken) {
        skippedSessions.push({ id, from: key, reason: `repath 要改写每个世代的 header，但 ${broken.name} 读不出来（${broken.message}）` })
        continue
      }

      const bucket = projectKey(finalCwd)
      const toDir = insideHome(dshHome, path.join(sessionRoot(dshHome), bucket, encodeSegment(id)), key)
      const files = []
      let rewritten = 0
      for (const file of generations) {
        let content = file.buffer
        if (mode === 'repath') {
          const result = bufferWithCwd(file.buffer, file.name, finalCwd)
          content = result.buffer
          if (result.changed) rewritten++
        }
        files.push({ from: file.rel, to: path.join(toDir, file.name), content })
      }

      const exists = known.has(id) || (await dirExists(toDir))
      if (exists && !overwriteSessions) {
        skippedSessions.push({ id, from: key, toDir, reason: '本机已存在同名会话，add-only 不覆盖' })
        continue
      }
      seenIds.add(id)
      sessions.push({
        id,
        cwd,
        targetCwd: finalCwd,
        bucket,
        toDir,
        action: exists ? 'overwrite' : 'import',
        rewritten,
        files,
      })
    }
  }

  const workspaceFile = path.join(dshHome, 'storages', 'workspace.json')
  let registry = null
  let workspaces = []
  if (!profileOnly) {
    const local = await readJson(workspaceFile)
    const backup = await readJsonFromTree(tree, 'workspaces.json')
    const importedByCwd = new Map()
    const importedIds = []
    for (const session of sessions) {
      // 归属按**最终 cwd** 算：repath 模式下所有会话都指向 targetPath，于是自然只对应一个工作区。
      const key = session.targetCwd
      if (!importedByCwd.has(key)) importedByCwd.set(key, [])
      importedByCwd.get(key).push(session.id)
      importedIds.push(session.id)
    }
    workspaces = planWorkspaces({
      mode,
      targetPath,
      local,
      backup,
      importedByCwd,
      // 恢复完成之后本机真会有的会话 id：本机原有的 + 这次导入/覆盖的
      knownSessionIds: new Set([...known, ...sessions.map((session) => session.id)]),
    })
    const next = buildNextRegistry(local, backup, workspaces)
    // 本机没有注册表、这次也没有任何工作区要建 → 一个字节都别写（"空备份树不炸"也靠这条干净收尾）。
    const meaningful = local !== undefined || workspaces.length > 0
    const changed = meaningful && JSON.stringify(next) !== JSON.stringify(local ?? null)
    registry = {
      file: workspaceFile,
      from: 'workspaces.json',
      backupTo: changed && (await fileExists(workspaceFile)) ? `${workspaceFile}.bak-${suffix}` : null,
      changed,
      next: changed ? next : undefined,
      importedIds,
    }
  }

  const allFiles = [...profileFiles, ...settingsFiles, ...credentialFiles, ...skillFiles, ...webviewFiles, ...engramFiles]
  const plan = {
    dshHome,
    mode,
    modeLabel: MODE_LABELS[mode],
    targetPath: mode === 'repath' ? targetPath : undefined,
    profileOnly,
    overwriteSessions,
    createdAt: now.toISOString(),
    manifest: tree?.manifest ?? {},
    profiles: profileNames,
    profileFiles,
    settingsFiles,
    credentialFiles,
    // webview 运行数据（会话快照 + 站点/历史/收藏）：本机已有同名文件时只另存 sidecar，不覆盖
    webviewFiles,
    // engram 长期记忆（memory/pending/archive/state）：同样只增不改，本机已有同名文件时另存 sidecar
    engramFiles,
    skillFiles,
    sessions,
    skippedSessions,
    workspaces,
    registry,
    manualActions,
    ignored,
    counts: {
      files: allFiles.length,
      profileFiles: profileFiles.length,
      settingsFiles: settingsFiles.length, credentialFiles: credentialFiles.length, webviewFiles: webviewFiles.length, engramFiles: engramFiles.length,
      skillFiles: skillFiles.length,
      sessionsImport: sessions.filter((s) => s.action === 'import').length,
      sessionsOverwrite: sessions.filter((s) => s.action === 'overwrite').length,
      sessionsSkipped: skippedSessions.length,
      workspacesCreate: workspaces.filter((w) => w.action === 'create').length,
      workspacesMerge: workspaces.filter((w) => w.action === 'merge').length,
      manualActions: manualActions.length,
    },
  }
  plan.summaryText = describePlan(plan)
  return plan
}

/** 从备份树里读一个 JSON 文件（不存在返回 undefined；存在但解析不了就报错）。 */
async function readJsonFromTree(tree, rel) {
  const files = tree?.files
  if (!files) return undefined
  const raw = files instanceof Map ? files.get(rel) : files[rel]
  if (raw === undefined) return undefined
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`恢复失败：备份里的 ${rel} 解析不了（${error.message}）；这是备份损坏，不做猜测性恢复`)
  }
}

/**
 * 按计划动手。
 *
 * @param {object} plan planRestore 的返回值
 * @param {object} [options] `dshHome`（必须与计划一致）、`dryRun`（true 时只返回将要做的，不写盘）
 */
export async function applyRestore(plan, options = {}) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.sessions)) {
    throw new Error('applyRestore: 需要一个 planRestore 产出的计划对象')
  }
  const dshHome = path.resolve(options.dshHome ?? plan.dshHome)
  if (dshHome !== path.resolve(plan.dshHome)) {
    throw new Error(`applyRestore: dshHome 与计划不一致（计划按 ${plan.dshHome} 算的），拒绝执行`)
  }
  const dryRun = options.dryRun === true
  const context = { actions: [], writtenPaths: [], backupPaths: [], skippedSessions: [], credentialNotes: [], webviewNotes: [], engramNotes: [], rejected: [], dryRun }

  /** 所有写盘都走这里：再校验一次路径（计划可能是别人手工拼的），再决定要不要备份。 */
  const writeOne = async (item) => {
    const target = path.resolve(item.to)
    if (!isInside(dshHome, target)) {
      throw new Error(`applyRestore: 计划里的写入目标越出了 DSH_HOME，拒绝执行（${target}）`)
    }
    // 计划是外部数据（可能从磁盘读回来、也可能被手工拼过）：落盘前**再验一次** patch 内容。
    // 不合法就跳过这一个文件并如实记账，绝不把一份坏 patch 写进 profile。
    if (path.basename(target) === PATCH_FILE) {
      const problem = patchProblem(item.content)
      if (problem) {
        const reason = `cordis.patch.yml 内容不合法（${problem}），拒绝写入`
        context.rejected.push({ target, reason })
        context.actions.push({ kind: 'skip', target, detail: reason })
        return
      }
    }
    if (item.backupTo && (dryRun || (await fileExists(target)))) {
      context.actions.push({ kind: 'backup', target: item.backupTo, detail: `备份原文件 ${target}` })
      if (!dryRun) {
        await copyFileAtomic(target, item.backupTo)
        context.backupPaths.push(item.backupTo)
      }
    }
    context.actions.push({ kind: 'write', target, detail: item.from })
    if (dryRun) return
    await writeFileAtomic(target, item.content)
    context.writtenPaths.push(target)
  }

  // 顺序：先 profile 配置，再会话正文，最后注册表——注册表里的 sessionIds 只能指向已经落盘的会话。
  for (const item of plan.profileFiles) await writeOne(item)
  for (const item of plan.settingsFiles) await writeOne(item)
  for (const item of plan.skillFiles) await writeOne(item)
  // webview 的两份文件同样是"只增不改"：本机已有同名文件就另存 sidecar（计划之后才出现的也照这样处理）
  context.webviewNotes.push(...(await applyWebviewFiles(plan.webviewFiles, { dshHome, dryRun, writeOne })))
  context.engramNotes.push(...(await applyEngramFiles(plan.engramFiles, { dshHome, dryRun, writeOne })))
  // 凭据文件**绝不覆盖**：计划说直接写的，落盘前本机已经有了，也照样改走 sidecar（与"会话只增不改"同一条规矩）。
  for (const item of plan.credentialFiles ?? []) {
    const base = path.resolve(dshHome, '.credentials.yaml')
    const to = path.resolve(item.to) === base && (await fileExists(base)) ? `${base}.restored-${stamp()}` : path.resolve(item.to)
    await writeOne({ from: item.from, to, content: item.content })
    if (to !== base) context.credentialNotes.push(`本机已有凭据文件，未覆盖，${dryRun ? '将另存为' : '已另存为'} ${to}`)
  }

  if (!plan.profileOnly) {
    for (const session of plan.sessions) {
      // 计划生成之后本机也可能变了：这时仍然按 add-only 处理，不覆盖。
      const appeared = session.action === 'import' && !plan.overwriteSessions && (await dirExists(session.toDir))
      if (appeared) {
        context.skippedSessions.push({ id: session.id, reason: '计划生成后本机出现了同名会话，按 add-only 跳过' })
        context.actions.push({ kind: 'skip', target: session.toDir, detail: `会话 ${session.id} 已存在` })
        continue
      }
      for (const file of session.files) await writeOne(file)
    }

    if (plan.registry?.changed && plan.registry.next) {
      const backupTo = plan.registry.backupTo
      if (backupTo && (dryRun || (await fileExists(plan.registry.file)))) {
        context.actions.push({ kind: 'backup', target: backupTo, detail: `备份原文件 ${plan.registry.file}` })
        if (!dryRun) {
          await copyFileAtomic(plan.registry.file, backupTo)
          context.backupPaths.push(backupTo)
        }
      }
      context.actions.push({ kind: 'write', target: plan.registry.file, detail: 'storages/workspace.json（add-only 合并）' })
      if (!dryRun) {
        await writeJsonAtomic(plan.registry.file, plan.registry.next)
        context.writtenPaths.push(plan.registry.file)
      }
    } else {
      context.actions.push({ kind: 'skip', target: plan.registry?.file ?? '', detail: '工作区注册表无需改动' })
    }
  }

  const head = dryRun ? '（演练，未写任何文件）' : '（已写盘）'
  const summary = [
    `恢复执行结果${head}`,
    `将写/已写文件 ${context.actions.filter((a) => a.kind === 'write').length} 个，备份原文件 ${context.actions.filter((a) => a.kind === 'backup').length} 个`,
    context.rejected.length ? `拒绝写入 ${context.rejected.length} 个文件：${context.rejected.map((item) => path.basename(item.target)).join('、')}` : '',
    context.skippedSessions.length ? `按 add-only 跳过会话 ${context.skippedSessions.length} 个：${context.skippedSessions.map((s) => s.id).join('、')}` : '没有跳过的会话',
    ...context.credentialNotes,
    ...context.webviewNotes,
    ...context.engramNotes,
  ].filter(Boolean).join('\n')
  return {
    dryRun,
    actions: context.actions,
    writtenPaths: context.writtenPaths,
    backupPaths: context.backupPaths,
    skippedSessions: context.skippedSessions,
    credentialNotes: context.credentialNotes,
    webviewNotes: context.webviewNotes,
    engramNotes: context.engramNotes,
    rejected: context.rejected,
    summaryText: summary,
  }
}
