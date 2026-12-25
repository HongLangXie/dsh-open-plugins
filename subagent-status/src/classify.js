/**
 * 判定"这个子智能体现在是什么状态"——**纯函数，不碰文件系统、不碰宿主**。
 *
 * 为什么是五态（宿主源码已查实，别凭直觉改）：
 * - `agents.get(childId)` **只说明 agent 还活着**，不代表它正在跑；
 * - 真正"在跑"是 `agents.get(childId).status === 'running'`
 *   （`@deepseek-ai/dsh-agent-loop`：`idle` / `maintenance` 都算空闲，其余算 running）；
 * - 宿主的 AgentStatus 只有 `'idle' | 'running'`，**没有 closed / disposed**，
 *   所以"它没了"只能靠 `agents.get(id) === undefined` 判断。
 *
 * 判定顺序（下面的 `classifyEntry` 就是照这个顺序写的，优先级从高到低）：
 *   1. agent 在、status 是 running        → running（正在跑一轮）
 *   2. agent 在、status 是 idle           → idle（刚跑完还挂着，可以继续）
 *   3. agent 在、但 status 拿不到         → unknown（**不要**当成 running）
 *   4. agent 不在、子会话目录还在         → finished（跑完了）
 *   5. agent 不在、子会话目录也没了       → lost（失联：只显示，**绝不删**）
 *   6. 拿不到 agents 服务                 → unknown（拿不到就未知，不猜）
 *
 * `facts` 的形状（由调用方算好，本文件不认识宿主）：
 *   { agentExists: true|false|null,      // null = 拿不到 agents 服务（或调用抛错）
 *     agentStatus: 'running'|'idle'|null,// null = agent 在但读不到状态
 *     dirExists: boolean|null }          // null = 会话目录列表拿不到（保守扩充，见下）
 *
 * 关于 `dirExists` 的 null：契约里它是 `boolean`，但"连 `sessions/` 都读不到"时
 * 若硬塞 false 就会把整批条目误判成失联（这是最吓人也最容易被误当真的结论），
 * 所以这里多认一种"不知道"，判成 unknown 并把理由写清。true/false 的语义一个字没改。
 */

export const STATE = Object.freeze({
  RUNNING: 'running',
  IDLE: 'idle',
  FINISHED: 'finished',
  LOST: 'lost',
  UNKNOWN: 'unknown',
})

export const STATE_TEXT = Object.freeze({
  running: '运行中',
  idle: '空闲',
  finished: '已完成',
  lost: '失联',
  unknown: '未知',
})

/** 五态的固定顺序：计数与渲染都按它来，别在别处再排一遍。 */
export const STATE_ORDER = Object.freeze([
  STATE.RUNNING,
  STATE.IDLE,
  STATE.FINISHED,
  STATE.LOST,
  STATE.UNKNOWN,
])

/**
 * 状态的中文名。未知的取值原样返回（不吞掉信息），空值给"未知"。
 * @param {string|null|undefined} state
 * @returns {string}
 */
export function stateText(state) {
  const key = typeof state === 'string' ? state : String(state ?? '')
  if (Object.prototype.hasOwnProperty.call(STATE_TEXT, key)) return STATE_TEXT[key]
  return key === '' ? STATE_TEXT.unknown : key
}

/** 判定结果：状态 + 一句中文理由（设置页、工具、台账共用这一句）。 */
function verdict(state, why) {
  return { state, why }
}

/** 条目里的 childId（去空白；不是字符串就当没有）。 */
function childIdOf(entry) {
  const raw = entry?.childId
  return typeof raw === 'string' ? raw.trim() : ''
}

/**
 * 判一条子智能体记录。
 *
 * @param {{ childId?: string, label?: string, mode?: string, createdAt?: number|null }|null} entry
 * @param {{ agentExists?: boolean|null, agentStatus?: 'running'|'idle'|null, dirExists?: boolean|null }} [facts]
 * @returns {{ state: string, why: string }}
 */
export function classifyEntry(entry, facts) {
  const childId = childIdOf(entry)
  // 空 childId 不是"一条正常的子智能体"，但它也不是"失联"——给它 unknown，理由写明白。
  if (!childId) return verdict(STATE.UNKNOWN, '没有 childId（不是一条正常的子智能体记录）')

  const agentExists = facts?.agentExists
  const agentStatus = facts?.agentStatus
  const dirExists = facts?.dirExists

  // ① agent 还在：以它的 status 为准（running / idle / 拿不到）
  if (agentExists === true) {
    if (agentStatus === STATE.RUNNING) {
      return verdict(
        STATE.RUNNING,
        dirExists === false
          ? 'agent 正在跑一轮（会话目录已不在，但 agent 还活着，以它为准）'
          : 'agent 正在跑一轮',
      )
    }
    if (agentStatus === STATE.IDLE) {
      return verdict(
        STATE.IDLE,
        dirExists === false
          ? 'agent 还挂着但不在跑（idle）；会话目录已不在'
          : 'agent 还挂着但不在跑（idle）',
      )
    }
    // agent 在、status 读不到：**不要**当成 running
    return verdict(STATE.UNKNOWN, 'agent 在，但读不到它的状态，不猜')
  }

  // ② agent 不在了：看子会话目录还在不在
  if (agentExists === false) {
    if (dirExists === true) return verdict(STATE.FINISHED, '没有活 agent，目录还在')
    if (dirExists === false) return verdict(STATE.LOST, '没有活 agent，目录也没了')
    return verdict(STATE.UNKNOWN, '没有活 agent，但会话目录列表拿不到，不猜')
  }

  // ③ 拿不到 agents 服务（或调用抛错）：未知，不当成"没在跑"
  return verdict(STATE.UNKNOWN, '拿不到 agents 服务，不猜')
}

/**
 * 五态计数。
 *
 * - 认不出来的取值一律并进 `unknown`（不静默丢掉一行）；
 * - `total` 是**行数**，所以四类之和永远等于它。
 *
 * @param {Array<{ state?: string }>|null|undefined} rows
 * @returns {{ running: number, idle: number, finished: number, lost: number, unknown: number, total: number }}
 */
export function countStates(rows) {
  const counts = { running: 0, idle: 0, finished: 0, lost: 0, unknown: 0, total: 0 }
  for (const row of Array.isArray(rows) ? rows : []) {
    const state = row?.state
    if (STATE_ORDER.includes(state)) counts[state] += 1
    else counts.unknown += 1
    counts.total += 1
  }
  return counts
}
