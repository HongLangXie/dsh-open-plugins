/**
 * web-toggle — host half.
 *
 * 按会话把 `web_search` / `web_fetch` 从模型视图里隐藏（或放回去），并给输入栏那个开关
 * 提供读写通道。默认**开着**（不改变宿主原有行为），只有使用者显式关掉才生效。
 *
 * 为什么需要它：宿主只提供"工具级"控制（profile 里 `search: false` 或换搜索后端），
 * 没有会话级开关；而 `ctx.tools.restrict()` 在 agent 作用域里就能做这件事，并且带可撤销句柄。
 *
 * 规范见仓库 DSH 插件规范：零依赖、免构建、注册必须可逆。
 */

import { WEB_TOOLS, createToggleStore, defaultStateFile } from './src/state.js'
import { applyRestriction, syncAgents } from './src/restrict.js'
import { registerToggleRoutes } from './src/routes.js'

export const name = 'web-toggle'

// `agents` 是硬依赖（没有它就没有会话可管）；`tools` 用来注册只读状态工具；
// `connection` 只用于界面开关，走软取。
export const inject = ['agents', 'tools']

export function apply(ctx, config) {
  const log = (message) => {
    try {
      ctx.logger?.info?.(`web-toggle: ${message}`)
    } catch {
      // 日志失败不影响开关。
    }
  }

  const store = createToggleStore({
    file: config?.persist === false ? undefined : defaultStateFile(process.env.DSH_HOME),
    defaults: config?.defaultEnabled !== false,
    log,
  })

  /** 路由是否已挂上（状态工具如实报告，不推断）。 */
  const routeState = { registered: false }

  /** @type {Map<string, () => void>} 每个会话当前装着的"禁止联网"撤销函数。 */
  const installed = new Map()

  // **同步**读回上次的状态：必须在任何 agent 创建 / 请求组装之前就把账本定下来，
  // 否则重启后的第一轮会按默认值（开）跑——使用者看到的就是"重启后默认打开"。
  const restored = store.loadSync()
  log(`启动读回 ${restored} 条会话状态（默认 ${config?.defaultEnabled === false ? '关' : '开'}）`)

  // 兜底对齐一次：读回之后再按账本校准所有活着的 agent（含读回失败的极端情况）。
  ctx.effect(() => {
    const { applied, lifted } = syncAgents(ctx.agents.list(), (id) => store.enabled(id), { installed, log })
    if (applied || lifted) log(`启动对齐：关掉 ${applied} 个、放回 ${lifted} 个`)
    return () => {}
  }, 'web-toggle: 启动对齐')

  // 新会话：按账本装限制。串行事件，必须 await（否则第一次请求会抢在限制之前）。
  ctx.on('agent/created', async (agent) => {
    const sessionId = typeof agent?.id === 'string' ? agent.id : ''
    if (sessionId === '') return
    const result = applyRestriction(agent, store.enabled(sessionId), { installed, log })
    if (result === 'applied') log(`新会话 ${sessionId}：联网已关闭`)
  })

  // 会话消失时清账，避免 Map 只增不减。
  ctx.on('agent/disposed', (agent) => {
    const sessionId = typeof agent?.id === 'string' ? agent.id : ''
    if (sessionId !== '') installed.delete(sessionId)
  })

  // 界面开关：**等 `connection` 就绪再挂**。
  //
  // 这里踩过一个真坑：原先用 `ctx.get('connection')` 软取，插件 apply 时网关常常还没起来，
  // 于是路由根本没注册；而 `/api/*` 整片都在鉴权层后面，`curl` 打到不存在的路径也回
  // `unauthorized`——看起来"挂着"，实际是空的。现在改成 `ctx.inject(['connection'])`，
  // 并且把"到底挂没挂上"记进 `routeState`，由状态工具如实报告。
  ctx.inject(['connection'], (scope) => {
    let registered = false
    scope.effect(() => {
      const dispose = registerToggleRoutes(scope, {
        store,
        installed,
        agents: ctx.agents,
        log,
        onRegistered: (value) => {
          registered = value
          routeState.registered = value
        },
      })
      routeState.registered = registered
      return () => {
        if (typeof dispose === 'function') {
          try {
            const result = dispose()
            if (result && typeof result.then === 'function') result.catch(() => {})
          } catch {
            // 卸载阶段失败无处安放。
          }
        }
        registered = false
        routeState.registered = false
      }
    }, 'web-toggle: 界面开关路由')
  })

  // 卸载时把所有限制松开（禁用插件 = 恢复宿主原有行为，不能留下"联网一直关着"）。
  ctx.effect(() => () => {
    for (const [sessionId, dispose] of installed) {
      try {
        dispose()
      } catch {
        // 同上。
      }
      installed.delete(sessionId)
    }
  }, 'web-toggle: 卸载清理')

  // 给模型一个只读查询口：它不该在"联网被关掉"时盲猜原因。
  ctx.tools.register({
    name: 'web_toggle_status',
    description: '查看本会话的联网开关状态（开/关），以及关掉时被隐藏的工具名。只读、不发网络请求。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          enabled: { type: 'boolean' },
          hides: { type: 'string' },
          persisted: { type: 'boolean' },
          file: { type: 'string' },
          route: { type: 'boolean' },
        },
        required: ['sessionId', 'enabled', 'hides', 'persisted', 'file', 'route'],
        additionalProperties: false,
      },
      render(args, value) {
        return [{
          type: 'text',
          text: [
            `会话：${value?.sessionId}`,
            `联网：${value?.enabled ? '开' : '关'}`,
            `关掉时隐藏：${value?.hides}`,
            `本次改动已写入磁盘：${value?.persisted ? '是' : '否（只读回，未写）'}`,
            `状态文件：${value?.file}`,
            `界面路由：${value?.route ? '已挂上' : '未挂上（按钮不可用）'}`,
          ].join('\n'),
        }]
      },
    },
    async execute(_args, exec) {
      const sessionId = String(exec?.agent?.id ?? '')
      return {
        sessionId,
        enabled: store.enabled(sessionId),
        hides: WEB_TOOLS.join(', '),
        persisted: store.saved(),
        file: config?.persist === false ? '(已关闭持久化)' : defaultStateFile(process.env.DSH_HOME),
        route: routeState.registered,
      }
    },
  })

  // 与输入栏按钮同一条逻辑的会话内入口：按钮走 HTTP，这里给"没有界面也能切"的场合
  // （CLI、排障、以及插件自己的端到端验证）。只动**当前会话**，不接受别的会话 id。
  ctx.tools.register({
    name: 'web_toggle_set',
    description:
      '开启/关闭**当前会话**的联网搜索：关掉会把 web_search 与 web_fetch 从模型视图里隐藏，'
      + '打开会立刻放回。等价于输入框左侧那个「联网」按钮。不需要联网，立即生效。',
    parameters: {
      type: 'object',
      properties: {
        on: { type: 'boolean', description: 'true = 允许联网，false = 关闭联网' },
      },
      required: ['on'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          enabled: { type: 'boolean' },
          result: { type: 'string' },
        },
        required: ['sessionId', 'enabled', 'result'],
        additionalProperties: false,
      },
      render(args, value) {
        return [{ type: 'text', text: `会话 ${value?.sessionId}：联网${value?.enabled ? '开' : '关'}（${value?.result}）` }]
      },
    },
    async execute(args, exec) {
      const sessionId = String(exec?.agent?.id ?? '')
      const on = args?.on === true
      store.set(sessionId, on)
      const agent = ctx.agents.get(sessionId)
      const result = agent === undefined
        ? 'no-live-agent（下次创建时生效）'
        : applyRestriction(agent, on, { installed, log })
      log(`会话 ${sessionId} → 联网${on ? '开' : '关'}（${result}）`)
      return { sessionId, enabled: store.enabled(sessionId), result }
    },
  })
}
