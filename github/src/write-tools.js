/**
 * The two write tools: open an issue, add a comment.
 *
 * Both sit behind the **two gates** : `readOnly` must be
 * off, and the call must carry `confirm: true`. The gates run before the request
 * builder is even reached, so a refused write cannot have touched the network
 * (pinned by a call-counting fake fetch in the test suite).
 */
import { parseRepoRef } from './api.js'
import { GitHubError } from './http.js'
import {
  ACCOUNT_PARAM, TIMEOUT_PARAM, DEFAULT_TOOL_TIMEOUT_MS, text, labelsOf, fail,
  nullable, requireReady, assertWriteAllowed, rateSchema,
} from './tooling.js'

/** `POST /repos/{owner}/{repo}/issues` */
function registerCreateIssue(ctx, deps) {
  return ctx.tools.register({
    name: 'github_create_issue',
    description: '在仓库里开一个 issue。**写操作**：需要 readOnly=false 且 confirm=true，缺一个都在发请求之前拒绝。'
      + '什么时候用：用户明确要求建 issue 时；只是"建议"或"记一下"不要调用。',
    parameters: {
      type: 'object',
      properties: {
        account: ACCOUNT_PARAM,
        repo: { type: 'string', description: 'owner/name，例如 octocat/Hello-World' },
        title: { type: 'string', description: '标题（不能为空）' },
        body: { type: 'string', description: '正文（Markdown，可选）' },
        labels: { type: 'array', items: { type: 'string' }, description: '标签名数组（可选；标签必须已存在）' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不发出任何请求）' },
        timeoutMs: TIMEOUT_PARAM,
      },
      required: ['repo', 'title', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' }, number: { type: 'number' }, title: { type: 'string' },
          url: nullable('string'), state: nullable('string'),
          readOnly: { type: 'boolean' }, rate: rateSchema,
        },
      },
      render(args, value) {
        return [{ type: 'text', text: `已开 issue #${value?.number}：${value?.title ?? ''}${value?.url ? `（${value.url}）` : ''}` }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const { settings, readiness, api } = await deps.runtime(args)
        assertWriteAllowed(settings, args, '开 issue')
        requireReady(readiness, '再开 issue')
        const ref = parseRepoRef(args?.repo)
        const title = text(args?.title).trim()
        if (!title) throw new GitHubError('invalid-argument', 'github: title 不能为空')
        const created = await api.createIssue({
          ...ref, title, body: text(args?.body).trim(), labels: labelsOf(args?.labels), timeoutMs: args?.timeoutMs,
        })
        return {
          ok: true,
          number: created.number,
          title: created.title,
          url: created.url,
          state: created.state,
          readOnly: false,
          rate: created.rate,
        }
      } catch (error) {
        throw fail(error, '开 issue')
      }
    },
  })
}

/** `POST /repos/{owner}/{repo}/issues/{number}/comments` */
function registerComment(ctx, deps) {
  return ctx.tools.register({
    name: 'github_comment',
    description: '给 issue（或 PR —— PR 也是 issue，number 通用）加一条评论。'
      + '**写操作**：需要 readOnly=false 且 confirm=true，缺一个都在发请求之前拒绝。'
      + '什么时候用：用户明确要求在某个 issue/PR 下留言时。',
    parameters: {
      type: 'object',
      properties: {
        account: ACCOUNT_PARAM,
        repo: { type: 'string', description: 'owner/name，例如 octocat/Hello-World' },
        number: { type: 'number', description: 'issue / PR 号（#123 里的 123）' },
        body: { type: 'string', description: '评论正文（Markdown，不能为空）' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不发出任何请求）' },
        timeoutMs: TIMEOUT_PARAM,
      },
      required: ['repo', 'number', 'body', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' }, number: { type: 'number' }, commentId: { type: 'number' },
          url: nullable('string'), createdAt: nullable('string'),
          readOnly: { type: 'boolean' }, rate: rateSchema,
        },
      },
      render(args, value) {
        return [{ type: 'text', text: `已给 #${value?.number} 加评论（id=${value?.commentId}）${value?.url ? `：${value.url}` : ''}` }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const { settings, readiness, api } = await deps.runtime(args)
        assertWriteAllowed(settings, args, '发评论')
        requireReady(readiness, '再发评论')
        const ref = parseRepoRef(args?.repo)
        const number = Number(args?.number)
        if (!Number.isInteger(number) || number < 1) {
          throw new GitHubError('invalid-argument', 'github: number 必须是正整数（#123 里的 123）')
        }
        const body = text(args?.body).trim()
        if (!body) throw new GitHubError('invalid-argument', 'github: 评论正文不能为空')
        const added = await api.comment({ ...ref, number, body, timeoutMs: args?.timeoutMs })
        return {
          ok: true,
          number,
          commentId: added.id,
          url: added.url,
          createdAt: added.createdAt,
          readOnly: false,
          rate: added.rate,
        }
      } catch (error) {
        throw fail(error, '发评论')
      }
    },
  })
}

/** Register the two write tools; returns their disposers. */
export function registerWriteTools(ctx, deps) {
  const disposers = []
  for (const register of [registerCreateIssue, registerComment]) {
    const dispose = register(ctx, deps)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return disposers
}
