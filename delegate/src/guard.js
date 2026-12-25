/**
 * 按 agent 装"调用点闸门"与"解释段"。
 *
 * **这两件事必须分开判（prompt caching 的前提）**：
 *   - **闸门**（`installGuard`）只装**顶层**：子智能体必须能自由读写，不能被 delegate 拦；
 *   - **解释段**（`installNotice`）装给**所有** agent，并且正文**逐字节相同**。
 *
 * 为什么段必须父子一致（实测，父子两份 session log 的 `system/message` 逐字节比对）：
 *   父级 system prompt 7,892 字符 / 9,522 字节，子级只有 6,640 字符 / 6,662 字节，
 *   差的 1,252 字符正是本插件的段（`preface:standing-orders` + `delegate:adaptive` + 两个空行）。
 *   断点落在第 125 字符（harness identity + persona 之后）→ 子级只有前 125 字节能命中父级缓存，
 *   后面 6,515 字符的宿主段与 **105,019 字节的工具 schema** 全部作废。
 *   **所以"父子的段不一样"本身就是缓存命中率的一刀，不是小瑕疵。**
 *
 * 为什么用 `tools.guard()` 而不是 `tools.restrict()`：
 *   - `restrict` 是**静态**的：装上去就一直在，没法"这一轮大、下一轮小"；
 *   - `guard` 是**调用点**判：返回字符串就拒这次调用（理由是模型可见的），
 *     而且**即使工具被 restrict 隐藏，guard 仍会看到这次调用**——所以两者的组合是有意义的。
 *
 * 两条硬约束（宿主源码）：
 *   1. `tools.restrict()` 只能在 agent 作用域里调（全局调用直接抛错）；
 *      `guard()` 可以全局注册，但**作用域内注册才只影响这个 agent**。
 *   2. `agent/created` 是串行事件，**注入的 Fiber 必须 await**，否则首次请求组装可能抢在安装前。
 */
import { NOTICE_SECTION } from './settings.js'
import { cwdOf, isTopLevel, modeKeyOf, sessionIdOf } from './scope.js'

/**
 * @param {{ settings: object, policy: object, logger?: object }} options
 * @returns {{ install: (agent: object) => unknown, uninstall: (agent: object) => void, disposeAll: () => void, installedCount: () => number }}
 */
export function createGuard({ settings, policy, modes, logger, note } = {}) {
  /** @type {Map<object, { dispose?: () => unknown }>} */
  const installed = new Map()
  const warned = new Set()

  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    try {
      logger?.warn?.(`delegate: ${message}`)
    } catch {
      // 日志失败不影响会话。
    }
  }

  /**
   * 装到某个 agent 的作用域里。返回注入的 Fiber（**调用方必须 await**）。
   */
  function install(agent) {
    if (!agent || typeof agent !== 'object') return undefined
    const existing = installed.get(agent)
    if (existing !== undefined) return existing

    const topLevel = isTopLevel(agent)
    // 子智能体**也要装段**（父子 system prompt 必须逐字节相同，见文件头注释）；
    // 只有"既不是顶层、又明确不要段"时才完全跳过——那样确实没有任何东西可装。
    if (!topLevel && settings.notice === false) return undefined

    const agentCtx = agent.ctx
    if (!agentCtx || typeof agentCtx.inject !== 'function') {
      warnOnce('no-agent-ctx', `拿不到 agent 作用域上下文（${sessionIdOf(agent) ?? '?'}），本次不装`)
      return undefined
    }

    const fallbackSessionId = sessionIdOf(agent)
    // 开关用哪个 id 查：顶层是自己的，子智能体是父级的（父子文本必须一致，见文件头）。
    const modeKey = modeKeyOf(agent)
    // 安装时的形状证据：宿主换了 Agent 形状会让 sessionIdOf 拿不到 → 档位全读成 off → 闸门自我禁用。
    // 这一行就是那种时候唯一能看的东西，所以留在日志里。
    try {
      note?.(
        `install: topLevel=${topLevel} keys=[${Object.keys(agent ?? {}).slice(0, 10).join(',')}] ` +
        `id=${String(agent?.id ?? '-')} sessionId=${String(fallbackSessionId ?? '-')} modeKey=${String(modeKey ?? '-')}`,
      )
    } catch {
      // 记账失败不影响安装。
    }
    // 懒建状态时要用：某些会话（IM / 远程工作区）不一定能等到 turn/start。
    const fallbackCwd = cwdOf(agent?.session)
    let fiber
    try {
      fiber = agentCtx.inject(['tools', 'systemPrompt'], (scoped) => {
        // 闸门只给顶层：子智能体必须能自由读写、不能被 delegate 拦。
        // `skipSubagents: false` 是老的逃生阀，只影响"闸门给不给子智能体"；段无论如何都装。
        if (topLevel || settings.skipSubagents === false) {
          installGuard(scoped, { policy, fallbackSessionId, fallbackCwd, warnOnce })
        }
        // 段给所有人：父子 system prompt 必须逐字节相同，否则子级前缀全 miss。
        // 拿不到 systemPrompt 时它自己 warn 一次并跳过，不会让整个 install 失败。
        installNotice(scoped, { settings, policy, modeKey, warnOnce })
      })
    } catch (error) {
      warnOnce('inject-failed', `作用域注入失败（本次闸门与解释段都不装）：${describe(error)}`)
      return undefined
    }

    installed.set(agent, fiber)
    return fiber
  }

  function uninstall(agent) {
    const fiber = installed.get(agent)
    if (fiber === undefined) return
    installed.delete(agent)
    try {
      const result = fiber.dispose?.()
      if (result && typeof result.then === 'function') {
        result.then(undefined, (error) => warnOnce('dispose-failed', `释放作用域注册失败：${describe(error)}`))
      }
    } catch (error) {
      warnOnce('dispose-failed', `释放作用域注册失败：${describe(error)}`)
    }
  }

  function disposeAll() {
    for (const agent of [...installed.keys()]) uninstall(agent)
  }

  return { install, uninstall, disposeAll, installedCount: () => installed.size }
}

/**
 * 调用点闸门：所有工具调用都会经过它，是否拒绝由 policy 按"这一轮该不该拆"决定。
 *
 * ⚠️ **这里绝不能改成 `tools.restrict()`**。restrict 会把工具从模型视图里隐藏：
 *   - 一旦 `subagent` / `subagent_fork` 被漏在 allow 名单外，主智能体就既不能改文件
 *     也不能派人——**委派死锁**（2026-10-30 真机事故的形态）；
 *   - guard 是"调用时拒绝"，工具仍在清单里；就算策略判错，下一轮/到顶也会放行，
 *     而且 `subagent` 永远先于拒绝逻辑放行（见 policy.decide 与 settings.ESCAPE_TOOLS）。
 * 源码审计测试 `test/delegate.escape.test.mjs` 会扫描本目录，禁止重新出现 restrict 调用。
 */
function installGuard(scoped, { policy, fallbackSessionId, fallbackCwd, warnOnce }) {
  const tools = scoped?.tools
  if (!tools || typeof tools.guard !== 'function') {
    warnOnce('no-guard', '宿主没有提供 tools.guard()，本次装不了调用点闸门')
    return
  }
  try {
    tools.guard((exec) => {
      const agent = exec?.agent
      const sessionId = (agent !== undefined ? sessionIdOf(agent) : undefined) ?? fallbackSessionId
      // cwd 只用于"懒建状态"时探一次规模；拿不到就交给 policy 的默认（按小活处理）。
      const cwd = (agent !== undefined ? cwdOf(agent?.session) : undefined) ?? fallbackCwd
      return policy.decide(sessionId, exec, { cwd })
    })
  } catch (error) {
    warnOnce('guard-failed', `注册调用点闸门失败：${describe(error)}`)
  }
}

/**
 * 解释段：**同一会话、同一档内逐字节恒定**；是否出现与正文都由**会话档次**决定。
 *
 * ⚠️ 这段要装给**每一个** agent（顶层与子智能体都装，正文完全相同）：
 * 子级 system prompt 与父级**逐字节相同**，它的请求前缀才能命中父级的缓存。
 * 只装顶层 = 子级少一段 = 断点前移，后面成千上万字节全部重算（见文件头注释）。
 * 所以子智能体查档次用的是**父会话的 id**（`scope.modeKeyOf`），父子才会拿到同一份正文。
 *
 * 为什么不按"这一轮该不该拆"动态给正文：这段在 **system prompt** 里，
 * prompt caching 的前提是请求前缀**逐字节相同**。以前正文里带本轮时长、调用次数、已派几个，
 * 每个请求都不一样（而且它紧跟 preface、order 11，后面还有几千 token 的工具说明与上下文）
 * ——前缀一变，后面全部不能命中。现在只放该档的静态文案，动态数字挪进拒绝理由（tool result）。
 *
 * 唯一的变量是**档次**：关着返回空串（宿主把空段过滤掉，等于这段不存在），加速/加急各一份。
 * 它只在人切档时才变，所以缓存最多在"切档那一次"失效一次。
 */
function installNotice(scoped, { settings, policy, modeKey, warnOnce }) {
  if (settings.notice === false) return
  const prompt = scoped?.systemPrompt
  if (!prompt || typeof prompt.section !== 'function') {
    warnOnce('no-system-prompt', '宿主没有提供 systemPrompt.section()，本次不注入解释段')
    return
  }
  try {
    prompt.section({
      name: NOTICE_SECTION,
      order: settings.noticeOrder,
      // 正文是静态文案、没有任何占位符；保留 interpolate:false 只是别让宿主把它当模板。
      interpolate: false,
      text: () => (typeof policy?.noticeText === 'function' ? policy.noticeText(modeKey) : settings.noticeText),
    })
  } catch (error) {
    warnOnce('notice-failed', `注入解释段失败：${describe(error)}`)
  }
}

function describe(error) {
  return String(error?.message ?? error ?? '未知错误')
}
