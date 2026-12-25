// 编排器（orchestrator）暴露给宿主的五个工具。
//
// 分工：
//   - 纯逻辑（工作区匹配、会话行归一化、投递模式判断、id 缩短）全部在 model.js；
//   - 宿主服务访问（列工作区/会话、拿 agent、投递消息）全部在 state.js；
//   - 这里只负责参数校验、按需组合、以及把结果包成统一的 { ok, summary, details }。
//
// 约定：所有 execute 都自己兜住异常，绝不向宿主抛 —— 宿主最怕工具把整轮打断。
import { buildUserMessage, isSubagentSession, matchWorkspace, normalizePath, normalizeSessionRow, sendMode, shortId } from './model.js'
import { ensureAgent, getService, listSessions, listWorkspaces, sendToAgent } from './state.js'

// 工具的统一输出结构：ok + 摘要必填，details 放机器可读的细节。
export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    details: {},
  },
  required: ['ok', 'summary'],
  additionalProperties: false,
}

// 把工具结果渲染成模型能读的一段文本：第一行摘要，后面可选一段 JSON 详情。
export function render(_args, value) {
  let text = String(value?.summary ?? '(没有输出)')
  if (value?.details !== undefined) {
    text += '\n\n```json\n' + JSON.stringify(value.details, null, 2) + '\n```'
  }
  return [{ type: 'text', text }]
}

// ---------------------------------------------------------------- 通用小工具

// details 里塞函数/undefined/奇怪对象都可能让宿主序列化炸掉，先过一遍 JSON。
const jsonSafe = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)))

const ok = (summary, details) => ({ ok: true, summary: String(summary), details: jsonSafe(details) })
const fail = (summary, details) => ({ ok: false, summary: String(summary), details: jsonSafe(details) })

// 未预料的异常统一收口：不抛给宿主，只回一条可读的错误。
const internal = (error) => fail('工具内部错误：' + (error?.message ?? error), { code: 'internal' })

const NO_SERVICE_MESSAGE = '宿主没有 workspaceController/sessionController 服务，读不到工作区'
const noServiceFailure = () => fail(NO_SERVICE_MESSAGE, { code: 'no-service' })

// 每个工具都要挂同一份输出声明。
const output = { schema: OUTPUT_SCHEMA, render }

// 工作区/候选的展示名：标题优先，其次路径，最后 id。
function workspaceLabel(workspace) {
  if (!workspace) return ''
  return String(workspace.title ?? workspace.path ?? workspace.workspaceId ?? '')
}

// matchWorkspace 的返回形状可能带一层 { ok, workspace }，也可能直接就是工作区对象。
// 这里两种都认，认不出来就当没匹配上。
function pickWorkspace(matched) {
  if (!matched || matched.ok === false) return null
  if (matched.workspace) return matched.workspace
  if (matched.workspaceId || matched.path || matched.title) return matched
  return null
}

// 解析用户给的工作区说法；成功返回 { workspace }，失败返回 { reason, candidates }。
function resolveWorkspace(workspaces, query) {
  const matched = matchWorkspace(workspaces, query)
  const workspace = pickWorkspace(matched)
  if (workspace) return { workspace }
  return {
    reason: matched?.reason === 'ambiguous' ? 'ambiguous' : 'not-found',
    candidates: Array.isArray(matched?.candidates) ? matched.candidates : [],
  }
}

// 拼“找不到/无法确定工作区”的 summary，带上候选，方便模型自己改口重试。
function workspaceFailSummary(prefix, query, resolved) {
  const labels = (resolved?.candidates ?? []).map(workspaceLabel).filter(Boolean)
  const suffix = labels.length > 0 ? `（候选：${labels.join('、')}）` : ''
  return prefix + (query || '(空)') + suffix
}

// prompt 校验：去空白后不能为空，也不能超长。返回 { prompt } 或 { error }。
function readPrompt(raw, limits) {
  const prompt = typeof raw === 'string' ? raw.trim() : ''
  if (!prompt) {
    return { error: fail('prompt 不能为空（去空白后什么都没有）', { code: 'prompt-invalid' }) }
  }
  if (prompt.length > limits.maxPromptChars) {
    return {
      error: fail(`prompt 太长：${prompt.length} 字符，上限 ${limits.maxPromptChars}`, {
        code: 'prompt-invalid',
        length: prompt.length,
        maxPromptChars: limits.maxPromptChars,
      }),
    }
  }
  return { prompt }
}

// 读工作区列表（listWorkspaces 返回 { items }，这里顺手兼容直接给数组的实现）。
async function loadWorkspaces(ctx) {
  const result = await listWorkspaces(ctx)
  if (Array.isArray(result?.items)) return result.items
  if (Array.isArray(result)) return result
  return []
}

// 读会话列表并逐行归一化；坏行直接丢掉，不让一条脏数据毁掉整个列表。
async function loadSessionRows(ctx) {
  const result = await listSessions(ctx)
  const raw = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : []
  return raw.map((row) => normalizeSessionRow(row)).filter(Boolean)
}

// 投递消息。sendToAgent 可能返回 false / { ok:false }，也可能直接抛，统一成 { ok, message }。
async function deliver(agent, prompt) {
  try {
    const result = await sendToAgent(agent, buildUserMessage(prompt))
    if (result === false) return { ok: false, message: '宿主拒绝投递' }
    if (result && typeof result === 'object' && result.ok === false) {
      return { ok: false, message: String(result.message ?? result.error ?? '宿主拒绝投递') }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) }
  }
}

// session_send / session_continue 共用的投递实现，避免两处逻辑漂移。
// 顺序：拒绝自我投递 → 校验 prompt → 定位目标会话 → 判运行状态 → 取 agent → 投递。
async function sendToSession(ctx, exec, limits, payload) {
  const sessionId = payload?.sessionId
  const callerId = exec?.agent?.session?.id ?? null

  // 给“当前这一轮自己”投递会把宿主的状态机绕乱，直接拒绝。
  if (callerId && callerId === sessionId) {
    return fail('不能给当前会话自己投递（会绕乱这一轮）', { code: 'self-target', sessionId })
  }

  const checked = readPrompt(payload?.prompt, limits)
  if (checked.error) return checked.error
  const text = checked.prompt

  // 找不到会话行不报错：按“离线”处理，靠 ensureAgent 去恢复。
  let row = null
  try {
    const rows = await loadSessionRows(ctx)
    row = rows.find((item) => item.sessionId === sessionId) ?? null
  } catch {
    row = null
  }

  if (row?.origin === 'subagent') {
    return fail('目标是子智能体会话，不驱动它', { code: 'target-subagent', sessionId })
  }

  // 目标在跑时默认不插队；是否允许排队由 model.sendMode 统一裁决。
  const mode = sendMode({ running: row?.running === true, queue: payload?.queue === true })
  const allowed = typeof mode === 'boolean' ? mode : mode?.allowed === true
  if (!allowed) {
    return fail('目标会话正在运行，默认不插队；要排队请传 queue:true', {
      code: 'target-running',
      sessionId,
      running: true,
    })
  }

  const ensured = await ensureAgent(ctx, sessionId)
  const agent = ensured?.agent ?? null
  const resumed = ensured?.resumed === true
  if (!agent) {
    return fail('这个会话既不在内存里、也恢复不了（可能已删除）', { code: 'no-agent', sessionId })
  }

  const sent = await deliver(agent, text)
  if (!sent.ok) {
    return fail(`消息没发出去：${sent.message}`, { code: 'send-failed', sessionId, message: sent.message })
  }

  return ok(`已把消息投递给 ${shortId(sessionId)}（${resumed ? '冷会话已恢复' : '会话在内存里'}）`, {
    sessionId,
    running: row?.running === true,
    resumed,
    delivered: true,
  })
}

// ---------------------------------------------------------------- 工具 1：工作区总览

function buildWorkspacesTool(ctx) {
  return {
    name: 'session_workspaces',
    description:
      '列出宿主里注册的工作区：路径、标题、会话数、正在运行的会话数。当你不确定有哪些工作区、或想先看清“哪个工作区里还有活着的会话”时先调它；只读，不改变任何状态。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output,
    async execute(_args, _exec) {
      try {
        let items
        try {
          items = await loadWorkspaces(ctx)
        } catch (error) {
          if (error?.code === 'no-service') return noServiceFailure()
          throw error
        }
        const list = Array.isArray(items) ? items : []
        // 会话索引只是附带信息，读不到就不影响工作区列表本身。
        const rows = await loadSessionRows(ctx).catch(() => [])
        const runningIds = new Set(rows.filter((row) => row?.running === true).map((row) => row.sessionId))

        const workspaces = list.map((workspace) => {
          const sessionIds = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : null
          const pathKey = workspace?.path ? normalizePath(workspace.path) : null

          // 有 sessionIds 就按它算；没有就按会话行的 workspacePath 归堆。
          const sessionCount = sessionIds
            ? sessionIds.length
            : pathKey
              ? rows.filter(
                  (row) => row?.workspacePath && normalizePath(row.workspacePath) === pathKey,
                ).length
              : 0
          const runningCount = sessionIds
            ? sessionIds.filter((id) => runningIds.has(id)).length
            : pathKey
              ? rows.filter(
                  (row) =>
                    row?.running === true &&
                    row?.workspacePath &&
                    normalizePath(row.workspacePath) === pathKey,
                ).length
              : 0

          return {
            workspaceId: workspace?.workspaceId ?? null,
            title: workspace?.title ?? null,
            path: workspace?.path ?? null,
            sessionCount,
            runningCount,
          }
        })

        const total = workspaces.length
        const running = workspaces.reduce((sum, item) => sum + item.runningCount, 0)
        return ok(`共 ${total} 个工作区，其中 ${running} 个会话正在运行`, { workspaces, total })
      } catch (error) {
        return internal(error)
      }
    },
  }
}

// ---------------------------------------------------------------- 工具 2：会话列表

function buildListTool(ctx, limits) {
  return {
    name: 'session_list',
    description:
      '列出会话清单，可按工作区、运行状态筛选，用来拿 sessionId 以便后续投递。当你要找“某个工作区里有哪些会话”“现在哪些会话在跑”“那个会话的 id 是什么”时用它；默认不列子智能体会话（includeSubagents:true 才列）。只读，不会唤醒或改动任何会话。',
    parameters: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: '只列这个工作区：给路径、id 或标题，能唯一匹配即可',
        },
        status: {
          type: 'string',
          enum: ['running', 'idle'],
          description: '只看正在运行（running）或空闲（idle）的会话',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: '最多显示多少条，默认 20，上限 50',
        },
        includeSubagents: {
          type: 'boolean',
          description: '是否把子智能体会话也列出来，默认 false',
        },
      },
      additionalProperties: false,
    },
    output,
    async execute(args = {}, _exec) {
      try {
        let wsItems
        try {
          wsItems = await loadWorkspaces(ctx)
        } catch (error) {
          if (error?.code === 'no-service') return noServiceFailure()
          throw error
        }

        let filtered
        try {
          filtered = await loadSessionRows(ctx)
        } catch (error) {
          if (error?.code === 'no-service') return noServiceFailure()
          throw error
        }

        if (args?.includeSubagents !== true) {
          filtered = filtered.filter((row) => row.origin !== 'subagent')
        }

        const query = typeof args?.workspace === 'string' ? args.workspace.trim() : ''
        if (query) {
          const resolved = resolveWorkspace(Array.isArray(wsItems) ? wsItems : [], query)
          if (!resolved.workspace) {
            const code = resolved.reason === 'ambiguous' ? 'workspace-ambiguous' : 'workspace-not-found'
            return fail(workspaceFailSummary('找不到工作区：', query, resolved), {
              code,
              candidates: resolved.candidates,
            })
          }
          const targetPath = resolved.workspace?.path ? normalizePath(resolved.workspace.path) : ''
          const targetId = resolved.workspace?.workspaceId ?? ''
          filtered = filtered.filter((row) => {
            if (targetPath && row.workspacePath) return normalizePath(row.workspacePath) === targetPath
            if (targetId && row.workspaceId) return row.workspaceId === targetId
            return false
          })
        }

        if (args?.status === 'running') {
          filtered = filtered.filter((row) => row.running === true)
        } else if (args?.status === 'idle') {
          filtered = filtered.filter((row) => row.running !== true)
        }

        // 在跑的先显示，同组按标题排；标题可能为空，统一成字符串再比。
        const sorted = [...filtered].sort((a, b) => {
          const rankA = a.running === true ? 0 : 1
          const rankB = b.running === true ? 0 : 1
          if (rankA !== rankB) return rankA - rankB
          return String(a.title ?? '').localeCompare(String(b.title ?? ''))
        })

        const total = filtered.length
        const runningCount = filtered.filter((row) => row.running === true).length
        const limit = Math.min(limits.maxLimit, Math.max(1, Number(args?.limit) || limits.defaultLimit))
        const items = sorted.slice(0, limit).map((row) => ({
          sessionId: row.sessionId ?? null,
          shortId: row.sessionId ? shortId(row.sessionId) : null,
          title: row.title ?? null,
          workspacePath: row.workspacePath ?? null,
          running: row.running === true,
          origin: row.origin ?? null,
        }))

        return ok(`共 ${total} 个会话（其中 ${runningCount} 个在跑），显示前 ${items.length} 个`, {
          total,
          shown: items.length,
          items,
        })
      } catch (error) {
        return internal(error)
      }
    },
  }
}

// ---------------------------------------------------------------- 工具 3：新建会话

function buildCreateTool(ctx, limits) {
  return {
    name: 'session_create',
    description:
      '在指定工作区新开一个会话，并把首条任务立刻投递进去。工作区不限于你当前所在的——这正是把任务交给别的工作区（并行开工）的办法；可用 agentPreset 指定新会话用哪套预设。子智能体调用会被拒绝（防止无限递归），请在顶层会话里用。',
    parameters: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: '目标工作区：路径、id 或标题，能唯一匹配即可；可以是当前工作区之外的工作区',
        },
        prompt: { type: 'string', description: '投递给新会话的首条任务' },
        agentPreset: { type: 'string', description: '可选：新会话使用的 agent 预设名' },
      },
      required: ['workspace', 'prompt'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}, exec) {
      try {
        // 1) 子智能体再开会话会无限递归，直接堵住。
        if (isSubagentSession(exec?.agent?.session)) {
          return fail('子智能体不能再开新会话（防止无限递归）；请在顶层会话里调用', {
            code: 'subagent-caller',
          })
        }

        // 2) prompt 校验。
        const checked = readPrompt(args?.prompt, limits)
        if (checked.error) return checked.error
        const prompt = checked.prompt

        // 3) 找到目标工作区。
        let wsItems
        try {
          wsItems = await loadWorkspaces(ctx)
        } catch (error) {
          if (error?.code === 'no-service') return noServiceFailure()
          throw error
        }
        const query = typeof args?.workspace === 'string' ? args.workspace.trim() : ''
        if (!query) {
          return fail('找不到/无法确定工作区：（工作区为空）', {
            code: 'workspace-not-found',
            candidates: [],
          })
        }
        const resolved = resolveWorkspace(Array.isArray(wsItems) ? wsItems : [], query)
        if (!resolved.workspace) {
          const code = resolved.reason === 'ambiguous' ? 'workspace-ambiguous' : 'workspace-not-found'
          return fail(workspaceFailSummary('找不到/无法确定工作区：', query, resolved), {
            code,
            candidates: resolved.candidates,
          })
        }
        const workspace = resolved.workspace

        // 4) 必须能建会话。
        const controller = getService(ctx, 'sessionController')
        if (!controller || typeof controller.create !== 'function') {
          return fail('宿主没有提供 sessionController.create，开不了会话', { code: 'no-service' })
        }

        // 5) 建会话。工作区挂载失败时宿主通常已经把会话建出来了，能拿到 id 就继续用。
        const agentPreset =
          typeof args?.agentPreset === 'string' && args.agentPreset.trim() ? args.agentPreset.trim() : ''
        let created = null
        let attached = true
        try {
          created = await controller.create({
            workspaceId: workspace.workspaceId,
            ...(agentPreset ? { agentPreset } : {}),
          })
        } catch (error) {
          const attachFailure = error?.code === 'session/workspace-attach-failed' && error?.details?.sessionId
          if (!attachFailure) {
            const message = error?.message ?? String(error)
            return fail('建会话失败：' + message, { code: 'create-failed', message })
          }
          created = { sessionId: error.details.sessionId }
          attached = false
        }

        const sessionId = created?.sessionId ?? created?.id ?? null
        if (!sessionId) {
          return fail('建会话失败：宿主没有返回会话 id', {
            code: 'create-failed',
            message: 'missing sessionId',
          })
        }

        // 6) 拿它的 agent；拿不到就别假装投递成功。
        const ensured = await ensureAgent(ctx, sessionId)
        const agent = ensured?.agent ?? null
        if (!agent) {
          return fail(`会话已建（${sessionId}），但拿不到它的 agent，任务没发出去`, {
            code: 'no-agent',
            sessionId,
          })
        }

        // 7) 投递首条任务。
        const sent = await deliver(agent, prompt)
        if (!sent.ok) {
          return fail(`会话已建（${sessionId}），但消息没发出去：${sent.message}`, {
            code: 'send-failed',
            sessionId,
            message: sent.message,
          })
        }

        // 8) 成功：把会话是谁、在哪个工作区、有没有挂上工作区都说清楚。
        const label = workspace?.title ?? workspace?.path ?? workspace?.workspaceId ?? '目标工作区'
        return ok(`已在「${label}」开好会话 ${shortId(sessionId)}，任务已投递`, {
          sessionId,
          workspaceId: workspace?.workspaceId ?? null,
          workspacePath: workspace?.path ?? null,
          delivered: true,
          attached,
          agentPreset: agentPreset || null,
        })
      } catch (error) {
        return internal(error)
      }
    },
  }
}

// ---------------------------------------------------------------- 工具 4：投递消息

function buildSendTool(ctx, limits) {
  return {
    name: 'session_send',
    description:
      '把一条消息投递给一个已存在的会话：用于跨会话指挥、唤醒冷会话、给别的工作区派活。目标正在运行时默认不插队，需要排队请传 queue:true；不能给“当前这个会话”自己投递；目标是子智能体会话时不动它。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标会话 id（用 session_list 拿）' },
        prompt: { type: 'string', description: '要投递的内容' },
        queue: {
          type: 'boolean',
          description: '目标正在运行时是否排队等待，默认 false（直接拒绝）',
        },
      },
      required: ['sessionId', 'prompt'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}, exec) {
      try {
        return await sendToSession(ctx, exec, limits, {
          sessionId: args?.sessionId,
          prompt: args?.prompt,
          queue: args?.queue === true,
        })
      } catch (error) {
        return internal(error)
      }
    },
  }
}

// ---------------------------------------------------------------- 工具 5：让会话继续

function buildContinueTool(ctx, limits) {
  return {
    name: 'session_continue',
    description:
      '让一个已存在的会话继续干活（默认发“继续”）。当它上一轮被打断、停下来，或你只想推动它往前走时用它；规则与 session_send 相同（不能给自己投递、目标在跑的默认不插队）。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标会话 id（用 session_list 拿）' },
        text: { type: 'string', description: '要发的内容，默认“继续”' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    output,
    async execute(args = {}, exec) {
      try {
        const text = typeof args?.text === 'string' && args.text.trim() ? args.text.trim() : '继续'
        // 复用 session_send 的完整实现，不复制一遍规则。
        const result = await sendToSession(ctx, exec, limits, {
          sessionId: args?.sessionId,
          prompt: text,
          queue: false,
        })
        if (!result.ok) return result
        return ok(`已让 ${shortId(args?.sessionId)} 继续（${result.details?.resumed ? '冷恢复' : '内存中'}）`, {
          ...(result.details ?? {}),
          text,
        })
      } catch (error) {
        return internal(error)
      }
    },
  }
}

// ---------------------------------------------------------------- 注册入口

export function registerTools(ctx, config = {}) {
  // 调用方可以按需覆盖默认上限（例如测试里把 defaultLimit 调小）。
  const limits = { defaultLimit: 20, maxLimit: 50, maxPromptChars: 20000, ...config }

  const definitions = [
    buildWorkspacesTool(ctx),
    buildListTool(ctx, limits),
    buildCreateTool(ctx, limits),
    buildSendTool(ctx, limits),
    buildContinueTool(ctx, limits),
  ]

  for (const definition of definitions) {
    ctx.tools.register(definition)
  }

  return definitions
}
