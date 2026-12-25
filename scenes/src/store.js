/**
 * 场景配置的读写与模型计算（纯数据，不碰宿主服务，单测只跑这一层）。
 *
 * 存在 `<DSH_HOME>/scenes/config.json`：
 *   { version, active, scenes: [{ id, name, description, plugins: [包名] }], common: [包名] }
 *
 * 归属语义：
 *   - locked（宿主托管 / 基础设施）永远启用；
 *   - common 在所有场景都启用；
 *   - 某个 scene.plugins 里的插件只在该场景启用；
 *   - 没出现在 common、也没出现在任何场景里的插件 = 未归类：**切换场景时不动它**（保持现状）。
 *     这样新装的插件、原来就关着的插件都不会因为切场景被意外打开或关掉。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** 场景插件自己是基础设施：任何场景都要在。 */
export const INFRA_BUNDLES = Object.freeze(['dsh-plugin-scenes'])
export const SCENES_DIR = 'scenes'
export const CONFIG_FILE = 'config.json'

export function resolveDshHome(env = process.env) {
  const value = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return path.resolve(value || path.join(os.homedir(), '.dsh'))
}

export function configPath(dshHome) {
  return path.join(dshHome, SCENES_DIR, CONFIG_FILE)
}

/** listBundles() 在不同小版本里返回数组或 { entries }，两种都认。 */
export function listRows(result) {
  if (Array.isArray(result)) return result
  if (Array.isArray(result?.entries)) return result.entries
  return []
}

export function shortName(name) {
  return name.startsWith('@') ? name.split('/')[1] ?? name : name
}

export function rowLocked(row) {
  return Boolean(row?.readOnlyReason) || INFRA_BUNDLES.includes(row?.name)
}

function normalizeScene(scene) {
  return {
    id: typeof scene?.id === 'string' ? scene.id : '',
    name: typeof scene?.name === 'string' ? scene.name : '',
    description: typeof scene?.description === 'string' ? scene.description : '',
    plugins: Array.isArray(scene?.plugins) ? [...new Set(scene.plugins.filter((n) => typeof n === 'string' && n))] : [],
  }
}

function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') return null
  const scenes = Array.isArray(raw.scenes) ? raw.scenes.map(normalizeScene).filter((s) => /^[a-z][a-z0-9-]{0,31}$/.test(s.id) && s.name.trim()) : []
  if (!scenes.length) return null
  const ids = new Set()
  for (const scene of scenes) {
    if (ids.has(scene.id)) return null
    ids.add(scene.id)
  }
  const common = Array.isArray(raw.common) ? [...new Set(raw.common.filter((n) => typeof n === 'string' && n))] : []
  const active = scenes.some((s) => s.id === raw.active) ? raw.active : scenes[0].id
  return { version: 1, active, scenes, common }
}

export async function readConfig(dshHome) {
  try {
    return normalizeConfig(JSON.parse(await readFile(configPath(dshHome), 'utf8')))
  } catch {
    return null
  }
}

export async function writeConfig(dshHome, config) {
  const file = configPath(dshHome)
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

/**
 * 从插件清单算出一份可用的模型（给界面 / 工具 / 切换用）。
 * 不认识的插件名会被丢掉（插件已卸载时配置里可能还留着它）。
 */
export function buildModel(rows, config) {
  // 宿主把"安装目录里随带的可选 bundle"（sdk/headless 等）也列出来；这里只留
  // profile 里的插件，以及真正启用的宿主 bundle——否则界面上会多出一堆没装的"始终启用"。
  const known = rows.filter((row) =>
    row && typeof row.name === 'string'
    && (row.availability !== 'installation' || row.enabled === true))
  const names = new Set(known.map((row) => row.name))
  const common = config.common.filter((n) => names.has(n))
  const scenes = config.scenes.map((s) => ({ ...s, plugins: s.plugins.filter((n) => names.has(n) && !common.includes(n)) }))
  const bundles = known
    .map((row) => {
      const locked = rowLocked(row)
      let kind = 'unassigned'
      let inScenes = []
      if (locked) kind = 'system'
      else if (common.includes(row.name)) kind = 'common'
      else {
        inScenes = scenes.filter((s) => s.plugins.includes(row.name)).map((s) => s.id)
        if (inScenes.length) kind = 'scenes'
      }
      return {
        name: row.name,
        short: shortName(row.name),
        description: typeof row.description === 'string' ? row.description : '',
        version: row.version ?? '',
        enabled: row.enabled === true,
        locked,
        kind,
        scenes: inScenes,
      }
    })
    .sort((a, b) => {
      if (a.locked !== b.locked) return a.locked ? -1 : 1
      return a.short.localeCompare(b.short) || a.name.localeCompare(b.name)
    })
  return { active: config.active, scenes, common, bundles }
}

/** 校验并规整界面/工具提交的配置；不合法就抛错（错误信息给使用者看）。 */
export function sanitizeConfig(input, rows, previous = null) {
  const known = new Set(rows.filter((row) => row && typeof row.name === 'string' && !rowLocked(row)).map((row) => row.name))
  if (!Array.isArray(input?.scenes) || !input.scenes.length) throw new Error('至少要有一个场景')
  if (input.scenes.length > 12) throw new Error('场景最多 12 个')
  const ids = new Set()
  const scenes = []
  for (const raw of input.scenes) {
    const scene = normalizeScene(raw)
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(scene.id)) throw new Error(`场景 id 不合法：${scene.id || '（空）'}（小写字母开头，小写字母/数字/连字符）`)
    if (ids.has(scene.id)) throw new Error(`场景 id 重复：${scene.id}`)
    ids.add(scene.id)
    const name = scene.name.trim()
    if (!name) throw new Error('场景名不能为空')
    if (name.length > 40) throw new Error(`场景名太长：${name.slice(0, 12)}…（最多 40 字）`)
    if (scene.description.length > 200) throw new Error('场景说明最多 200 字')
    scenes.push({
      id: scene.id,
      name,
      description: scene.description.trim(),
      plugins: [...new Set(scene.plugins.filter((n) => known.has(n)))],
    })
  }
  const common = [...new Set((Array.isArray(input.common) ? input.common : []).filter((n) => typeof n === 'string' && known.has(n)))]
  for (const scene of scenes) scene.plugins = scene.plugins.filter((n) => !common.includes(n))
  const wantedActive = typeof input.active === 'string' ? input.active : previous?.active
  const active = scenes.some((s) => s.id === wantedActive) ? wantedActive : scenes[0].id
  return { version: 1, active, scenes, common }
}

/** 第一次运行：工作 = 当前已启用的非系统插件；日常 = 空；未启用的插件留着未归类。 */
export function defaultConfig(rows) {
  const enabled = rows
    .filter((row) => row && typeof row.name === 'string' && row.enabled === true && !rowLocked(row))
    .map((row) => row.name)
  return {
    version: 1,
    active: 'work',
    scenes: [
      { id: 'work', name: '工作', description: '当前已有的插件都先放在这里', plugins: enabled },
      { id: 'daily', name: '日常', description: '生活/娱乐场景，按需挑插件', plugins: [] },
    ],
    common: [],
  }
}

/** 给每个场景算"该启用哪些包"（只含需要场景管理的，不含系统/未归类）。 */
export function desiredFor(sceneId, config) {
  const target = config.scenes.find((s) => s.id === sceneId)
  if (!target) return null
  const want = new Set([...config.common, ...target.plugins])
  const other = new Set()
  for (const scene of config.scenes) {
    if (scene.id === sceneId) continue
    for (const name of scene.plugins) other.add(name)
  }
  const disable = [...other].filter((name) => !want.has(name))
  return { enable: [...want], disable }
}
