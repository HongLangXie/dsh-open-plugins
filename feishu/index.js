/**
 * feishu — 宿主半边入口。
 *
 * 两条半边：
 *   - 工具：`src/tools.js` 注册 `feishu_status` / `feishu_auth` / `feishu_search` /
 *     `feishu_read`（只读，四件）；
 *   - 页签：`src/panel-service.js` 提供 Remote 方法，`client.js` 把它渲染成主界面
 *     的「飞书」页签（`conversation.view`）。
 *
 * 规范见仓库 `docs/设计/插件规范.md`：零依赖、免构建、注册必须可逆。
 * 设计正文见 `docs/设计/feishu.md`。
 */

import fs from 'node:fs'
import { registerTools } from './src/tools.js'
import { resolveDshHome } from './src/settings.js'

export const name = 'feishu'

/**
 * 只有 `tools` 是硬依赖。
 *
 * `typert` 不该列进来：它只存在于带 Web UI 的 profile，缺它时插件仍然应该能提供
 * 那五个工具（插件规范 5.2）。写进 `inject` 等于宣称"没有它插件就跑不起来"，
 * 那是错的语义。
 */
export const inject = ['tools']

export const PANEL_NAMESPACE = 'feishu'
export const PANEL_PACKAGE = 'dsh-plugin-feishu'

/**
 * 方法 → 参数名，**契约真源是 `client.js` 的 `REMOTE`**（`test/client.test.mjs`
 * 逐字钉住它）。这里必须与它一致：方法名、顺序、参数名一个都不能差，否则页签能
 * 渲染但按钮全是死的。
 *
 * `panelInvocations()` 必须同步可用（`typert.register` 在同步回调里等着），而
 * `panel-service.js` 是按"动态 import + try/catch"装载的，所以这里保留一份同步
 * 常量。`registerPanel()` 在装载成功后会把两边对一遍，漂移会在日志里喊出来。
 */
const PANEL_SPEC = Object.freeze({
  status: [],
  authUrl: [],
  authPoll: [],
  search: ['q', 'count'],
  list: ['folderToken', 'pageToken'],
  // The tab passes `refresh` so "强制刷新" can bypass the local cache (0.4.0); the gateway
  // validates the argument names against THIS table, so a stale copy here fails at runtime
  // with `gateway/arguments-invalid … unexpected "refresh"` (2026-11-03).
  getDoc: ['id', 'type', 'refresh'],
  saveDoc: ['id', 'title', 'body', 'folderToken'],
  deleteDoc: ['id', 'type'],
  clearCache: ['scope'],
  // 「实时」模式：编辑一个块后先在本机拿到新块，不落库（saveDoc 仍是唯一写入路径）。
  preview: ['text'],
  // 设置页：读有效配置 / 保存白名单内的数字。
  getSettings: [],
  updateSettings: ['patch'],
  createFolder: ['name', 'folderToken'],
  renameDoc: ['id', 'name', 'docType'],
  moveDoc: ['id', 'folderToken', 'docType'],
  localSearch: ['q', 'limit'],
  deleteFolder: ['id'],
  renameFolder: ['id', 'name', 'parentToken'],
  syncLocal: [],
  getImages: ['id'],
})

const PANEL_METHODS = Object.freeze(Object.keys(PANEL_SPEC))

/**
 * 宿主侧的 Remote 调用描述。字段形状与 `plugins/yuque/index.js` 的
 * `panelInvocations()` 一致（`codec.mode: 'src-json'` 对应客户端那边的
 * 严格 codec；客户端用的是 `strict` + `typeSymbol`，两边各管一层，别互相抄）。
 */
export function panelInvocations() {
  return Object.freeze(PANEL_METHODS.map((method) => Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${method}`,
    service: PANEL_NAMESPACE,
    namespace: PANEL_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(PANEL_SPEC[method].map((param) => Object.freeze({
      name: param,
      wire: param,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    result: Object.freeze({ mode: 'src-json' }),
  })))
}

/** 把两份契约表对一遍；不一致只告警（页签仍然挂上，靠日志定位）。 */
function assertContractInSync(mod, logger) {
  try {
    const methods = Array.isArray(mod?.PANEL_METHODS) ? mod.PANEL_METHODS : null
    const parameters = mod?.PANEL_PARAMETERS && typeof mod.PANEL_PARAMETERS === 'object'
      ? mod.PANEL_PARAMETERS
      : null
    if (!methods || !parameters) return
    const expected = PANEL_METHODS.join(',')
    if (methods.join(',') !== expected) {
      logger?.warn?.(`feishu: panel-service 的方法表与 index.js 不一致（${methods.join(',')} != ${expected}）`)
      return
    }
    for (const method of PANEL_METHODS) {
      const actual = Array.isArray(parameters[method]) ? parameters[method].join(',') : ''
      if (actual !== PANEL_SPEC[method].join(',')) {
        logger?.warn?.(`feishu: 方法 ${method} 的参数名不一致（${actual} != ${PANEL_SPEC[method].join(',')}）`)
      }
    }
  } catch (error) {
    logger?.warn?.(`feishu: 契约自检失败（不影响使用）：${error?.message ?? error}`)
  }
}

/**
 * 挂页签半边：只在 `typert` 就绪时做（那是宿主提供 Remote 网关的地方）。
 *
 * `panel-service.js` 用**动态 import + try/catch**：打包/安装时万一缺了这一个文件，
 * 用户失去的应该是"飞书页签"，而不是那五个工具甚至整个插件。
 */
export function registerPanel(ctx, { dshHome, configDefaults = {}, fetchImpl } = {}) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({
        services: Object.freeze([]),
        events: Object.freeze([]),
        objects: Object.freeze([]),
      }),
    }), 'feishu: typert invocations')

    // `provide()` 在 import 解析后才执行，所以要先记住本 fiber 是否已经销毁：
    // 插件被卸载后还去 provide，只会抛一个没人听的错误。
    let disposed = false
    scope.effect(() => () => { disposed = true }, 'feishu: panel-service guard')

    void (async function mountPanel() {
      let mod
      let shared
      try {
        mod = await import('./src/panel-service.js')
        shared = await import('./src/panel-shared.js')
      } catch (error) {
        ctx.logger?.warn?.(`feishu: 页签服务加载失败（工具仍可用）：${error?.message ?? error}`)
        return
      }
      try {
        if (disposed) return
        const create = shared?.sharedPanelService ?? mod?.createPanelService
        const bind = mod?.bindPanelService
        if (typeof create !== 'function' || typeof bind !== 'function') {
          ctx.logger?.warn?.('feishu: panel-service.js / panel-shared.js 缺少 createPanelService / sharedPanelService / bindPanelService，页签服务未挂载')
          return
        }
        assertContractInSync(mod, ctx.logger)
        // 绑定是必需的：少了 `typertRemote`，网关会在方法体之前就以
        // `gateway/binding-invalid` 拒掉每一次调用（页签能画、按钮没反应）。
        const service = bind(create({
          // 用外层 ctx（不是 inject 得到的 scope）：服务要拿 credentials 之类的
          // 软依赖，scoped context 会拒绝没 inject 过的服务。
          ctx,
          dshHome,
          configDefaults,
          fetchImpl,
        }))
        scope.reflect.provide(PANEL_NAMESPACE, service)
        ctx.logger?.info?.('feishu: 页签服务已挂载（remote.feishu）；令牌只进 <DSH_HOME>/feishu/session.json')

        // 旧版快照的**定时**清理：不等下一次保存。每 30 分钟问一次"到期没"，
        // 真正的间隔由设置里的 versionSweepHours 决定（默认 6 小时，0 = 关）。
        // 云端 → 本地镜像的定时拉取：飞书不会主动推送（桌面机没有回调地址），所以靠拉。
        // 每 5 分钟问一次"到期没"，真正间隔由设置 localSyncMinutes 决定（默认 10，0 = 只手动）。
        // 本地改完就同步：监 listening 本地镜像目录，静默 3 秒后跑一轮（自己写文件期间静默 12 秒，防自触发）。
        if (typeof service.syncLocal === 'function') {
          try {
            const { createChangeGate, watchNotes } = await import('./src/local-watch.js')
            const { notesDir } = await import('./src/local-notes.js')
            const gate = createChangeGate({ debounceMs: 3000, quietMs: 12_000 })
            const dir = notesDir(dshHome)
            const watcher = watchNotes({ notesDir: dir, gate, onChange: () => { void service.syncLocal().catch(() => {}) }, fsImpl: fs })
            ctx.logger?.info?.('feishu: 已监听本地镜像目录（改动 3 秒后自动同步到云端）')
            scope.effect(() => () => { watcher.stop() }, 'feishu: local notes watcher')
          } catch (error) {
            ctx.logger?.warn?.('feishu: 本地目录监听没挂上（定时同步照旧）：' + (error && error.message ? error.message : error))
          }
        }

        if (typeof service.syncLocal === 'function') {
          const pull = () => { void service.syncLocal().catch(() => {}) }
          const firstPull = setTimeout(pull, 60_000)
          const pullTimer = setInterval(pull, 5 * 60_000)
          if (typeof firstPull.unref === 'function') firstPull.unref()
          if (typeof pullTimer.unref === 'function') pullTimer.unref()
          scope.effect(() => () => {
            clearTimeout(firstPull)
            clearInterval(pullTimer)
          }, 'feishu: local sync timer')
        }

        if (typeof service.sweepVersions === 'function') {
          const tick = () => { void service.sweepVersions().catch(() => {}) }
          const first = setTimeout(tick, 90_000)
          const timer = setInterval(tick, 30 * 60_000)
          if (typeof first.unref === 'function') first.unref()
          if (typeof timer.unref === 'function') timer.unref()
          scope.effect(() => () => {
            clearTimeout(first)
            clearInterval(timer)
          }, 'feishu: version sweep timer')
        }
      } catch (error) {
        ctx.logger?.warn?.(`feishu: 页签服务挂载失败（工具仍可用）：${error?.message ?? error}`)
      }
    })()
  })
}

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  const deps = { dshHome, configDefaults: config, fetchImpl: undefined }
  try {
    registerTools(ctx, deps)
  } catch (error) {
    ctx.logger?.warn?.(`feishu: 工具注册失败：${error?.message ?? error}`)
  }
  registerPanel(ctx, deps)
  ctx.logger?.info?.(`feishu: 已注册 4 个只读工具（feishu_status / feishu_auth / feishu_search / feishu_read），DSH_HOME=${dshHome}`)
}
