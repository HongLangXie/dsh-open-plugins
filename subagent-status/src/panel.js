/**
 * 宿主半边：把会话头部 chip 需要的只读数据暴露成客户端能远程调用的服务。
 *
 * 2026-11-19：**设置页已移除**（使用者判定：那一页没有操作入口，本质是一张状态报表，
 * 放在「设置」里位置不对）。因此这里只剩两个方法：
 *
 *   - `summary`（**单个会话**的子智能体摘要，给会话头部 chip 用：只读一个投影缓存文件，不扫全库）；
 *   - `note`（**只用于诊断**：把一行事件追加进 `<DSH_HOME>/subagent-status/client.log`，
 *     只写自己的日志文件、有界 200 行，不碰任何会话数据）。
 *
 * 随设置页一起删掉的整库快照 `status` 与台账 `ledger` 不再存在：那一刻的明细改由两个只读工具给出
 * （`subagent_status_list` 实时快照 / `subagent_status_ledger` 台账），台账文件照旧由启动那一次记账写入。
 *
 * 机制与 `sentinel` / `residue` / `git-backup` 同款（那几页都在真机上验过）：
 *   宿主：  `ctx.typert.register({ package, face:'host', invocations, model })` 声明接口，
 *          `ctx.reflect.provide('subagentStatus', service)` 把实现挂上去；
 *   客户端：`ctx.remote.$mount(REMOTE)` 后 `ctx.inject(['remote.subagentStatus'])` 拿到它。
 *
 * 两侧描述符必须**一一对应**（id / service / namespace / method / 参数名）：改一边必须同时改另一边。
 *
 * 跨边界的一切都必须是**无损 JSON**：可选值写 `null`，绝不出现 `undefined`
 * （`undefined` 在往返里会被整个丢掉，宿主判 `not lossless JSON`，见 `DSH 插件规范` 第六节）。
 */
/** 远程命名空间：客户端 `client.js` 里的 `NS` 必须与它一致。 */
export const PANEL_NAMESPACE = 'subagentStatus'

/** 包名：描述符 id 的前缀。 */
export const PANEL_PACKAGE = 'dsh-plugin-subagent-status'

/**
 * 把手写的面板服务绑到 Typert Remote 网关上（**必须有**，否则 chip 取数会被拒）。
 *
 * DSH 0.2.x 的网关在调用任何 Remote 方法**之前**强制校验接收者自带的 `typertRemote` 绑定
 * （`@deepseek-ai/dsh-api-gateway` `lib/index.js`：`validateBinding()` :1698 / `readBinding()` :1707，
 * 调用点 :1194）：`binding.service` 必须就是被提供的那个对象，`serviceKey` / `namespace` 必须与本插件
 * 命名空间一致。生成的业务服务由 `TypertRemoteService` 自动绑定；`ctx.reflect.provide()` 收到的是
 * 普通对象，没有绑定 → 每次调用都在**方法执行前**被拒成 `gateway/binding-invalid`：
 * chip 永远不出现、宿主一行代码都没跑。
 *
 * 详见 设计文档 第十节（同一个缺陷、同一种修法）。这是 `bindTypertRemote()` 的手写
 * 等价物，保持冻结的普通对象，因为本插件不引宿主包（零依赖）。
 *
 * @param {object} service 交给 `ctx.reflect.provide()` 的那个对象
 * @param {string} [namespace] 远程命名空间；默认本插件的
 * @returns {object} 同一个对象，现在带着绑定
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

/**
 * 宿主侧调用描述符，与 `client.js` 的 `REMOTE.descriptors` 一一对应。
 * @returns {readonly object[]}
 */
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

  return Object.freeze([
    // 会话头部 chip 用：只读**一个会话**的投影缓存（不扫全库，中位 ~3–4 ms）。
    descriptor('summary', ['request']),
    // 只用于诊断：客户端递上来的一行事件，宿主追加进自己的 `client.log`（有界，见 index.js）。
    descriptor('note', ['request']),
  ])
}

/**
 * 把任意值洗成**无损 JSON**：`undefined` / `NaN` / `Infinity` / 函数 / BigInt 都变成 `null`，
 * `Date` 变成 ISO 串。宿主边界只认无损 JSON，这一道是最后一道保险。
 */
function toLossless(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (Array.isArray(value)) return value.map(toLossless)
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = toLossless(item)
    return out
  }
  return null // 函数 / symbol / bigint 不跨边界
}

/** 计数：只要有限数字，其余归 0。 */
function count(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
}

/** 文本或 `null`（不写 `undefined`）。 */
function textOrNull(value) {
  if (value === null || value === undefined) return null
  return String(value)
}

/** 时间戳：`now()` 抛错或给不出可用值时退回真实时间，绝不让 chip 因为时间炸掉。 */
function stamp(now) {
  try {
    const value = now()
    if (typeof value === 'string' && value) return value
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  } catch {
    // 落到下面的兜底
  }
  return new Date().toISOString()
}

/** 概况五态计数；`total` 缺失（或不可用）时用五态之和兜底。 */
function totalsView(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const totals = {
    running: count(source.running),
    idle: count(source.idle),
    finished: count(source.finished),
    lost: count(source.lost),
    unknown: count(source.unknown),
    total: count(source.total),
  }
  if (!totals.total) {
    totals.total = totals.running + totals.idle + totals.finished + totals.lost + totals.unknown
  }
  return totals
}

/**
 * 一个会话的摘要（会话头部 chip 用）：五态计数 + 时间 + 两处"能不能判"的开关。
 *
 * `problem` 原样传（`no-cache` / `bad-session-id` / `dirs-unavailable` …），缺省写 `null`；
 * `ok` 只认显式 `true`——依赖给不出结论时宁可是 `false`，也不让 chip 假装"都跑完了"。
 */
function summaryView(raw, sessionId, now) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    sessionId: typeof source.sessionId === 'string' && source.sessionId ? source.sessionId : sessionId,
    counts: totalsView(source.counts),
    generatedAt: typeof source.generatedAt === 'string' && source.generatedAt
      ? source.generatedAt
      : stamp(now),
    ok: source.ok === true,
    problem: textOrNull(source.problem),
    livenessAvailable: source.livenessAvailable === true,
    dirsAvailable: source.dirsAvailable === true,
  }
}

/** 错误信息统一成字符串（`Error` / 字符串 / 别的怪东西）。 */
function messageOf(error) {
  if (error && typeof error.message === 'string' && error.message) return error.message
  return String(error)
}

/**
 * 造面板服务。每个方法都返回**信封**：`{ ok:true, value }` 或 `{ ok:false, error:{ code, message } }`。
 * 客户端的 `unwrap()` 只认这个形状，所以异常**绝不允许跨边界**（跨过去只会变成"未知错误"）。
 *
 * @param {object} [deps]
 * @param {((sessionId: string) => Promise<object>) | null} [deps.summary] **单会话**摘要依赖（chip 用，只读一个文件）
 * @param {((request: object) => Promise<{ file: string, lines: number|null }>) | null} [deps.note] 客户端诊断日志依赖
 * @param {() => Date|string} [deps.now] 时间源（测试可注入）；摘要缺 `generatedAt` 时用它兜底
 */
export function createPanelService({ summary: summarize = null, note = null, now = () => new Date() } = {}) {
  /**
   * 只读：**一个会话**的子智能体摘要（会话头部 chip 用）。
   *
   * 依赖缺失（或形状不对）、`sessionId` 不合法、依赖抛错，三种情况都回**信封**，绝不抛过界。
   *
   * @param {{ sessionId?: string }|null} [request]
   */
  async function summary(request) {
    if (typeof summarize !== 'function') {
      return { ok: false, error: { code: 'summary-unavailable', message: '摘要依赖没启用' } }
    }
    const sessionId = typeof request?.sessionId === 'string' ? request.sessionId.trim() : ''
    if (!sessionId) {
      return { ok: false, error: { code: 'summary-bad-session', message: 'sessionId 不合法' } }
    }
    try {
      const raw = await summarize(sessionId)
      return { ok: true, value: toLossless(summaryView(raw, sessionId, now)) }
    } catch (error) {
      return { ok: false, error: { code: 'summary-failed', message: messageOf(error) } }
    }
  }

  /**
   * **只用于诊断**：把客户端递上来的一行事件追加进 `<DSH_HOME>/subagent-status/client.log`。
   *
   * 依赖缺失回 `note-unavailable`；依赖抛错回 `note-failed`；写失败由依赖自己吞成
   * `{ file, lines:null }`（诊断日志写不进去不该让调用方炸）。
   *
   * @param {{ event?: string, sessionId?: string, detail?: string }|null} [request]
   */
  async function noteEntry(request) {
    if (typeof note !== 'function') {
      return { ok: false, error: { code: 'note-unavailable', message: '客户端日志依赖还没就绪（或形状不对）：暂时记不了诊断日志。' } }
    }
    try {
      const raw = await note(request || {})
      const source = raw && typeof raw === 'object' ? raw : {}
      const lines = source.lines === null || source.lines === undefined ? null : Number(source.lines)
      return {
        ok: true,
        value: toLossless({
          file: textOrNull(source.file),
          lines: Number.isFinite(lines) ? Math.floor(lines) : null,
        }),
      }
    } catch (error) {
      return { ok: false, error: { code: 'note-failed', message: messageOf(error) } }
    }
  }

  return { summary, note: noteEntry }
}

/**
 * 注册这半边：先声明接口，再提供实现。
 *
 * `typert` 是软依赖（`ctx.inject(['typert'], …)`，不写进插件级 `inject`）：它只在有 Web 界面的
 * profile 里存在，没它插件照常工作，只是没有 chip 的数据源。
 */
export function registerPanel(ctx, { dshHome, summary = null, note = null } = {}) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'subagent-status: typert invocations')
    // 绑定是硬要求：没有它网关在方法执行前就拒（见 bindPanelService()）。
    scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(createPanelService({ summary, note })))
    const home = dshHome ? `，DSH_HOME=${dshHome}` : ''
    ctx.logger?.info?.(`subagent-status: 会话头部 chip 服务已挂载（remote.${PANEL_NAMESPACE}，只读${home}）`)
  })
}
