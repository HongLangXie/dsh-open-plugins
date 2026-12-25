/**
 * scenes — 场景管理（宿主半边）。
 *
 * 场景 = 一组插件开关。切换场景时按 config.json 调 `pluginManager.setBundleEnabled`：
 * 通用插件 + 该场景的插件启用，别的场景专属插件停用；未归类的插件不动。
 *
 * 存储：`<DSH_HOME>/scenes/config.json`。
 * 路由：`/api/scenes/state`、`/api/scenes/switch`、`/api/scenes/save`。
 */
import {
  buildModel,
  configPath,
  defaultConfig,
  listRows,
  readConfig,
  resolveDshHome,
  sanitizeConfig,
  writeConfig,
} from './src/store.js'
import { applyScene } from './src/apply.js'

export const name = 'scenes'
export const inject = ['connection', 'tools']

const STATE_PATH = '/api/scenes/state'
const SWITCH_PATH = '/api/scenes/switch'
const SAVE_PATH = '/api/scenes/save'

function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

function managerOf(ctx) {
  try {
    const declared = ctx?.pluginManager
    if (declared !== undefined && declared !== null) return declared
  } catch {
    // 落到软取
  }
  try {
    return typeof ctx?.get === 'function' ? ctx.get('pluginManager') : undefined
  } catch {
    return undefined
  }
}

async function readRows(ctx) {
  const manager = managerOf(ctx)
  if (!manager?.listBundles) throw new Error('pluginManager 不可用')
  return listRows(await manager.listBundles())
}

/** 读配置；第一次跑（没有配置文件）就按当前已启用插件落一份默认配置。 */
async function ensureConfig(dshHome, rows) {
  const existing = await readConfig(dshHome)
  if (existing) return existing
  const created = defaultConfig(rows)
  await writeConfig(dshHome, created)
  return created
}

async function stateOf(ctx, dshHome) {
  const rows = await readRows(ctx)
  const config = await ensureConfig(dshHome, rows)
  return buildModel(rows, config)
}

async function readBody(request) {
  try {
    return await request.json()
  } catch {
    return {}
  }
}

async function handleState(ctx, dshHome) {
  try {
    const model = await stateOf(ctx, dshHome)
    return json(200, { ...model, file: configPath(dshHome) })
  } catch (error) {
    return json(500, { error: String(error?.message ?? error) })
  }
}

async function switchScene(ctx, dshHome, id) {
  const rows = await readRows(ctx)
  const config = await ensureConfig(dshHome, rows)
  if (!config.scenes.some((s) => s.id === id)) return { ok: false, error: `场景不存在：${id || '（空）'}` }
  const applied = await applyScene(managerOf(ctx), rows, config, id)
  const next = { ...config, active: id }
  await writeConfig(dshHome, next)
  return { ok: applied.failed.length === 0, ...applied }
}

async function saveScenes(ctx, dshHome, body) {
  const rows = await readRows(ctx)
  const previous = await ensureConfig(dshHome, rows)
  const next = sanitizeConfig(body, rows, previous)
  const applied = await applyScene(managerOf(ctx), rows, next, next.active)
  await writeConfig(dshHome, next)
  const model = buildModel(rows, next)
  return { ok: applied.failed.length === 0, ...applied, model }
}

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome(config.dshHome ? { DSH_HOME: config.dshHome } : process.env)
  const fetchService = ctx?.connection?.fetch

  if (fetchService && typeof fetchService.register === 'function') {
    ctx.effect(() => {
      const disposers = [
        fetchService.register({
          path: STATE_PATH,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: () => handleState(ctx, dshHome),
        }),
        fetchService.register({
          path: SWITCH_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            const body = await readBody(request)
            try {
              return json(200, await switchScene(ctx, dshHome, typeof body?.id === 'string' ? body.id : ''))
            } catch (error) {
              return json(500, { ok: false, error: String(error?.message ?? error) })
            }
          },
        }),
        fetchService.register({
          path: SAVE_PATH,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: async (request) => {
            const body = await readBody(request)
            try {
              return json(200, await saveScenes(ctx, dshHome, body))
            } catch (error) {
              return json(400, { ok: false, error: String(error?.message ?? error) })
            }
          },
        }),
      ]
      return () => {
        for (const dispose of disposers) {
          try {
            const result = dispose()
            if (result && typeof result.then === 'function') result.catch(() => {})
          } catch {
            // 卸载阶段失败不影响宿主
          }
        }
      }
    }, 'scenes: routes')
  }

  const text = (value) => [{ type: 'text', text: value }]

  ctx.tools.register({
    name: 'scene_list',
    description: '列出插件场景（如工作/日常）：当前场景、每个场景的名称与包含的插件、通用/未归类插件。只读。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    async execute() {
      const model = await stateOf(ctx, dshHome)
      return { ...model, configFile: configPath(dshHome) }
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        const lines = [`当前场景：${value?.active}`]
        for (const scene of value?.scenes ?? []) {
          lines.push(`- ${scene.name}（${scene.id}）：${scene.plugins.length} 个插件${scene.description ? ` — ${scene.description}` : ''}`)
        }
        lines.push(`通用：${(value?.common ?? []).join('、') || '无'}`)
        const unassigned = (value?.bundles ?? []).filter((b) => b.kind === 'unassigned' && b.enabled).map((b) => b.short)
        lines.push(`未归类（切换时不动）：${unassigned.join('、') || '无'}`)
        return text(lines.join('\n'))
      },
    },
  })

  ctx.tools.register({
    name: 'scene_switch',
    description: '切换当前场景：启用通用插件与该场景的插件，停用其它场景专属插件（未归类的不动）。会改本机 profile 的插件启用清单。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '目标场景 id（scene_list 可查）' } },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(args) {
      const result = await switchScene(ctx, dshHome, String(args?.id ?? ''))
      if (result.ok === false && result.error) return result
      return result
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        if (value?.error) return text(`切换失败：${value.error}`)
        const lines = [
          `已切到场景 ${value.active}`,
          `启用 ${value.enabled.length} 个：${value.enabled.join('、') || '无'}`,
          `停用 ${value.disabled.length} 个：${value.disabled.join('、') || '无'}`,
        ]
        if (value.failed?.length) lines.push(`失败 ${value.failed.length} 个：${value.failed.map((f) => `${f.name}（${f.error}）`).join('；')}`)
        if (value.warnings?.length) lines.push(`提示：${value.warnings.join('；')}`)
        return text(lines.join('\n'))
      },
    },
  })

  ctx.tools.register({
    name: 'scene_save',
    description: '整体保存场景配置（增/删/改名/分配插件都走它）：传完整 scenes 数组与 common 数组。先用 scene_list 取当前配置再改。',
    parameters: {
      type: 'object',
      properties: {
        scenes: {
          type: 'array',
          description: '完整场景列表 [{ id, name, description?, plugins: [包名] }]；缺省即删除该场景',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              name: { type: 'string' },
              description: { type: 'string' },
              plugins: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'name', 'plugins'],
          },
        },
        common: { type: 'array', items: { type: 'string' }, description: '通用插件包名（所有场景启用）' },
      },
      required: ['scenes'],
      additionalProperties: false,
    },
    async execute(args) {
      return saveScenes(ctx, dshHome, args ?? {})
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        if (value?.error) return text(`保存失败：${value.error}`)
        const m = value?.model
        const lines = [
          `场景已保存，当前：${m?.active}`,
          `场景：${(m?.scenes ?? []).map((s) => `${s.name}（${s.id}，${s.plugins.length} 个插件）`).join('、')}`,
          `启用 ${value.enabled?.length ?? 0} 个、停用 ${value.disabled?.length ?? 0} 个`,
        ]
        if (value.failed?.length) lines.push(`失败 ${value.failed.length} 个：${value.failed.map((f) => `${f.name}（${f.error}）`).join('；')}`)
        return text(lines.join('\n'))
      },
    },
  })
}
