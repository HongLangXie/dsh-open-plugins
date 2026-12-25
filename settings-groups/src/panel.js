/**
 * 设置页，宿主半边：把「哪些已装插件属于哪一类」算好交给客户端。
 *
 * 机制与 `guard-check` / `residue` / `sentinel` 完全相同（那几个都真机验过）：
 *   host:   ctx.typert.register({ package, face:'host', invocations, model })
 *           ctx.reflect.provide('settingsGroups', service)
 *   client: ctx.remote.$mount(REMOTE)，然后 ctx.inject(['remote.settingsGroups'])
 *
 * 本文件里 `panelInvocations()` 与 `client.js` 的 `REMOTE.descriptors` **必须一一对应**
 * （id / service / namespace / method / 参数名）。改一侧就要改另一侧，否则页面能渲染、
 * 点开会话来静默没有数据。
 *
 * 只有 `list` 一个方法：这个插件只读分类，**没有保存、没有写设置**。
 */
import os from 'node:os'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { classifyBundles } from './classify.js'

/** Remote 命名空间：`client.js` 里那个 NS 必须等于它。 */
export const PANEL_NAMESPACE = 'settingsGroups'

/** 包名：每个描述符 id 的前缀。 */
export const PANEL_PACKAGE = 'dsh-plugin-settings-groups'

/**
 * 给交给 `ctx.reflect.provide()` 的普通对象补上 Remote 绑定。
 *
 * DSH 0.2.x 解析 Remote 接收端时要求它带 `typertRemote` 绑定（service / serviceKey /
 * namespace），否则每次调用在方法执行**之前**就被网关判 `gateway/binding-invalid`：
 * 页面渲染正常、按钮点了没反应、宿主也不会收到任何调用。生成式服务由
 * `TypertRemoteService` 自动带上，手写服务必须自己补。
 *
 * @param {object} service 将交给 reflect.provide 的对象
 * @param {string} [namespace]
 * @returns {object} 同一个对象，已带上绑定
 */
export function bindPanelService(service, namespace = PANEL_NAMESPACE) {
  if (!service || typeof service !== 'object') throw new TypeError('bindPanelService: service 必须是对象')
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return service
}

/** 宿主侧调用描述符，与 `client.js` 的 `REMOTE.descriptors` 一一对应（本插件只有 `list`）。 */
export function panelInvocations() {
  const descriptor = (method, parameters) => Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${method}`,
    service: PANEL_NAMESPACE,
    namespace: PANEL_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters.map((name) => Object.freeze({
      name,
      wire: name,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    result: Object.freeze({ mode: 'src-json' }),
  })
  return Object.freeze([descriptor('list', ['request'])])
}

/**
 * 排障落点：客户端每次尝试分组时会把「它看到的现场」随 `list({diag})` 带上来，这里落成一个小文件。
 * 目的只有一个：**界面出错时能隔着用户把现场拿回来**（本机浏览器控制扩展离线，看不到 DOM）。
 * 只写 `<DSH_HOME>/settings-groups/client-diag.json` 这一个文件，写失败静默忽略，绝不影响返回。
 */
const DIAG_DIR = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'settings-groups')

async function writeDiag(payload) {
  try {
    await mkdir(DIAG_DIR, { recursive: true })
    await writeFile(path.join(DIAG_DIR, 'client-diag.json'), `${JSON.stringify({ at: new Date().toISOString(), ...payload }, null, 2)}\n`, 'utf8')
  } catch (error) { /* 排障信息写不下就算了，绝不能因此让 list 失败 */ }
}

/** 宿主半边的存活标记：区分「客户端没跑」与「客户端跑了但连不上宿主」。 */
async function writeHost(note) {
  try {
    await mkdir(DIAG_DIR, { recursive: true })
    await writeFile(path.join(DIAG_DIR, 'host.json'), `${JSON.stringify({ at: new Date().toISOString(), ...note }, null, 2)}\n`, 'utf8')
  } catch (error) { /* 同上，静默 */ }
}

/**
 * 组装面板服务。方法返回信封 `{ok:true,value}` / `{ok:false,error:{code,message}}`——
 * 客户端只认这个形状，异常绝不允许穿过边界（穿过去那边只会显示"未知错误"）。
 *
 * `pluginManager` 是**软依赖**：不进 `inject`、也不写 `ctx.pluginManager`
 * （cordis 访问未声明的服务会直接抛 `cannot get property ... without inject`）。
 *
 * @param {{ctx?: object}} deps 宿主 ctx（只用来 `ctx.get('pluginManager')`）
 */
export function createPanelService({ ctx } = {}) {
  /** 只读：已装 bundle → 四类 + 对齐设置页 id 的候选键。`request.diag` 只是排障负载，可选。 */
  const list = async (request) => {
    try {
      const diag = request && typeof request === 'object' ? request.diag : null
      if (diag && typeof diag === 'object') await writeDiag(diag)
      await writeHost({ listCalls: 1, diagPath: path.join(DIAG_DIR, 'client-diag.json') })
      const pm = ctx?.get?.('pluginManager')
      if (!pm || typeof pm.listBundles !== 'function') {
        return {
          ok: false,
          error: { code: 'no-plugin-manager', message: '宿主没有 pluginManager 服务，取不到已装插件清单' },
        }
      }
      const bundles = await pm.listBundles()
      return { ok: true, value: classifyBundles(bundles) }
    } catch (error) {
      return {
        ok: false,
        error: { code: 'list-failed', message: `读取已装插件清单失败：${String(error?.message ?? error)}` },
      }
    }
  }

  return { list }
}

/** 注册设置页：先声明接口，再提供实现。`typert` 是可选依赖（只有带 Web UI 的 profile 才有）。 */
export function registerPanel(ctx) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'settings-groups: typert invocations')
    // 传外层 ctx：软依赖要在**每次调用时**现取，不能在这一刻固化成快照
    scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(createPanelService({ ctx })))
    ctx.logger?.info?.('settings-groups: 设置页服务已挂载（remote.settingsGroups）')
    void writeHost({ typertRegistered: true, namespace: PANEL_NAMESPACE, diagDir: DIAG_DIR })
  })
}
