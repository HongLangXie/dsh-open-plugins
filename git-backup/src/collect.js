/**
 * 采集：把本机 DSH 的"配置环境 + 工作区注册表 + 会话正文"读成一份内存备份树。
 *
 * **不写磁盘、不联网**——推送/恢复的磁盘与 git 动作在 worktree.js 与 git.js 里。
 * 这样采集本身可以被单测得很干净（跑在临时沙箱的假 DSH_HOME 上）。
 *
 * 明确**不采集**（设计文档第一节）：工作区里的文件、`node_modules`、
 * 任何形式的缓存（`storages/session_projcache*` 是可重建的派生数据）。
 *
 * `.credentials.yaml` 是**唯一带开关的例外**：只有 `includeCredentials === true` 时才收，收法与 `settings.yaml`
 * 同层级（备份根下原名，同一套 manifest 逐文件 hash/大小/统计）。打开后它是**明文**，会随备份进入 git 历史；
 * 关掉（默认）时一个字节都不采。
 *
 * `webview/` 那两份运行数据是**第二个带开关的例外**：只有 `includeWebview === true` 时才收，
 * 同样默认关闭，同样明文（站点 cookie 就在 `sessions.json` 里）。两个开关互不影响。
 */
import { hostname } from 'node:os'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  BACKUP_FORMAT_VERSION,
  dirExists,
  encodeSegment,
  fileExists,
  listSessions,
  projectKey,
  sha256,
  walkFiles,
} from './paths.js'
import { buildInventory, listProfiles } from './inventory.js'
import { WEBVIEW_DIR, WEBVIEW_FILES } from './webview-data.js'
import { ENGRAM_DIR, ENGRAM_FILES } from './engram-data.js'
import { sceneHasPlugin } from './scene-scope.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 本仓库根（`<repo>/plugins/git-backup/src` → 上三级）。 */
const REPO_ROOT = path.resolve(HERE, '..', '..', '..')

/** 每个 profile 要带的配置文件（存在才带）。 */
const PROFILE_FILES = ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'pnpm-workspace.yaml']

/** 采集时跳过的目录名（工作区插件源码用）。 */
const SKIP_DIRS = new Set(['node_modules', 'test', '.git'])

/**
 * @param {string} dshHome
 * @param {object} [options]
 * @param {string} [options.profile] 只采这个 profile；不给就把所有 profile 都采上
 * @param {boolean} [options.includeSettings=true]
 * @param {boolean} [options.includeSkills=true]
 * @param {boolean} [options.includePlugins=false] 是否带上本仓库 plugins/ 下的插件源码
 * @param {boolean} [options.includeSessions=true] 是否带上会话正文（它是备份里唯一的大头，不想要就传 false）
 * @param {boolean} [options.includeCredentials=false] 是否带上 `<DSH_HOME>/.credentials.yaml`（**明文**，会进 git 历史；默认不带）
 * @param {boolean} [options.includeWebview=false] 是否带上 webview 插件的运行数据 `webview/sessions.json`、`webview/library.json` 与 `webview/cookies.json`（**明文会话 cookie**；默认不带）
 * @param {object|null} [options.scene] 当前场景作用域（scene-scope.js 的产物）：剔除别场景插件依赖、按需带 engram/webview
 * @param {Date} [options.now]
 * @param {string} [options.machine]
 * @returns {Promise<{ files: Map<string, Buffer>, manifest: object, stats: object }>}
 */
export async function collectBackup(dshHome, options = {}) {
  const includeSettings = options.includeSettings !== false
  const includeSkills = options.includeSkills !== false
  const includePlugins = options.includePlugins === true
  const includeSessions = options.includeSessions !== false
  const includeCredentials = options.includeCredentials === true
  const includeWebview = options.includeWebview === true
  const scene = options.scene && typeof options.scene === 'object' ? options.scene : null
  const now = options.now ?? new Date()
  const machine = options.machine ?? hostname()

  const files = new Map()
  const notes = []

  const put = (rel, buffer) => files.set(rel, buffer)
  const putText = (rel, text) => files.set(rel, Buffer.from(text, 'utf8'))
  const putIfExists = async (abs, rel) => {
    if (!(await fileExists(abs))) return false
    put(rel, await readFile(abs))
    return true
  }

  // ---- ① profile 的配置文件（插件清单与来源就在 package.json + pnpm-lock.yaml 里）----
  const profiles = options.profile ? [options.profile] : await listProfiles(dshHome)
  if (!profiles.length) notes.push('没找到任何 profile（profiles/<名字>/package.json）')
  const inventory = []
  for (const profile of profiles) {
    for (const name of PROFILE_FILES) {
      // 场景裁剪：当前 profile 的 package.json 去掉"别的场景专属"插件的依赖声明。
      // bundles 本来就只含当前启用集，不动；锁文件保留（只有包名/版本，不含场景内容）。
      if (scene && profile === scene.profile && name === 'package.json') {
        const abs = path.join(dshHome, 'profiles', profile, name)
        if (await fileExists(abs)) {
          const raw = await readFile(abs)
          try {
            const pkg = JSON.parse(raw.toString('utf8'))
            if (pkg.dependencies && typeof pkg.dependencies === 'object') {
              for (const dep of scene.otherPlugins ?? []) delete pkg.dependencies[dep]
            }
            put(`profile/${profile}/${name}`, Buffer.from(`${JSON.stringify(pkg, null, 2)}\n`, 'utf8'))
          } catch {
            put(`profile/${profile}/${name}`, raw)
          }
          continue
        }
      }
      await putIfExists(path.join(dshHome, 'profiles', profile, name), `profile/${profile}/${name}`)
    }
    const found = await buildInventory(dshHome, profile)
    inventory.push({
      profile: found.profile,
      bundles: found.bundles,
      plugins: found.plugins.map((plugin) => ({
        name: plugin.name,
        enabled: plugin.enabled,
        spec: plugin.spec,
        resolvedVersion: plugin.resolvedVersion,
        source: plugin.source,
      })),
    })
    for (const problem of found.problems) notes.push(`[${profile}] ${problem}`)
  }

  // ---- ② 工作区注册表 ----
  const workspacesRel = 'workspaces.json'
  if (!(await putIfExists(path.join(dshHome, 'storages', 'workspace.json'), workspacesRel))) {
    notes.push('没有 storages/workspace.json（这台机器还没建过工作区？）')
  }

  // ---- ③ 会话正文（同一会话的所有格式世代都要带）----
  // **默认不采**：会话是整份备份里唯一的大头（本机实测 189 个文件 / 54.9 MB，其余全部不到 1 MB）。
  // 采集它们会让每次预览/推送/恢复都要多读几十 MB，也把最私密的内容推到远端。
  const sessions = includeSessions ? await listSessions(dshHome) : []
  if (!includeSessions) {
    notes.push('本次**不包含会话正文**（includeSessions=false）：只备份插件清单与来源、工作区注册表、settings 与 skills')
  }
  let sessionFiles = 0
  for (const session of sessions) {
    // 桶名与目录名都**重算**，不信磁盘上的名字：磁盘名可能来自旧版本的编码规则
    const bucket = session.cwd === undefined ? '_no-cwd' : projectKey(session.cwd)
    const dirName = encodeSegment(session.id)
    for (const file of session.files) {
      put(`sessions/${bucket}/${dirName}/${file}`, await readFile(path.join(session.dir, file)))
      sessionFiles++
    }
  }

  // ---- ④ settings.yaml ----
  if (includeSettings) {
    if (!(await putIfExists(path.join(dshHome, 'settings.yaml'), 'settings.yaml'))) {
      notes.push('没有 settings.yaml（这台机器还没落过盘，跳过）')
    }
  }

  // ---- ④' 凭据文件（仅 includeCredentials: true；与 settings.yaml 同层级、同一套 manifest/统计）----
  // 收进 `files` 就会自动被逐文件 sha256/大小登记进 manifest.files，并计入 stats.contentFiles/totalBytes。
  // 注意：这是**明文**（API Key 等），打开开关就等于让它随备份进入 git 历史。
  // 文件不存在是**正常情况**（这台机器没配过密钥）：putIfExists 静默跳过——不写空文件、不报错、不刷提示。
  if (includeCredentials) {
    await putIfExists(path.join(dshHome, '.credentials.yaml'), '.credentials.yaml')
  }

  // ---- ④'' webview 插件的运行数据（仅 includeWebview: true）----
  // 两份文件收进备份树的 `webview/` 目录（与 `<DSH_HOME>/webview/` 同名，换机时一眼能对回去）：
  // `sessions.json` = 各站会话快照（cookie + localStorage），`library.json` = 站点/历史/收藏。
  // **全是明文**（cookie 就在 sessions.json 里），所以默认不带，并且只该推到私有仓库。
  // 它与 includeCredentials 是**两个独立开关**：这把只管这两份文件，那把只管 `.credentials.yaml`。
  // 文件不存在是**正常情况**（这台机器没装/没用过 webview 插件）：putIfExists 静默跳过，不写空文件。
  if (includeWebview && !sceneHasPlugin(scene, 'dsh-plugin-webview')) {
    notes.push('当前场景没有启用 webview，本次不带 webview 运行数据')
  } else if (includeWebview) {
    for (const name of WEBVIEW_FILES) {
      if (!(await putIfExists(path.join(dshHome, 'webview', name), `${WEBVIEW_DIR}/${name}`))) {
        notes.push(`没有 webview/${name}（这台机器还没用过 webview 插件，跳过）`)
      }
    }
  }

  // ---- ④''' engram 长期记忆（始终采集，存在才带）----
  // 记忆内容住在 `<DSH_HOME>/engram/`，**不在插件仓库**；它跟着配置备份走，
  // 所以插件源码可以单独分发。这里与 skills 一样是"存在才带"、不写空文件。
  if (!sceneHasPlugin(scene, 'dsh-plugin-engram')) {
    if (await dirExists(path.join(dshHome, ENGRAM_DIR))) notes.push('当前场景没有启用 engram，本次不带长期记忆')
  } else if (await dirExists(path.join(dshHome, ENGRAM_DIR))) {
    for (const name of ENGRAM_FILES) {
      if (!(await putIfExists(path.join(dshHome, ENGRAM_DIR, name), `${ENGRAM_DIR}/${name}`))) {
        notes.push(`没有 ${ENGRAM_DIR}/${name}（engram 目录存在，但这份记忆文件还没生成，跳过）`)
      }
    }
  }

  // ---- ⑤ 用户级 skills ----
  if (includeSkills) {
    const skillsDir = path.join(dshHome, 'skills')
    if (await dirExists(skillsDir)) {
      for (const entry of await walkFiles(skillsDir)) {
        put(`skills/${entry.rel}`, await readFile(entry.abs))
      }
    } else {
      notes.push('没有 <DSH_HOME>/skills 目录，跳过（这是正常的：技能目录只在用过技能后才会出现）')
    }
  }

  // ---- ⑥ 本仓库自己的插件源码（可选）----
  if (includePlugins) {
    const pluginsDir = path.join(REPO_ROOT, 'plugins')
    if (await dirExists(pluginsDir)) {
      for (const entry of await walkFiles(pluginsDir)) {
        const rel = entry.rel
        if (rel.split('/').some((segment) => SKIP_DIRS.has(segment))) continue
        put(`repo-plugins/${rel}`, await readFile(entry.abs))
      }
    } else {
      notes.push(`找不到本仓库的 plugins/ 目录（${pluginsDir}），跳过`)
    }
  }

  // ---- manifest：键必须**排序**，否则每次采集的字节序不同，滚动提交会天天产生 diff ----
  const manifestFiles = {}
  let totalBytes = 0
  for (const rel of [...files.keys()].sort()) {
    const buffer = files.get(rel)
    manifestFiles[rel] = { sha256: sha256(buffer), size: buffer.length }
    totalBytes += buffer.length
  }

  const stats = {
    profiles: profiles.length,
    plugins: inventory.reduce((sum, item) => sum + item.plugins.length, 0),
    enabledPlugins: inventory.reduce((sum, item) => sum + item.plugins.filter((plugin) => plugin.enabled).length, 0),
    workspaces: countWorkspaces(await readWorkspaces(dshHome)),
    sessions: sessions.length,
    sessionFiles,
    // webview 的那两份文件（会话快照 + 站点/历史/收藏）单独记一笔：换机时最关心的就是它们在不在
    webviewFiles: [...files.keys()].filter((rel) => rel.startsWith(`${WEBVIEW_DIR}/`)).length,
    // engram 记忆文件（memory/pending/archive/state）单独记一笔：它不在插件仓库，只在配置备份里
    engramFiles: [...files.keys()].filter((rel) => rel.startsWith(`${ENGRAM_DIR}/`)).length,
    // `files` 含最后要补上的 manifest.json 与 README.md；`totalBytes` 只统计**内容文件**
    // （manifest 自己的大小/哈希没法写进它自己，所以不装进这个数里，免得多一个说不清的口径）
    files: files.size + 2,
    contentFiles: files.size,
    totalBytes,
  }

  const manifest = {
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAt: now.toISOString(),
    machine,
    dshHome,
    node: process.version,
    profile: options.profile ?? (profiles.length === 1 ? profiles[0] : null),
    profiles,
    // 场景标记：恢复方据此确认"这份备份属于哪个场景"；无场景配置（旧行为）时为 null
    scene: scene ? { id: scene.id, name: scene.name, branch: options.branch ?? null } : null,
    inventory,
    stats,
    files: manifestFiles,
    notes,
  }

  // 最后两件：manifest 与给人看的 README（它们自己不登记进 manifest.files）
  putText('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`)
  putText('README.md', backupReadme(manifest))

  return { files, manifest, stats }
}

/**
 * **纯函数**：两份 manifest 的"内容指纹"（逐文件 sha256，按键排序）。
 *
 * 为什么只比 `files`：`manifest.files` 里登记的是**内容文件**，`manifest.json` 自己不在里面
 * （它没法把自己登记进自己），而每次采集真正一定会变的恰好只有它自己的 `createdAt`。
 * 所以"指纹相同"= 这次备份除了时间戳以外没有任何新东西 —— 覆盖式强推一次几 MB 就没意义了。
 *
 * @param {object|undefined} manifest
 * @returns {string|null} 认不出形状时返回 null（**null 不等于相同**，调用方必须按"不能判重"处理）
 */
export function contentSignature(manifest) {
  const files = manifest?.files
  if (!files || typeof files !== 'object') return null
  const keys = Object.keys(files)
  if (!keys.length) return null
  return keys.sort().map((rel) => `${rel}:${files[rel]?.sha256 ?? '?'}`).join('\n')
}

/**
 * 本地这次采集与远端上一次备份的**内容**是否完全一致。
 * 任何一边认不出来都返回 false —— 判重只是省事，**不能变成"漏备"的理由**。
 * @param {object|undefined} remoteManifest
 * @param {object|undefined} localManifest
 */
export function sameContent(remoteManifest, localManifest) {
  const remote = contentSignature(remoteManifest)
  if (remote === null) return false
  return remote === contentSignature(localManifest)
}

async function readWorkspaces(dshHome) {
  try {
    return JSON.parse(await readFile(path.join(dshHome, 'storages', 'workspace.json'), 'utf8'))
  } catch {
    return undefined
  }
}

function countWorkspaces(workspaces) {
  const table = workspaces?.tables?.workspaces
  return table && typeof table === 'object' ? Object.keys(table).length : 0
}

/** 备份仓库里那份给人看的 README。 */
function backupReadme(manifest) {
  // 关掉会话备份时要在"不包含什么"里写明，否则换机恢复的人会以为会话丢了
  const excluded = manifest.stats.sessions
    ? []
    : ['- **会话正文**——这次关掉了 `includeSessions`，只备份配置环境与会话归属，不含对话内容。']
  // 凭据有没有进这份备份，只认 manifest.files 里有没有它——README 与 manifest 永远同一个口径
  const withCredentials = Object.prototype.hasOwnProperty.call(manifest.files ?? {}, '.credentials.yaml')
  // webview 的运行数据同理：只认 manifest.files 里有没有 `webview/sessions.json`
  const withWebview = Object.prototype.hasOwnProperty.call(manifest.files ?? {}, `${WEBVIEW_DIR}/sessions.json`)
  // engram 记忆同理：只认 manifest.files 里有没有 `engram/memory.md`
  const withEngram = Object.prototype.hasOwnProperty.call(manifest.files ?? {}, `${ENGRAM_DIR}/memory.md`)
  // 没带时才写"不包含"；带了就在显眼处说清它是明文、已经进 git 历史
  if (!withCredentials) {
    excluded.push('- `.credentials.yaml`——这次**没有**打开 `includeCredentials`（默认关闭），密钥不进 git 历史；换机后需要重新填写 API Key。')
  }
  // webview 没带时也要写清"为什么不带"，否则换机的人会以为站点登录是丢了
  if (!withWebview) {
    excluded.push('- `webview/`——这次**没有**打开 `includeWebview`（默认关闭）：站点会话快照与站点/历史/收藏不在这份备份里，换机后各站点要重新登录。')
  }
  const lines = [
    '# DSH 远程备份',
    '',
    '这份仓库是 **DeepSeek Harness（DSH）** 的配置与会话备份，由插件 `dsh-plugin-git-backup` 生成与恢复。',
    '',
    '## 这次备份',
    '',
    `- 备份时间：${manifest.createdAt}`,
    `- 来源机器：${manifest.machine}`,
    `- 备份格式版本：${manifest.formatVersion}（恢复方要求同版本）`,
    `- 内容：${manifest.stats.workspaces} 个工作区、${manifest.stats.sessions} 个会话（${manifest.stats.sessionFiles} 个会话文件）、${manifest.stats.plugins} 个插件记录（其中 ${manifest.stats.enabledPlugins} 个已启用）`,
    `- 文件总数：${manifest.stats.files}（内容文件 ${manifest.stats.contentFiles} 个，合计 ${(manifest.stats.totalBytes / 1024).toFixed(1)} KB；另有本文件与 manifest.json）`,
    ...(withCredentials
      ? ['- ⚠ **含凭据**：这次打开了 `includeCredentials`，`.credentials.yaml`（**明文**）已随备份进入 git 历史；这个仓库必须是私有的，换机恢复后可直接使用。']
      : []),
    // 这句是给"换机后拿这份备份的人"看的：cookie 就在 sessions.json 里，仓库一旦可读就等于站点被接管
    ...(withWebview
      ? ['- ⚠ **含明文会话 cookie**：这次打开了 `includeWebview`，`webview/sessions.json`（各站 cookie + localStorage）与 `webview/library.json`（站点/历史/收藏）已随备份进入 git 历史；**这个仓库必须是私有仓库**。']
      : []),
    '',
    '## 目录说明',
    '',
    '| 路径 | 是什么 |',
    '| :--- | :--- |',
    '| `manifest.json` | 元信息与逐文件校验（恢复方以此为准） |',
    '| `profile/<名字>/` | profile 的包声明、锁文件与配置覆盖层——**插件清单与来源在这里** |',
    '| `workspaces.json` | 工作区注册表（工作区路径 + 会话归属 + 归档/置顶） |',
    '| `sessions/` | 会话正文（zstd 压缩的 JSONL，按工作区路径分桶） |',
    '| `settings.yaml` | 应用设置（存在才带） |',
    ...(withCredentials ? ['| `.credentials.yaml` | 凭据（**明文**，`includeCredentials` 打开时才带） |'] : []),
    ...(withWebview ? ['| `webview/` | webview 插件的运行数据：站点会话快照（**明文 cookie**）+ 站点/历史/收藏，`includeWebview` 打开时才带 |'] : []),
    ...(withEngram ? ['| `engram/` | engram 长期记忆：`memory.md`（正式记忆）、`pending.md`、`archive.md`、`state.json`；记忆内容不在插件仓库，随配置备份走 |'] : []),
    '| `skills/` | 用户级技能（存在才带） |',
    '',
    '## 不包含什么（有意为之）',
    '',
    ...excluded,
    '- 工作区里的**文件**——体积太大，也不属于"配置环境"。',
    '- `node_modules/`——用 `pnpm install` 重建。',
    '- 会话投影缓存——派生数据，DSH 会自己重建。',
    '',
    '## 怎么恢复',
    '',
    '在 DSH 里装上插件 `dsh-plugin-git-backup`，把仓库地址与分支填进它的设置页，然后执行恢复。',
    '恢复是**只增不改**的：已存在的会话不会被覆盖，同路径的工作区会把会话并进去。',
    ...(withCredentials ? ['凭据文件同样**不覆盖**：本机已有 `.credentials.yaml` 时会另存为 `.credentials.yaml.restored-<时间戳>`。'] : []),
    ...(withWebview ? ['webview 的运行数据同样**不覆盖**：本机已有 `webview/sessions.json`（或 `library.json`）时会另存为 `webview/<名字>.restored-<时间戳>`。'] : []),
    '',
  ]
  if (manifest.notes?.length) {
    lines.push('## 采集时的提示', '')
    for (const note of manifest.notes) lines.push(`- ${note}`)
    lines.push('')
  }
  return lines.join('\n')
}

/** 备份树里有哪些插件来源需要人工处理（换机后失效的本机路径）。 */
export function manualFollowUps(manifest) {
  const result = []
  for (const profile of manifest?.inventory ?? []) {
    for (const plugin of profile.plugins ?? []) {
      const source = plugin.source ?? {}
      if (source.kind !== 'file' && source.kind !== 'link') continue
      // 只带**有值的**字段：来源对象里 `version` / `commit` / `url` / `note` 经常是 undefined，
      // 而工具与设置页的返回值要过 JSON 往返——undefined 会被丢掉，宿主就报
      // `tool returned invalid output: value is not lossless JSON`（2026-10-20 真机：
      // 备份明明成功了，工具却回一句"invalid output"）。null 才是"没有这个值"。
      result.push({
        profile: profile.profile,
        name: plugin.name,
        kind: source.kind,
        from: source.url ?? null,
        note: source.note ?? null,
      })
    }
  }
  return result
}

export { REPO_ROOT, PROFILE_FILES }
