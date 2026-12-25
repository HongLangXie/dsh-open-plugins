/**
 * 场景作用域：备份/恢复只针对"当前场景"。
 *
 * 直接读 `<DSH_HOME>/scenes/config.json`（由 dsh-plugin-scenes 维护，不互相 import），
 * 再读 profile 的 package.json 得到"当前实际启用的 bundle"。
 *
 * 规则：
 *   - 远端分支 = 配置分支 + "-" + 场景 id（master-work、master-daily）。
 *     不用 "/"：git 里已有 master 分支时不能同时存在 master-work（refname conflict，实测 Gitee 拒绝）。
 *     两场景两写者互不覆盖。
 *   - 备份集里当前 profile 的 package.json 只保留当前启用的插件依赖；别的场景专属插件依赖剔除。
 *   - engram / webview 数据只在对应插件当前启用时才带。
 *   - 恢复时只读当前场景分支；manifest.scene.id 对不上就拒绝；package.json 与本机合并依赖（不丢别场景）。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'

export const SCENES_CONFIG = path.join('scenes', 'config.json')

export function activeProfile(settings = {}, env = process.env) {
  return (settings && settings.profile) || env.DSH_PROFILE || 'desktop'
}

/**
 * @returns {Promise<null | { id:string, name:string, profile:string, enabled:string[], otherPlugins:string[] }>}
 */
export async function readSceneScope(dshHome, profile) {
  let config
  try {
    config = JSON.parse(await readFile(path.join(dshHome, SCENES_CONFIG), 'utf8'))
  } catch {
    return null
  }
  const scenes = Array.isArray(config?.scenes)
    ? config.scenes.filter((scene) => scene && typeof scene.id === 'string' && scenarioId(scene.id))
    : []
  if (!scenes.length) return null
  const active = scenes.find((scene) => scene.id === config.active) ?? scenes[0]
  const activePlugins = Array.isArray(active.plugins) ? active.plugins.filter((n) => typeof n === 'string') : []
  const common = Array.isArray(config.common) ? config.common.filter((n) => typeof n === 'string') : []
  const own = new Set([...common, ...activePlugins])

  // 别的场景专属、且不属于当前场景/通用的插件 → 备份时剔除其依赖
  const other = new Set()
  for (const scene of scenes) {
    if (scene.id === active.id) continue
    for (const name of Array.isArray(scene.plugins) ? scene.plugins : []) {
      if (typeof name === 'string' && !own.has(name)) other.add(name)
    }
  }

  // 当前 profile 里实际启用的 bundle（listBundles 同源的事实）
  let enabled = []
  try {
    const pkg = JSON.parse(await readFile(path.join(dshHome, 'profiles', profile, 'package.json'), 'utf8'))
    const bundles = pkg?.dsh?.profile?.bundles
    enabled = Array.isArray(bundles) ? bundles.filter((n) => typeof n === 'string') : []
  } catch {
    // 读不到 profile（还没初始化）：enabled 为空，engram/webview 都不带
  }

  return {
    id: active.id,
    name: typeof active.name === 'string' && active.name ? active.name : active.id,
    profile,
    enabled,
    otherPlugins: [...other],
  }
}

function scenarioId(id) {
  return /^[a-z][a-z0-9-]{0,31}$/.test(id)
}

/** 生效分支：有场景时是 `<配置分支>-<场景id>`；无场景配置时保持旧行为。 */
export function effectiveBranch(baseBranch, scope) {
  if (!scope) return baseBranch
  return `${String(baseBranch).replace(/\/+$/, '')}-${scope.id}`
}

/** 当前场景是否启用了某个插件（无场景配置时按"启用"处理，保持旧行为）。 */
export function sceneHasPlugin(scope, name) {
  if (!scope) return true
  return Array.isArray(scope.enabled) && scope.enabled.includes(name)
}

/**
 * 恢复前把备份里的 package.json 与本机合并：
 *   - 依赖 = 本机依赖 + 备份依赖（备份覆盖同名）；
 *   - bundles 保持备份里的（当前场景的启用集），本机别的场景依赖留作已安装未启用，不丢。
 * 不改本机 scenes/config.json。返回同一棵树（原地替换 package.json 缓冲）。
 */
export async function mergeSceneRestore(tree, { dshHome, scene, profile }) {
  if (!scene || !tree?.files?.get) return tree
  const rel = `profile/${profile}/package.json`
  const raw = tree.files.get(rel)
  if (!raw) return tree
  let backupPkg
  try {
    backupPkg = JSON.parse(Buffer.from(raw).toString('utf8'))
  } catch {
    return tree
  }
  let localPkg
  try {
    localPkg = JSON.parse(await readFile(path.join(dshHome, 'profiles', profile, 'package.json'), 'utf8'))
  } catch {
    return tree
  }
  if (!localPkg || typeof localPkg !== 'object' || typeof backupPkg !== 'object') return tree
  const merged = { ...backupPkg }
  merged.dependencies = { ...(localPkg.dependencies ?? {}), ...(backupPkg.dependencies ?? {}) }
  tree.files.set(rel, Buffer.from(`${JSON.stringify(merged, null, 2)}\n`, 'utf8'))
  return tree
}

/** 备份/恢复共用的 profile 过滤：只对当前活动 profile 做场景裁剪。 */
export function sceneProfileOf(scope, settings) {
  return scope?.profile ?? activeProfile(settings)
}
