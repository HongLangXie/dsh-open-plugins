/**
 * 工具 notify_send：让 agent（定时任务、会话、子智能体）给使用者发一条站内通知。
 *
 * 自动带上调用方会话 id 与工作区路径，使用者可在通知里一键跳回本会话，
 * 或在同一工作区新建会话处理。
 */

function sessionIdOf(exec) {
  const direct = exec?.agent?.session?.id
  if (typeof direct === 'string' && direct !== '') return direct
  const fallback = exec?.agent?.id
  return typeof fallback === 'string' && fallback !== '' ? fallback : null
}

async function sessionInfo(ctx, sessionId, exec, logger) {
  let title = ''
  let cwd = null
  const session = exec?.agent?.session
  if (session && typeof session === 'object') {
    if (typeof session.cwd === 'string' && session.cwd !== '') cwd = session.cwd
    else if (typeof session.header?.cwd === 'string' && session.header.cwd !== '') cwd = session.header.cwd
  }
  if (sessionId === null) return { title, cwd }
  try {
    const controller = ctx.get('sessionController')
    if (controller && typeof controller.list === 'function') {
      const listed = await controller.list({}, new AbortController().signal)
      const rows = Array.isArray(listed) ? listed : (Array.isArray(listed?.items) ? listed.items : [])
      const row = rows.find((item) => item?.sessionId === sessionId)
      if (row) {
        if (cwd === null && typeof row.cwd === 'string' && row.cwd !== '') cwd = row.cwd
        const value = row.projections?.values?.title
        if (typeof value === 'string') title = value
      }
    }
  } catch (error) {
    logger?.warn?.(`notify: 读调用方会话信息失败：${error.message}`)
  }
  return { title, cwd }
}

export function registerNotifyTool(ctx, { store, notify, logger }) {
  return ctx.tools.register({
    name: 'notify_send',
    description: '给使用者发一条站内「通知」：侧栏「通知」出现未读红点，并触发弹窗、任务栏闪烁与提示音。有需要使用者关注或处理的事情时调用；会自动带上当前会话与工作区，使用者可在通知里一键跳回本会话，或在同一工作区新建会话处理。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '通知标题（必填，简短）' },
        text: { type: 'string', description: '通知正文（可选）' },
        source: { type: 'string', description: '来源名称（可选；默认取当前会话标题，取不到用「会话」）' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          unread: { type: 'number' },
        },
        required: ['ok', 'id', 'unread'],
      },
      render(args, value) {
        return [{ type: 'text', text: `已发送通知「${args?.title ?? ''}」（${value?.id ?? ''}），当前未读 ${value?.unread ?? 0} 条。` }]
      },
    },
    async execute(args, exec) {
      const title = typeof args?.title === 'string' ? args.title.trim() : ''
      if (title === '') throw new Error('title 不能为空')
      const sessionId = sessionIdOf(exec)
      const info = await sessionInfo(ctx, sessionId, exec, logger)
      const source = (typeof args?.source === 'string' && args.source.trim() !== '') ? args.source.trim() : (info.title || '会话')
      const { item } = notify({
        title,
        text: typeof args?.text === 'string' ? args.text : '',
        source,
        sessionId,
        workspacePath: info.cwd,
      })
      if (item === null) throw new Error('通知内容为空')
      return { ok: true, id: item.id, unread: store.summary().unread }
    },
  })
}
