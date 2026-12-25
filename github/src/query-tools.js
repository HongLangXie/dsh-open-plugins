/**
 * The six read-only query tools: who am I, repositories, one repository,
 * issues, pull requests, Actions runs.
 *
 * All of them return trimmed shapes with `null` for missing values - an
 * `undefined` property makes the host reject the result as "not lossless JSON"
 * (plugin spec 6) - and none of them can write anything.
 */
import { clampLimit, parseRepoRef, DEFAULT_RUNS_LIMIT, MAX_RUNS_LIMIT } from './api.js'
import {
  ACCOUNT_PARAM, TIMEOUT_PARAM, DEFAULT_TOOL_TIMEOUT_MS, text, labelsOf, fail, nullable, requireReady,
  rateSchema, rateLine,
} from './tooling.js'

/** `GET /user` - the connectivity proof. */
function registerWhoami(ctx, deps) {
  return ctx.tools.register({
    name: 'github_whoami',
    description: '用某个账户调 GET /user，返回 login / 名字 / 公开仓库数 / 剩余 rate limit（含重置时间）。'
      + '这是"这个 PAT 通不通、登录的是谁"的自证工具：第一次配完账户、换了 token、或遇到 401 时先用它。只读。',
    parameters: {
      type: 'object',
      properties: { account: ACCOUNT_PARAM, timeoutMs: TIMEOUT_PARAM },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          login: nullable('string'), name: nullable('string'),
          htmlUrl: nullable('string'),
          publicRepos: nullable('number'), privateRepos: nullable('number'),
          followers: nullable('number'), rate: rateSchema,
        },
      },
      render(args, value) {
        return [{
          type: 'text',
          text: `${value?.login ?? '?'}（${value?.name ?? '无名字'}）｜公开仓库 ${value?.publicRepos ?? '?'} 个`
            + `｜${rateLine(value?.rate)}`,
        }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { readiness, api } = await deps.runtime(args)
        requireReady(readiness, '再查')
        return await api.user(args?.timeoutMs)
      } catch (error) {
        throw fail(error, '读取当前账户')
      }
    },
  })
}

/** `GET /user/repos` or `/orgs/{org}/repos`. */
function registerRepos(ctx, deps) {
  return ctx.tools.register({
    name: 'github_repos',
    description: '列仓库：默认列当前 token 能看到的仓库（GET /user/repos，按最近更新排序）；给 org 就列该组织的仓库。'
      + 'visibility 过滤 public/private，q 在本地按名字/描述/语言过滤，limit 控制条数。'
      + '什么时候用：找仓库名、看哪些仓库最近活跃。只读。',
    parameters: {
      type: 'object',
      properties: {
        account: ACCOUNT_PARAM,
        org: { type: 'string', description: '组织名（不填就是当前账户自己的仓库）' },
        limit: { type: 'number', description: '最多返回几条，默认 20，上限 100' },
        visibility: { type: 'string', description: 'public / private / all（默认 all）' },
        q: { type: 'string', description: '本地过滤关键字（匹配 owner/name、描述、语言）' },
        timeoutMs: TIMEOUT_PARAM,
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          org: nullable('string'), fetched: { type: 'number' }, returned: { type: 'number' },
          truncated: { type: 'boolean' }, rate: rateSchema,
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                fullName: nullable('string'), owner: nullable('string'),
                name: nullable('string'), private: { type: 'boolean' }, archived: { type: 'boolean' },
                description: nullable('string'), defaultBranch: nullable('string'),
                language: nullable('string'), stars: nullable('number'),
                forks: nullable('number'), openIssues: nullable('number'),
                pushedAt: nullable('string'), updatedAt: nullable('string'),
                htmlUrl: nullable('string'),
              },
            },
          },
        },
      },
      render(args, value) {
        const rows = (value?.items ?? []).map((item) => `- ${item.fullName}  ★${item.stars ?? 0}  `
          + `${item.private ? '私有' : '公开'}${item.archived ? ' 已归档' : ''}  ${item.language ?? '—'}  更新 ${item.updatedAt ?? '?'}`)
        const head = `仓库 ${value?.returned ?? 0}/${value?.fetched ?? 0}${value?.truncated ? '（已截断）' : ''}`
        return [{ type: 'text', text: [head, ...(rows.length ? rows : ['（没有匹配的仓库）'])].join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { readiness, api } = await deps.runtime(args)
        requireReady(readiness, '再列仓库')
        const limit = clampLimit(args?.limit)
        const listed = await api.repos({
          org: text(args?.org).trim() || null,
          limit,
          visibility: text(args?.visibility).trim().toLowerCase() || null,
          timeoutMs: args?.timeoutMs,
        })
        const needle = text(args?.q).trim().toLowerCase()
        const matched = needle
          ? listed.items.filter((item) => [item.fullName, item.description, item.language]
            .some((field) => typeof field === 'string' && field.toLowerCase().includes(needle)))
          : listed.items
        const items = matched.slice(0, limit)
        return {
          org: listed.org,
          fetched: listed.items.length,
          returned: items.length,
          truncated: matched.length > items.length,
          rate: listed.rate,
          items,
        }
      } catch (error) {
        throw fail(error, '列仓库')
      }
    },
  })
}

/** `GET /repos/{owner}/{repo}` */
function registerRepo(ctx, deps) {
  return ctx.tools.register({
    name: 'github_repo',
    description: '读单个仓库详情：stars、默认分支、开放 issue 数、最近 push、可见性、topics、许可证。'
      + 'repo 写成 owner/name。什么时候用：确认一个仓库的现状/默认分支/活跃度。只读。',
    parameters: {
      type: 'object',
      properties: {
        account: ACCOUNT_PARAM,
        repo: { type: 'string', description: 'owner/name，例如 deepseek-ai/deepseek-harness' },
        timeoutMs: TIMEOUT_PARAM,
      },
      required: ['repo'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          fullName: nullable('string'), owner: nullable('string'),
          name: nullable('string'), private: { type: 'boolean' }, archived: { type: 'boolean' },
          description: nullable('string'), defaultBranch: nullable('string'),
          language: nullable('string'), stars: nullable('number'),
          forks: nullable('number'), openIssues: nullable('number'),
          pushedAt: nullable('string'), updatedAt: nullable('string'),
          htmlUrl: nullable('string'), visibility: nullable('string'),
          topics: { type: 'array', items: { type: 'string' } }, sizeKb: nullable('number'),
          watchers: nullable('number'), forksOpen: nullable('number'),
          hasIssues: nullable('boolean'), createdAt: nullable('string'),
          license: nullable('string'), rate: rateSchema,
        },
      },
      render(args, value) {
        return [{
          type: 'text',
          text: [
            `${value?.fullName ?? args?.repo}  ★${value?.stars ?? 0}  fork ${value?.forks ?? 0}  开放 issue ${value?.openIssues ?? 0}`,
            `默认分支 ${value?.defaultBranch ?? '?'}｜${value?.visibility ?? '?'}${value?.archived ? '｜已归档' : ''}｜${value?.language ?? '无主语言'}`,
            `最近 push ${value?.pushedAt ?? '?'}｜许可 ${value?.license ?? '无'}｜${rateLine(value?.rate)}`,
            value?.description ? `描述：${value.description}` : '（没有描述）',
          ].join('\n'),
        }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { readiness, api } = await deps.runtime(args)
        requireReady(readiness, '再读仓库')
        const ref = parseRepoRef(args?.repo)
        return await api.repo({ ...ref, timeoutMs: args?.timeoutMs })
      } catch (error) {
        throw fail(error, '读仓库')
      }
    },
  })
}

/** `GET /repos/{owner}/{repo}/issues` - PRs filtered out by the api layer. */
function registerIssues(ctx, deps) {
  return ctx.tools.register({
    name: 'github_issues',
    description: '列 issue（**不含 PR**：GitHub 的 issues 接口会混进带 pull_request 的条目，这里已经滤掉并报出滤了几条）。'
      + 'state=open/closed/all（默认 open），labels 交给服务端过滤，q 在本地按标题/正文过滤。'
      + '什么时候用：看这个仓库有哪些待处理 issue、按标签找一批。只读。',
    parameters: {
      type: 'object',
      properties: {
        account: ACCOUNT_PARAM,
        repo: { type: 'string', description: 'owner/name，例如 octocat/Hello-World' },
        state: { type: 'string', description: 'open / closed / all，默认 open' },
        labels: { type: 'array', items: { type: 'string' }, description: '标签名数组（服务端过滤，多个是与关系）' },
        limit: { type: 'number', description: '最多返回几条，默认 20，上限 100' },
        q: { type: 'string', description: '本地过滤关键字（匹配标题或正文）' },
        timeoutMs: TIMEOUT_PARAM,
      },
      required: ['repo'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          fetched: { type: 'number' }, filteredPullRequests: { type: 'number' },
          returned: { type: 'number' }, truncated: { type: 'boolean' }, rate: rateSchema,
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                number: nullable('number'), title: nullable('string'),
                state: nullable('string'), isPullRequest: { type: 'boolean' },
                author: nullable('string'), labels: { type: 'array', items: { type: 'string' } },
                comments: nullable('number'), createdAt: nullable('string'),
                updatedAt: nullable('string'), htmlUrl: nullable('string'),
                body: nullable('string'),
              },
            },
          },
        },
      },
      render(args, value) {
        const rows = (value?.items ?? []).map((item) => `#${item.number}  [${item.state}]  ${item.title}`
          + `  — ${item.author ?? '?'} / ${item.labels.join(',') || '无标签'} / 评论 ${item.comments ?? 0}`)
        const head = `${args?.repo}：issue ${value?.returned ?? 0}/${value?.fetched ?? 0}`
          + `${value?.filteredPullRequests ? `（另有 ${value.filteredPullRequests} 条 PR 已滤掉）` : ''}`
          + `${value?.truncated ? '（已截断）' : ''}`
        return [{ type: 'text', text: [head, ...(rows.length ? rows : ['（没有匹配的 issue）'])].join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { readiness, api } = await deps.runtime(args)
        requireReady(readiness, '再列 issue')
        const ref = parseRepoRef(args?.repo)
        const limit = clampLimit(args?.limit)
        const listed = await api.issues({
          ...ref,
          state: text(args?.state).trim() || 'open',
          limit,
          labels: labelsOf(args?.labels),
          timeoutMs: args?.timeoutMs,
        })
        const needle = text(args?.q).trim().toLowerCase()
        const matched = needle
          ? listed.items.filter((item) => [item.title, item.body]
            .some((field) => typeof field === 'string' && field.toLowerCase().includes(needle)))
          : listed.items
        const items = matched.slice(0, limit)
        return {
          fetched: listed.fetched,
          filteredPullRequests: listed.filteredPullRequests,
          returned: items.length,
          truncated: matched.length > items.length,
          rate: listed.rate,
          items,
        }
      } catch (error) {
        throw fail(error, '列 issue')
      }
    },
  })
}

/** `GET /repos/{owner}/{repo}/pulls` */
function registerPulls(ctx, deps) {
  return ctx.tools.register({
    name: 'github_prs',
    description: '列 pull request：state=open/closed/all（默认 open），含 draft、head/base 分支、合并时间。'
      + '什么时候用：看这个仓库有哪些待合并/已合并的 PR。只读。',
    parameters: {
      type: 'object',
      properties: {
        account: ACCOUNT_PARAM,
        repo: { type: 'string', description: 'owner/name，例如 octocat/Hello-World' },
        state: { type: 'string', description: 'open / closed / all，默认 open' },
        limit: { type: 'number', description: '最多返回几条，默认 20，上限 100' },
        timeoutMs: TIMEOUT_PARAM,
      },
      required: ['repo'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          returned: { type: 'number' }, truncated: { type: 'boolean' }, rate: rateSchema,
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                number: nullable('number'), title: nullable('string'),
                state: nullable('string'), draft: { type: 'boolean' },
                author: nullable('string'), head: nullable('string'),
                base: nullable('string'), mergedAt: nullable('string'),
                createdAt: nullable('string'), updatedAt: nullable('string'),
                htmlUrl: nullable('string'),
              },
            },
          },
        },
      },
      render(args, value) {
        const rows = (value?.items ?? []).map((item) => `#${item.number}  [${item.state}${item.draft ? '/draft' : ''}]  ${item.title}`
          + `  ${item.head ?? '?'}→${item.base ?? '?'}  — ${item.author ?? '?'}${item.mergedAt ? ` 已合并 ${item.mergedAt}` : ''}`)
        const head = `${args?.repo}：PR ${value?.returned ?? 0} 条${value?.truncated ? '（已截断）' : ''}`
        return [{ type: 'text', text: [head, ...(rows.length ? rows : ['（没有匹配的 PR）'])].join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { readiness, api } = await deps.runtime(args)
        requireReady(readiness, '再列 PR')
        const ref = parseRepoRef(args?.repo)
        const limit = clampLimit(args?.limit)
        const listed = await api.pulls({ ...ref, state: text(args?.state).trim() || 'open', limit, timeoutMs: args?.timeoutMs })
        return {
          returned: listed.items.length,
          truncated: listed.items.length === limit && limit < 100,
          rate: listed.rate,
          items: listed.items,
        }
      } catch (error) {
        throw fail(error, '列 PR')
      }
    },
  })
}

/** `GET /repos/{owner}/{repo}/actions/runs` */
function registerActions(ctx, deps) {
  return ctx.tools.register({
    name: 'github_actions',
    description: '看 Actions 运行状态：最近 N 次 workflow run 的分支、事件、状态、结论、时间（默认 10 条）。'
      + '可按 branch 过滤。什么时候用：确认某个分支最近一次 CI 是成功还是失败、某个 workflow 还卡在排队吗。只读。',
    parameters: {
      type: 'object',
      properties: {
        account: ACCOUNT_PARAM,
        repo: { type: 'string', description: 'owner/name，例如 octocat/Hello-World' },
        branch: { type: 'string', description: '只看这个分支的运行（可选）' },
        limit: { type: 'number', description: `最多返回几条，默认 ${DEFAULT_RUNS_LIMIT}，上限 ${MAX_RUNS_LIMIT}` },
        timeoutMs: TIMEOUT_PARAM,
      },
      required: ['repo'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          total: nullable('number'), returned: { type: 'number' }, rate: rateSchema,
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: nullable('number'), name: nullable('string'),
                title: nullable('string'), branch: nullable('string'),
                event: nullable('string'), status: nullable('string'),
                conclusion: nullable('string'), attempt: nullable('number'),
                createdAt: nullable('string'), updatedAt: nullable('string'),
                htmlUrl: nullable('string'),
              },
            },
          },
        },
      },
      render(args, value) {
        const rows = (value?.items ?? []).map((item) => `#${item.id}  ${item.name ?? '?'}  [${item.status ?? '?'}`
          + `${item.conclusion ? `/${item.conclusion}` : ''}]  ${item.branch ?? '?'}  ${item.event ?? '?'}  ${item.createdAt ?? '?'}`)
        const head = `Actions 运行 ${value?.returned ?? 0} 条（总计 ${value?.total ?? '?'}）`
        return [{ type: 'text', text: [head, ...(rows.length ? rows : ['（没有运行记录）'])].join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const { readiness, api } = await deps.runtime(args)
        requireReady(readiness, '再看 Actions')
        const ref = parseRepoRef(args?.repo)
        const limit = clampLimit(args?.limit, DEFAULT_RUNS_LIMIT, MAX_RUNS_LIMIT)
        const listed = await api.runs({
          ...ref, branch: text(args?.branch).trim() || null, limit, timeoutMs: args?.timeoutMs,
        })
        return { total: listed.total, returned: listed.items.length, rate: listed.rate, items: listed.items }
      } catch (error) {
        throw fail(error, '读 Actions')
      }
    },
  })
}

/** Register the six read tools; returns their disposers. */
export function registerQueryTools(ctx, deps) {
  const disposers = []
  for (const register of [registerWhoami, registerRepos, registerRepo, registerIssues, registerPulls, registerActions]) {
    const dispose = register(ctx, deps)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return disposers
}
