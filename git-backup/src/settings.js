/**
 * 插件自己的设置：仓库地址、分支、要带哪些东西。
 *
 * 存在 `<DSH_HOME>/git-backup/settings.json`，**令牌不在里面**（令牌只进 credentials 服务，见 token.js）。
 * 为什么自己存一份而不用 profile 的 `cordis.patch.yml`：那是 profile 的配置覆盖层，
 * 用代码去改它的 YAML 会把用户的注释和格式一起搅乱；自己一份 JSON 更干净，也便于界面直接读写。
 * profile 里传进来的 config 只当**默认值**用（见 {@link mergeConfig}）。
 */
import path from 'node:path'
import { readJson, writeJsonAtomic } from './paths.js'
import { repoId } from './slug.js'

/** 插件在 DSH_HOME 下的工作目录名（与插件短名一致）。 */
export const WORK_DIR_NAME = 'git-backup'

/** 自动备份间隔的合法范围（分钟）。5 分钟是"别把自己变成刷屏源"的下限，1440 是一天上限。 */
export const MIN_AUTO_INTERVAL_MINUTES = 5
export const MAX_AUTO_INTERVAL_MINUTES = 1440
export const DEFAULT_AUTO_INTERVAL_MINUTES = 60

/**
 * 间隔分钟数的规整：`0`（或负数）= **关掉间隔触发**；其余夹到 5~1440；不是数字就用默认值。
 *
 * 为什么 0 是"关"而不是"每分钟一次"：这两件事在界面上是同一个输入框，
 * 用户想表达"别按间隔来"的最自然写法就是 0；给它夹成 5 反而会背着他每小时推 12 次。
 * @param {unknown} value
 * @returns {number}
 */
export function clampIntervalMinutes(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_AUTO_INTERVAL_MINUTES
  const minutes = Number(value)
  if (!Number.isFinite(minutes)) return DEFAULT_AUTO_INTERVAL_MINUTES
  if (minutes <= 0) return 0
  return Math.min(MAX_AUTO_INTERVAL_MINUTES, Math.max(MIN_AUTO_INTERVAL_MINUTES, Math.round(minutes)))
}

export const DEFAULT_SETTINGS = Object.freeze({
  repoUrl: '',
  branch: '',
  profile: '',
  includeSettings: true,
  includeSkills: true,
  includeRepoPlugins: false,
  // 会话正文**默认带**（设计文档第一节：配置环境 / 工作区注册表 / 会话正文三项）。
  // 它是备份里唯一的大头（本机实测 189 个文件 / 54.9 MB，其余全部不到 1 MB），
  // 不想把它推到远端就显式关掉；关掉后备份只剩几百 KB。
  includeSessions: true,
  // `<DSH_HOME>/.credentials.yaml` **默认不带**：它是明文密钥（API key、站点密码、OAuth 令牌），
  // 带上就等于把它们一起推到远端。确实要在换机时搬密钥，再显式打开。
  includeCredentials: false,
  // webview 插件的运行数据（`<DSH_HOME>/webview/sessions.json` 会话快照 + `library.json` 站点/历史/收藏）
  // **默认不带**：sessions.json 里是各站**明文 cookie**，带上就等于把它们一起推到远端。
  // 使用者要的是"当作 Edge 的账户同步"（换机也带过去），所以要带时显式打开；它只该推到私有仓库。
  includeWebview: false,
  // 自动备份：使用者要的是"运行时间内每多久备一次 + 每天一次"（见设计文档第二节第 8 条）。
  // **默认开**是使用者的选择（"备份做好了就提交呗"）；风险由既有约束兜住——
  // 只推私有仓库（公开会被守卫拒推）、连错 3 次自己停下并写明原因。
  autoBackup: true,
  autoIntervalMinutes: DEFAULT_AUTO_INTERVAL_MINUTES,
  autoDaily: true,
  autoMode: 'rolling',
  autoSkipUnchanged: true,
})

/** 插件的根目录：`<DSH_HOME>/git-backup`。 */
export function pluginDir(dshHome) {
  return path.join(dshHome, WORK_DIR_NAME)
}

/** 设置文件路径。 */
export function settingsFile(dshHome) {
  return path.join(pluginDir(dshHome), 'settings.json')
}

/**
 * git 工作树目录。按仓库地址分目录，换仓库不会互相打架；
 * 还没配仓库时退化到一个固定名，方便界面先把目录建起来。
 * @param {string} dshHome
 * @param {string} repoUrl
 */
export function workTreeDir(dshHome, repoUrl) {
  return path.join(pluginDir(dshHome), 'repo', repoUrl ? repoId(repoUrl) : 'unconfigured')
}

/** 把任意输入规整成一份合法设置（缺字段用默认值，不认识的字段丢掉）。 */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    repoUrl: typeof input.repoUrl === 'string' ? input.repoUrl.trim() : DEFAULT_SETTINGS.repoUrl,
    branch: typeof input.branch === 'string' ? input.branch.trim() : DEFAULT_SETTINGS.branch,
    profile: typeof input.profile === 'string' ? input.profile.trim() : DEFAULT_SETTINGS.profile,
    includeSettings: input.includeSettings !== false,
    includeSkills: input.includeSkills !== false,
    includeRepoPlugins: input.includeRepoPlugins === true,
    includeSessions: input.includeSessions !== false,
    includeCredentials: input.includeCredentials === true,
    includeWebview: input.includeWebview === true,
    autoBackup: input.autoBackup !== false,
    autoIntervalMinutes: clampIntervalMinutes(input.autoIntervalMinutes),
    autoDaily: input.autoDaily !== false,
    autoMode: input.autoMode === 'pin' ? 'pin' : 'rolling',
    autoSkipUnchanged: input.autoSkipUnchanged !== false,
  }
}

/**
 * 合并：profile 传进来的 config 只做**兜底默认值**，盘上的 settings.json 优先。
 * 这样"用户没在界面上改过"时才吃 profile 的配置，改过就以界面为准。
 */
export function mergeConfig(fileSettings, configDefaults) {
  const file = normalizeSettings(fileSettings)
  const fallback = normalizeSettings(configDefaults)
  const pick = (key) => (file[key] === '' || file[key] === undefined ? fallback[key] : file[key])
  // 布尔与数值要按"字段在不在"判断，不能按真假值——`autoIntervalMinutes: 0` 是合法值（= 关掉间隔）
  const pickRaw = (key) => (fileSettings && key in fileSettings ? file[key] : fallback[key])
  return {
    repoUrl: pick('repoUrl'),
    branch: pick('branch'),
    profile: pick('profile'),
    includeSettings: pickRaw('includeSettings'),
    includeSkills: pickRaw('includeSkills'),
    includeRepoPlugins: pickRaw('includeRepoPlugins'),
    includeSessions: pickRaw('includeSessions'),
    includeCredentials: pickRaw('includeCredentials'),
    includeWebview: pickRaw('includeWebview'),
    autoBackup: pickRaw('autoBackup'),
    autoIntervalMinutes: pickRaw('autoIntervalMinutes'),
    autoDaily: pickRaw('autoDaily'),
    autoMode: pickRaw('autoMode'),
    autoSkipUnchanged: pickRaw('autoSkipUnchanged'),
  }
}

/** 读设置（不存在就是默认值）。 */
export async function readSettings(dshHome) {
  return normalizeSettings(await readJson(settingsFile(dshHome)))
}

/** 写设置：与现有内容合并后原子写回。 */
export async function writeSettings(dshHome, patch) {
  const current = await readJson(settingsFile(dshHome))
  const merged = normalizeSettings({ ...(current ?? {}), ...(patch ?? {}) })
  await writeJsonAtomic(settingsFile(dshHome), merged)
  return merged
}

/**
 * 检查"能不能开始备份"。缺什么就直说缺什么，不要让它跑到 git 那一步再报一个看不懂的错。
 * @param {object} settings
 * @returns {{ ok: true } | { ok: false, missing: string[], message: string }}
 */
export function checkConfigured(settings) {
  const missing = []
  if (!settings.repoUrl) missing.push('仓库地址（repoUrl）')
  if (!settings.branch) missing.push('分支名（branch）')
  if (settings.repoUrl && !/^(https?:\/\/|git@|ssh:\/\/|file:\/\/|\/|[A-Za-z]:[\\/])/.test(settings.repoUrl)) {
    return {
      ok: false,
      missing,
      message: `仓库地址看起来不是一个 git 远端："${settings.repoUrl}"。要写成 https://gitee.com/<用户>/<仓库>.git 这样。`,
    }
  }
  if (missing.length) {
    return { ok: false, missing, message: `还没配置好：缺 ${missing.join('、')}。在设置页填，或者用工具 git_backup_config 填。` }
  }
  return { ok: true }
}
