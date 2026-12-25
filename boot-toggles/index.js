/**
 * boot-toggles 的宿主半边：给设置页一组「是否随 DSH 一起启动」的开关。
 *
 * 开关背后就是 `pluginManager.setBundleEnabled(name, enabled)`：
 *   - 开 = 包在 profile 的 `dsh.profile.bundles` 里 → 下次启动同步加载，现在就挂上；
 *   - 关 = 移出清单 → 现在就卸掉，下次启动也不加载。
 *
 * 路由走 `connection.fetch.register`（`/api/boot-toggles/state`、`/api/boot-toggles/set`），
 * 与 web-toggle / delegate 同一条通道：`/api` 前缀由宿主 connection 服务统一鉴权，
 * 客户端用相对路径 `api/boot-toggles/...` 访问。
 *
 * 为什么不再用 `ctx.get('webServer')`：`inject = []` 时 apply 那一刻 webServer 的 fiber
 * 可能还没 active，`ctx.get` 返回 undefined，`if (!webServer?.register) return` 静默退出，
 * 路由一条都没注册 → 设置页 fetch 得到 404（2026-12-21 真机）。
 * 现在声明硬依赖 `connection`，直接读 `ctx.connection`。
 */
export const name = 'boot-toggles'

export const inject = ['connection']

const STATE_PATH = '/api/boot-toggles/state'
const SET_PATH = '/api/boot-toggles/set'

function json(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

/** listBundles() 在不同小版本里返回数组或 { entries }，两种都认。 */
function bundleList(result) {
  if (Array.isArray(result)) return result
  if (Array.isArray(result?.entries)) return result.entries
  return []
}

/** 顶层包名 → 显示用的短名。 */
function shortName(name) {
  return name.startsWith('@') ? name.split('/')[1] ?? name : name
}

/** 取 connection：优先读声明式注入的 `ctx.connection`，拿不到再退回 `ctx.get`。 */
function connectionOf(ctx) {
  try {
    const declared = ctx?.connection
    if (declared !== undefined && declared !== null) return declared
  } catch {
    // 未声明属性会抛，落到下面的软取。
  }
  try {
    return typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  } catch {
    return undefined
  }
}

/** 取 pluginManager：软依赖，请求时再取（它比本插件晚就绪也不影响路由注册）。 */
function managerOf(ctx) {
  try {
    const declared = ctx?.pluginManager
    if (declared !== undefined && declared !== null) return declared
  } catch {
    // 未声明属性会抛，落到下面的软取。
  }
  try {
    return typeof ctx?.get === 'function' ? ctx.get('pluginManager') : undefined
  } catch {
    return undefined
  }
}

async function readState(ctx) {
  const manager = managerOf(ctx)
  if (!manager?.listBundles) throw new Error('pluginManager 不可用')
  const rows = bundleList(await manager.listBundles())
  return rows
    .filter((row) => row && typeof row.name === 'string')
    .map((row) => ({
      name: row.name,
      short: shortName(row.name),
      description: typeof row.description === 'string' ? row.description : '',
      version: row.version ?? '',
      enabled: row.enabled === true,
      installed: row.installed !== false,
      // 宿主自己管的包（dsh-base / dsh-web-app）不能关，列表里标注一下
      locked: Boolean(row.readOnlyReason),
    }))
    .sort((left, right) => {
      // 宿主托管（固定）排最前；其余按显示用的短名排，**不按启用状态排**——
      // 否则一拨开关条目就跳到顶部/底部，使用者找不到（2026-12-21 反馈）。
      if (left.locked !== right.locked) return left.locked ? -1 : 1
      return left.short.localeCompare(right.short) || left.name.localeCompare(right.name)
    })
}

async function handleState(ctx) {
  try {
    return json(200, { bundles: await readState(ctx) })
  } catch (error) {
    return json(500, { error: String(error?.message ?? error) })
  }
}

async function handleSet(ctx, request) {
  let body
  try {
    body = await request.json()
  } catch {
    body = {}
  }
  const name = typeof body?.name === 'string' ? body.name : ''
  const enabled = body?.enabled === true
  if (!name) return json(400, { error: '缺少 name' })
  try {
    const manager = managerOf(ctx)
    if (!manager?.setBundleEnabled) throw new Error('pluginManager 不可用')
    const change = await manager.setBundleEnabled(name, enabled)
    if (change?.error) return json(400, { error: change.error.message ?? String(change.error) })
    return json(200, {
      name,
      enabled,
      changed: change?.changed === true,
      application: change?.application ?? null,
    })
  } catch (error) {
    return json(500, { error: String(error?.message ?? error) })
  }
}

export function apply(ctx) {
  const fetchService = connectionOf(ctx)?.fetch
  if (!fetchService || typeof fetchService.register !== 'function') return

  ctx.effect(() => {
    const disposers = [
      fetchService.register({
        path: STATE_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => handleState(ctx, request),
      }),
      fetchService.register({
        path: SET_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => handleSet(ctx, request),
      }),
    ]
    return () => {
      for (const dispose of disposers) {
        try {
          const result = dispose()
          if (result && typeof result.then === 'function') result.catch(() => {})
        } catch {
          // 卸载阶段失败无处安放，也不该影响宿主。
        }
      }
    }
  }, 'boot-toggles: routes')
}
