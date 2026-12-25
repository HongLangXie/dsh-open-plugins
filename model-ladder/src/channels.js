/**
 * 渠道可用性：机械/简单档"按实际情况挑渠道"的依据。
 *
 * 需求：**按实际情况自动推荐先用哪个渠道，不可用时再用下一个。**
 * 所以阶梯里不再写死一条渠道，而是给一条**候选链**（最省 → 次省 → 备份），
 * 运行时读 `<DSH_HOME>/channel-pack/state.json`（`dsh-our-free-model` 的渠道状态），
 * 用 `enabled` + `expiresAt` 过滤掉"没接 / 被禁 / 额度已过期"的那些，取第一个能用的。
 *
 * 三个必须守住的口径：
 *   1. **绝不抛**：另一台机器上没装 `our-free-model`（state.json 不存在）时，
 *      这里返回 `{}`，候选链全不可用 → 上层回落到该档的兜底 `provider`，插件照常工作；
 *   2. **纯函数可注入**：`now` / `io` / 时钟都由调用方给，测试不依赖真实时间与真实磁盘；
 *   3. **文件格式只认一条事实**：`accounts[]` 里每条有 `provider / enabled / expiresAt (ms)`。
 *      同一 provider 多条账号时取 **`expiresAt` 最大**的那条（最新那条才代表"现在能不能用"）。
 *
 * 账单口径（2026-10-22 查实，写在这里只是为了解释"为什么这个顺序"）：
 *   - `codearts`：benefit 每日免费额度，token 每天刷新 → **最省**；
 *   - `trae`：签到积分 +100/天 → 次省；
 *   - `buddy`：登录额度型 → 备份。
 * 这三条都已接入；`our-free-model` / `kilo-auto/free` 不可用（上游 128 工具上限，DSH 发 159 → 400），
 * **不在任何候选链里**。
 */
import { readFile as readFileFromDisk } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** 渠道状态文件（相对 `$DSH_HOME`）。 */
export const CHANNEL_STATE_REL = path.join('channel-pack', 'state.json')

/** 状态文件的重读间隔：每次请求都读盘没必要，60 秒最多读一次。 */
export const CHANNEL_STATE_TTL_MS = 60_000

/** 失败拉黑窗口：同一渠道 10 分钟内不再优先选它（不是"永久禁用"）。 */
export const FAILURE_WINDOW_MS = 10 * 60_000

/** 渠道的人话说明（只用于工具与日志里那句"为什么选它"，不影响判定）。 */
export const PROVIDER_NOTES = Object.freeze({
  codearts: 'benefit 每日免费额度',
  trae: '签到积分',
  buddy: '签到积分',
})

/**
 * 解析 `$DSH_HOME`。
 *
 * 自己一份，不跨插件 import（插件规范第九节第 1 条：插件之间不共享代码）。
 * 写法与 `plugins/preface/src/home.js` 一致：先 `env.DSH_HOME`，再 `os.homedir()/.dsh`。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} 绝对路径
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env?.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return path.resolve(fromEnv.trim())
  return path.join(homedir(), '.dsh')
}

/**
 * 读渠道状态：`{ provider: { enabled, expiresAt, id } }`。
 *
 * **任何异常都返回空对象，绝不抛**（文件不存在、坏 JSON、没权限、io 自己抛……一律 `{}`）。
 * 返回 `{}` 的含义是"一台渠道都判不出来" → 上层回落到兜底 provider，行为等同加候选链之前。
 *
 * @param {{ dshHome?: string, io?: { readFile?: Function } }} [options]
 * @returns {Promise<Record<string, { enabled: boolean, expiresAt: number, id: string }>>}
 */
export async function readChannelState(options = {}) {
  try {
    const dshHome = typeof options?.dshHome === 'string' && options.dshHome.trim()
      ? options.dshHome
      : resolveDshHome()
    const readFile = typeof options?.io?.readFile === 'function' ? options.io.readFile : readFileFromDisk
    const file = path.join(dshHome, CHANNEL_STATE_REL)
    const text = await readFile(file, 'utf8')
    return parseChannelState(text)
  } catch {
    // 读不到就是"没有状态"：这不是错误，另一台机器上本来就没有 channel-pack。
    return {}
  }
}

/**
 * 把 state.json 的文本解析成上面的形状（纯函数，坏输入返回 `{}`）。
 *
 * 同一 provider 多条账号时取 `expiresAt` 最大的那条；`enabled: false` 的账号不参与挑选
 * （它本来就不可用，不该顶掉同 provider 下另一条启用的账号）。
 * 如果某 provider **一条启用的都没有**，仍然留一条 `enabled: false` 的记录——
 * 让上层能说出"为什么跳过它"（`已禁用`），而不是含糊地当成"没接入"。
 *
 * @param {unknown} text
 */
export function parseChannelState(text) {
  try {
    const raw = typeof text === 'string' ? JSON.parse(text) : text
    const accounts = Array.isArray(raw?.accounts) ? raw.accounts : []
    const usable = {}
    const disabled = {}
    for (const account of accounts) {
      if (!account || typeof account !== 'object') continue
      const provider = typeof account.provider === 'string' ? account.provider.trim() : ''
      if (!provider) continue
      const expiresAt = Number.isFinite(account.expiresAt) ? account.expiresAt : 0
      const id = typeof account.id === 'string' && account.id.trim() ? account.id.trim() : provider
      const target = account.enabled === false ? disabled : usable
      const current = target[provider]
      if (!current || expiresAt > current.expiresAt) target[provider] = { enabled: account.enabled !== false, expiresAt, id }
    }
    // 只有"该 provider 一条启用的都没有"时才补上禁用记录（此时它一定不可用）。
    for (const [provider, record] of Object.entries(disabled)) {
      if (!usable[provider]) usable[provider] = record
    }
    return usable
  } catch {
    return {}
  }
}

/**
 * 按候选顺序挑第一个**可用**的渠道。
 *
 * "可用" = `enabled === true` 且 `expiresAt > now` 且不在失败拉黑窗口里。
 * 没有可用的就返回 `undefined`（上层据此事回落到该档的兜底 provider）。
 *
 * @param {readonly string[]} candidates 候选链（按优先级排）
 * @param {Record<string, object>} state `readChannelState()` 的结果
 * @param {number} [now] 毫秒时间戳（默认 `Date.now()`）
 * @param {{ isBlacklisted?: (provider: string, at: number) => boolean }} [options]
 * @returns {string | undefined}
 */
export function pickChannel(candidates, state, now, options = {}) {
  return explainPick(candidates, state, now, options).provider
}

/**
 * 和 `pickChannel` 同样的判定，但把"每个候选项为什么被跳过"一起带回来。
 *
 * 上层用它写那句"候选链都不行（codearts：额度已过期），回落到兜底 trae"——
 * 没有这句，换渠道这件事在工具输出里就是黑箱。
 *
 * @returns {{ provider: string | undefined, skipped: Array<{ provider: string, why: string }> }}
 */
export function explainPick(candidates, state, now, options = {}) {
  const at = Number.isFinite(now) ? now : Date.now()
  const isBlacklisted = typeof options?.isBlacklisted === 'function' ? options.isBlacklisted : () => false
  const skipped = []
  const list = Array.isArray(candidates) ? candidates : []
  for (const candidate of list) {
    const provider = typeof candidate === 'string' ? candidate.trim() : ''
    if (!provider) continue
    const account = state?.[provider]
    if (!account || typeof account !== 'object') {
      skipped.push({ provider, why: '未接入' })
      continue
    }
    if (account.enabled !== true) {
      skipped.push({ provider, why: '已禁用' })
      continue
    }
    const expiresAt = Number.isFinite(account.expiresAt) ? account.expiresAt : 0
    if (!(expiresAt > at)) {
      skipped.push({ provider, why: '额度已过期' })
      continue
    }
    if (isBlacklisted(provider, at)) {
      skipped.push({ provider, why: '最近失败过（10 分钟内跳过）' })
      continue
    }
    return { provider, skipped }
  }
  return { provider: undefined, skipped }
}

/** `codearts（benefit 每日免费额度）`；不认识的 provider 只回名字。 */
export function describeProvider(provider) {
  const name = typeof provider === 'string' && provider.trim() ? provider.trim() : '?'
  const note = PROVIDER_NOTES[name]
  return note ? `${name}（${note}）` : name
}

/** 把 `explainPick().skipped` 拼成一句人话（最多 4 条，别把工具输出撑爆）。 */
export function describeSkipped(skipped, limit = 4) {
  const list = Array.isArray(skipped) ? skipped.slice(0, Math.max(1, limit)) : []
  return list.map((item) => `${item?.provider ?? '?'}：${item?.why ?? '不可用'}`).join('、')
}

/**
 * 失败拉黑（简单版）：`provider → 失败时间`，窗口内的渠道在选择时被跳过。
 *
 * 只用于"这个渠道现在大概不行，先换一个"，**不做任何重试或请求改写**；
 * 窗口过了自动恢复（时间旅行由 `now` 注入，测试不依赖真实时钟）。
 *
 * @param {{ ttlMs?: number, now?: () => number }} [options]
 */
export function createFailureBlacklist(options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : FAILURE_WINDOW_MS
  const clock = typeof options.now === 'function' ? options.now : () => Date.now()
  const failures = new Map()
  const at = (value) => (Number.isFinite(value) ? value : clock())
  return {
    /** 记一次失败（provider 为空就忽略）。 */
    fail(provider, when) {
      if (typeof provider !== 'string' || !provider.trim()) return
      failures.set(provider.trim(), at(when))
    },
    /** 这个渠道现在是否在拉黑窗口里；过期的记录顺手删掉（不让 Map 无限长）。 */
    isBlacklisted(provider, when) {
      if (typeof provider !== 'string' || !provider.trim()) return false
      const failedAt = failures.get(provider.trim())
      if (!Number.isFinite(failedAt)) return false
      if (at(when) - failedAt >= ttlMs) {
        failures.delete(provider.trim())
        return false
      }
      return true
    },
    /** 清掉所有过期记录（每次请求前调用，保持有界）。 */
    prune(when) {
      const now = at(when)
      for (const [provider, failedAt] of failures) {
        if (now - failedAt >= ttlMs) failures.delete(provider)
      }
      return failures.size
    },
    /** 当前仍在窗口内的失败（给日志/排障用）。 */
    snapshot(when) {
      const now = at(when)
      const out = {}
      for (const [provider, failedAt] of failures) {
        if (now - failedAt < ttlMs) out[provider] = failedAt
      }
      return out
    },
    size() {
      return failures.size
    },
    clear() {
      failures.clear()
    },
  }
}

/**
 * 一次失败值不值得拉黑。
 *
 * 判据按宿主的错误分类写（`LlmError` 的 code：`AUTH / QUOTA / RATE_LIMIT /
 * CONTEXT_WINDOW_EXCEEDED / INVALID_REQUEST / SERVER / HTTP_<status>`）：
 * 只有"换个渠道大概就好了"的那几类才算——**限流、请求被拒、5xx、额度用尽**。
 * `AUTH`（账号要重新登录）与 `ABORTED`（人自己按了停止）**不算**：那不是渠道"临时不行"，
 * 把渠道拉黑只会让人更看不懂。
 *
 * 输入既可以是 `agent/error` 的 `{ agent, error }` 里的 error，
 * 也可以是 `turn/end` 的 `reason`（`{ kind: 'error', error: { code, status, message } }`）。
 *
 * @param {unknown} input
 * @returns {boolean}
 */
export function isTransientFailure(input) {
  try {
    const reason = input && typeof input === 'object' ? input : {}
    // `turn/end` 的 reason 只要 kind 不是 error 就与他无关（completed/aborted/interrupted…）。
    if (reason.kind !== undefined && reason.kind !== 'error') return false
    const error = reason.error && typeof reason.error === 'object' ? reason.error : reason
    const failure = error.failure && typeof error.failure === 'object' ? error.failure : error
    const codes = [error.code, error.name, failure.code]
      .filter((value) => typeof value === 'string')
      .map((value) => value.trim().toUpperCase())
    const statuses = [error.status, error.statusCode, failure.status, failure.statusCode]
      .filter((value) => Number.isFinite(value))
    const text = [error.message, failure.message]
      .filter((value) => typeof value === 'string')
      .join(' ')
    if (codes.some((code) => code === 'RATE_LIMIT' || code === 'INVALID_REQUEST' || code === 'QUOTA' || code === 'SERVER')) {
      return true
    }
    if (codes.some((code) => /^HTTP_5\d\d$/.test(code) || /^5\d\d$/.test(code))) return true
    if (statuses.some((status) => status === 429 || (status >= 500 && status <= 599))) return true
    return /rate.?limit|too many requests|invalid.?request/i.test(text)
  } catch {
    // 判不出来就"不拉黑"：宁可多试一次便宜的渠道，也不要凭一个看不懂的错误把渠道封掉。
    return false
  }
}

/**
 * 渠道状态的**带缓存读取器**：启动读一次，之后每 `ttlMs` 最多重读一次。
 *
 * 为什么要有缓存：`agent/request` 每次都读盘（一个 JSON 文件 ×每个子智能体的每一步）
 * 是白花 IO；为什么还要重读：codearts 的 access token 每天刷新，进程活过一天不重读就会
 * 一直用"过期"的旧判断把最省的那条渠道跳过。
 *
 * @param {{ dshHome?: string, io?: object, now?: () => number, ttlMs?: number }} [options]
 */
export function createChannelReader(options = {}) {
  const clock = typeof options.now === 'function' ? options.now : () => Date.now()
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : CHANNEL_STATE_TTL_MS
  const request = { dshHome: options.dshHome, io: options.io }
  let state = {}
  let readAt = 0
  let loaded = false
  let inflight = null

  const load = async () => {
    const next = await readChannelState(request)
    state = next && typeof next === 'object' ? next : {}
    readAt = clock()
    loaded = true
    return state
  }

  return {
    /**
     * 当前状态（必要时重读）。`readChannelState` 自己不抛，所以这里也不需要 try/catch 兜底。
     * 并发调用共用同一个 in-flight Promise，不会同时读两次盘。
     */
    async current(now) {
      try {
        const at = Number.isFinite(now) ? now : clock()
        // `at < readAt` = 系统时间被往回调过：当作过期，重读。
        if (loaded && at - readAt < ttlMs && at >= readAt) return state
        if (inflight) return await inflight
        inflight = load()
        try {
          return await inflight
        } finally {
          inflight = null
        }
      } catch {
        return state
      }
    },
    /** 强制下次重读（例如怀疑刚升级/刚重新登录过）。 */
    invalidate() {
      loaded = false
    },
    /** 不读盘、只看手里那份（给同步渲染用）。 */
    peek() {
      return state
    },
  }
}
