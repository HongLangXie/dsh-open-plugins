/**
 * The eight query/write tools.
 *
 * What is pinned here, beyond "the call works":
 *   - both gates stop a write **before any request exists** (`count() === 0`);
 *   - the issues tool does not hand back pull requests;
 *   - missing values are `null`, not `undefined` (the host's lossless-JSON
 *     check fails on `undefined`);
 *   - a token never appears in any return value.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  TOKEN, assertLossless, defaultRoutes, jsonResponse, queryOf, settingsFixture, withGithub,
} from './helpers.mjs'
import { TOOL_NAMES } from '../src/tools.js'

test('注册的工具名就是文档里那 12 个：多一个少一个都算漂移', async () => {
  const gh = await withGithub({ handler: defaultRoutes() })
  try {
    assert.equal(TOOL_NAMES.length, 12)
    assert.deepEqual(gh.names().sort(), [...TOOL_NAMES].sort())
  } finally {
    await gh.cleanup()
  }
})

// -------------------------------------------------------------- the two gates

test('只读模式（默认）：写工具在发请求之前就拒绝，并告诉他怎么打开', async () => {
  const gh = await withGithub({ handler: () => jsonResponse(201, {}) })
  try {
    for (const [name, args] of [
      ['github_create_issue', { repo: 'acme/widgets', title: 'x', confirm: true }],
      ['github_comment', { repo: 'acme/widgets', number: 1, body: 'y', confirm: true }],
    ]) {
      await assert.rejects(() => gh.tool(name).execute(args), (error) => {
        assert.match(error.message, /只读模式/)
        assert.match(error.message, /github_configure/, '错误文案必须告诉人怎么关掉只读')
        return true
      })
    }
    assert.equal(gh.fetchImpl.count(), 0, '被拒绝的写操作不许碰网络')
  } finally {
    await gh.cleanup()
  }
})

test('缺 confirm：即使 readOnly=false 也拒绝，且不发请求', async () => {
  const gh = await withGithub({ settings: settingsFixture({ readOnly: false }), handler: () => jsonResponse(201, {}) })
  try {
    await assert.rejects(
      () => gh.tool('github_create_issue').execute({ repo: 'acme/widgets', title: 'x' }),
      /confirm: true/,
    )
    await assert.rejects(
      () => gh.tool('github_comment').execute({ repo: 'acme/widgets', number: 1, body: 'y' }),
      /confirm: true/,
    )
    assert.equal(gh.fetchImpl.count(), 0)
  } finally {
    await gh.cleanup()
  }
})

test('github_create_issue：两门都过之后才 POST，body 与头都对', async () => {
  const gh = await withGithub({ settings: settingsFixture({ readOnly: false }), handler: defaultRoutes() })
  try {
    const value = await gh.tool('github_create_issue').execute({
      repo: 'acme/widgets', title: '开个 issue', body: '正文', labels: ['bug', 'bug', 'p1'], confirm: true,
    })
    assert.equal(value.ok, true)
    assert.equal(value.number, 42)
    assert.equal(value.state, 'open')
    assert.equal(value.readOnly, false)
    const call = gh.fetchImpl.calls[0]
    assert.equal(call.init.method, 'POST')
    assert.equal(new URL(call.url).pathname, '/repos/acme/widgets/issues')
    assert.equal(call.init.headers.Authorization, `Bearer ${TOKEN}`)
    assert.equal(call.init.headers['Content-Type'], 'application/json')
    assert.deepEqual(JSON.parse(call.init.body), { title: '开个 issue', body: '正文', labels: ['bug', 'p1'] })
    assertLossless(value, 'github_create_issue')
  } finally {
    await gh.cleanup()
  }
})

test('github_comment：POST 到 /issues/{number}/comments，number 必须是正整数', async () => {
  const gh = await withGithub({ settings: settingsFixture({ readOnly: false }), handler: defaultRoutes() })
  try {
    const value = await gh.tool('github_comment').execute({
      repo: 'acme/widgets', number: 7, body: '收到，我看看', confirm: true,
    })
    assert.equal(value.ok, true)
    assert.equal(value.number, 7)
    assert.equal(value.commentId, 9001)
    const call = gh.fetchImpl.calls[0]
    assert.equal(new URL(call.url).pathname, '/repos/acme/widgets/issues/7/comments')
    assert.deepEqual(JSON.parse(call.init.body), { body: '收到，我看看' })

    await assert.rejects(
      () => gh.tool('github_comment').execute({ repo: 'acme/widgets', number: 0, body: 'x', confirm: true }),
      /number 必须是正整数/,
    )
    assert.equal(gh.fetchImpl.count(), 1, '参数错的调用不许再发一次请求')
  } finally {
    await gh.cleanup()
  }
})

// ------------------------------------------------------------------ github_issues

const RAW_ISSUES = [
  {
    number: 1, title: '登录页白屏', state: 'open', user: { login: 'alice' },
    labels: [{ name: 'bug' }, { name: 'p1' }], comments: 2,
    body: '复现步骤：点登录就白屏', html_url: 'https://github.com/acme/widgets/issues/1',
    created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-02T00:00:00Z',
  },
  {
    number: 2, title: '顺手修一下 CI', state: 'open', user: { login: 'bob' },
    pull_request: { url: 'https://api.github.com/repos/acme/widgets/pulls/2' },
    body: '这是个 PR，被塞进了 issues 接口',
  },
  {
    number: 3, title: '文档缺一段', state: 'open', user: { login: 'carol' },
    labels: [], comments: 0, body: 'README 里缺少安装步骤', html_url: 'https://github.com/acme/widgets/issues/3',
  },
]

test('github_issues：带 pull_request 的条目被滤掉，并如实报出滤了几条', async () => {
  const gh = await withGithub({ handler: () => jsonResponse(200, RAW_ISSUES) })
  try {
    const value = await gh.tool('github_issues').execute({ repo: 'acme/widgets' })
    assert.equal(value.fetched, 3)
    assert.equal(value.filteredPullRequests, 1, 'GitHub 的 issues 接口会混进 PR')
    assert.equal(value.returned, 2)
    assert.deepEqual(value.items.map((item) => item.number), [1, 3])
    assert.ok(!JSON.stringify(value).includes('顺手修一下 CI'), 'PR 不许留在结果里')
    assert.deepEqual(value.items[0].labels, ['bug', 'p1'])
    assert.equal(value.items[0].isPullRequest, false)
    const rendered = gh.tool('github_issues').output.render({ repo: 'acme/widgets' }, value)
    assert.match(rendered[0].text, /另有 1 条 PR 已滤掉/)
  } finally {
    await gh.cleanup()
  }
})

test('github_issues：state / labels / limit 进 query，q 在本地按标题或正文过滤', async () => {
  const gh = await withGithub({ handler: () => jsonResponse(200, RAW_ISSUES) })
  try {
    const value = await gh.tool('github_issues').execute({
      repo: 'acme/widgets', state: 'closed', labels: ['bug'], limit: 5, q: '复现',
    })
    const query = queryOf(gh.fetchImpl.calls[0])
    assert.equal(query.get('state'), 'closed')
    assert.equal(query.get('labels'), 'bug')
    assert.equal(query.get('per_page'), '5')
    assert.equal(query.get('sort'), 'updated')
    assert.equal(value.returned, 1, 'q 只命中标题/正文里含"复现"的那条')
    assert.equal(value.items[0].number, 1)
    assert.match(value.items[0].body, /复现步骤/)
  } finally {
    await gh.cleanup()
  }
})

// -------------------------------------------------------------------- github_repos

const RAW_REPOS = [
  {
    full_name: 'acme/widgets', name: 'widgets', owner: { login: 'acme' }, private: false,
    description: '小部件', language: 'JavaScript', default_branch: 'main', stargazers_count: 9,
    forks_count: 2, open_issues_count: 5, pushed_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-02T00:00:00Z', html_url: 'https://github.com/acme/widgets',
  },
  {
    full_name: 'acme/secret-notes', name: 'secret-notes', owner: { login: 'acme' }, private: true,
    description: '内部笔记', language: 'Markdown', stargazers_count: 0,
  },
  {
    full_name: 'acme/widgets-docs', name: 'widgets-docs', owner: { login: 'acme' }, private: false,
    description: '文档', language: 'HTML', stargazers_count: 1,
  },
]

test('github_repos：sort=updated/per_page/visibility 走服务端，q 在本地过滤', async () => {
  const gh = await withGithub({ handler: () => jsonResponse(200, RAW_REPOS) })
  try {
    const value = await gh.tool('github_repos').execute({ limit: 2, q: 'widget', visibility: 'public' })
    const call = gh.fetchImpl.calls[0]
    assert.equal(new URL(call.url).pathname, '/user/repos')
    const query = queryOf(call)
    assert.equal(query.get('sort'), 'updated', '默认按最近更新排序')
    assert.equal(query.get('per_page'), '2')
    assert.equal(query.get('visibility'), 'public')
    assert.equal(value.fetched, 3)
    assert.equal(value.returned, 2)
    assert.equal(value.truncated, false)
    assert.deepEqual(value.items.map((item) => item.fullName), ['acme/widgets', 'acme/widgets-docs'])
    assert.equal(value.org, null)

    const narrowed = await gh.tool('github_repos').execute({ q: 'notes' })
    assert.equal(narrowed.returned, 1)
    assert.equal(narrowed.items[0].private, true)
    const rendered = gh.tool('github_repos').output.render({}, narrowed)
    assert.match(rendered[0].text, /私有/)
  } finally {
    await gh.cleanup()
  }
})

test('github_repos：给 org 就走 /orgs/{org}/repos，visibility 在本地过滤', async () => {
  const gh = await withGithub({ handler: () => jsonResponse(200, RAW_REPOS) })
  try {
    const value = await gh.tool('github_repos').execute({ org: 'acme', visibility: 'private' })
    const call = gh.fetchImpl.calls[0]
    assert.equal(new URL(call.url).pathname, '/orgs/acme/repos')
    assert.equal(queryOf(call).get('visibility'), null, '组织接口没有 visibility 参数，不能假装有')
    assert.equal(value.org, 'acme')
    assert.equal(value.returned, 1)
    assert.equal(value.items[0].fullName, 'acme/secret-notes')
  } finally {
    await gh.cleanup()
  }
})

// ---------------------------------------------------------------- github_repo / prs / actions

test('github_repo：GitHub 没给的字段是 null（不是 undefined、也不是空字符串）', async () => {
  const gh = await withGithub({ handler: () => jsonResponse(200, { full_name: 'acme/widgets', name: 'widgets' }) })
  try {
    const value = await gh.tool('github_repo').execute({ repo: 'acme/widgets' })
    for (const key of ['description', 'language', 'stars', 'defaultBranch', 'pushedAt', 'htmlUrl', 'license', 'visibility']) {
      assert.ok(key in value, `${key} 必须出现在返回值里`)
      assert.equal(value[key], null, `${key} 缺失时必须是 null`)
    }
    assert.deepEqual(value.topics, [])
    assert.equal(value.hasIssues, null)
    assertLossless(value, 'github_repo')
  } finally {
    await gh.cleanup()
  }
})

test('github_repo：接受粘贴进来的完整仓库地址', async () => {
  const gh = await withGithub({ handler: defaultRoutes() })
  try {
    await gh.tool('github_repo').execute({ repo: 'https://github.com/acme/widgets.git' })
    assert.equal(new URL(gh.fetchImpl.calls[0].url).pathname, '/repos/acme/widgets')
  } finally {
    await gh.cleanup()
  }
})

test('github_prs：draft / head→base / 合并时间都在', async () => {
  const gh = await withGithub({
    handler: () => jsonResponse(200, [{
      number: 7, title: '加个特性', state: 'open', draft: true, user: { login: 'bob' },
      head: { ref: 'feature/x' }, base: { ref: 'main' }, merged_at: null,
      html_url: 'https://github.com/acme/widgets/pull/7',
      created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-03T00:00:00Z',
    }]),
  })
  try {
    const value = await gh.tool('github_prs').execute({ repo: 'acme/widgets', state: 'all' })
    assert.equal(queryOf(gh.fetchImpl.calls[0]).get('state'), 'all')
    assert.equal(value.returned, 1)
    assert.equal(value.items[0].draft, true)
    assert.equal(value.items[0].head, 'feature/x')
    assert.equal(value.items[0].base, 'main')
    assert.equal(value.items[0].mergedAt, null)
    assertLossless(value, 'github_prs')
  } finally {
    await gh.cleanup()
  }
})

test('github_actions：分支、结论、时间；分支过滤进 query', async () => {
  const gh = await withGithub({
    handler: () => jsonResponse(200, {
      total_count: 2,
      workflow_runs: [{
        id: 12345, name: 'CI', display_title: 'ci: build', head_branch: 'main', event: 'push',
        status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: '2026-10-20T01:00:00Z', updated_at: '2026-10-20T01:05:00Z',
        html_url: 'https://github.com/acme/widgets/actions/runs/12345',
      }],
    }),
  })
  try {
    const value = await gh.tool('github_actions').execute({ repo: 'acme/widgets', branch: 'main' })
    const query = queryOf(gh.fetchImpl.calls[0])
    assert.equal(query.get('per_page'), '10', '默认 10 条')
    assert.equal(query.get('branch'), 'main')
    assert.equal(value.total, 2)
    assert.equal(value.returned, 1)
    assert.equal(value.items[0].conclusion, 'success')
    assert.equal(value.items[0].branch, 'main')
    assertLossless(value, 'github_actions')
  } finally {
    await gh.cleanup()
  }
})

// -------------------------------------------------------------------- github_whoami

test('github_whoami：login / 名字 / 公开仓库数 / 剩余额度；返回值里没有 token', async () => {
  const gh = await withGithub({ handler: defaultRoutes() })
  try {
    const value = await gh.tool('github_whoami').execute({})
    assert.equal(value.login, 'alice')
    assert.equal(value.name, 'Alice Zhang')
    assert.equal(value.publicRepos, 12)
    assert.equal(value.rate.remaining, 4998)
    assert.equal(value.rate.limit, 5000)
    assert.match(value.rate.resetAt, /^\d{4}-\d\d-\d\dT/)
    assert.ok(!JSON.stringify(value).includes(TOKEN), 'token 不许出现在返回值里')
    assertLossless(value, 'github_whoami')
  } finally {
    await gh.cleanup()
  }
})

test('github_whoami：account 参数可以指定用哪个账户的 PAT', async () => {
  const gh = await withGithub({ handler: defaultRoutes() })
  try {
    await gh.tool('github_whoami').execute({ account: 'work' })
    assert.equal(gh.fetchImpl.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`)
  } finally {
    await gh.cleanup()
  }
})

// --------------------------------------------------------------- refusals before the wire

test('repo 参数不是 owner/name：直接拒绝，不发请求', async () => {
  const gh = await withGithub({ handler: defaultRoutes() })
  try {
    await assert.rejects(() => gh.tool('github_repo').execute({ repo: 'widgets' }), /owner\/name/)
    await assert.rejects(() => gh.tool('github_issues').execute({ repo: '' }), /owner\/name/)
    assert.equal(gh.fetchImpl.count(), 0)
  } finally {
    await gh.cleanup()
  }
})

test('未知账户名 / 没存 PAT：报错带下一步，且不发请求', async () => {
  const gh = await withGithub({ handler: defaultRoutes() })
  try {
    await assert.rejects(() => gh.tool('github_whoami').execute({ account: 'ghost' }), /没有别名为 "ghost" 的账户/)
    assert.equal(gh.fetchImpl.count(), 0)
  } finally {
    await gh.cleanup()
  }

  const bare = await withGithub({ handler: defaultRoutes(), token: null })
  try {
    await assert.rejects(() => bare.tool('github_whoami').execute({}), /还没存 PAT.*github_account_add/s)
    assert.equal(bare.fetchImpl.count(), 0, '没有凭据时连一次请求都不该发')
  } finally {
    await bare.cleanup()
  }
})

test('所有工具（含写工具）的返回值都是无损 JSON', async () => {
  const gh = await withGithub({ settings: settingsFixture({ readOnly: false }), handler: defaultRoutes() })
  try {
    const calls = [
      ['github_accounts', {}],
      ['github_configure', {}],
      ['github_account_add', { alias: 'work', token: TOKEN, confirm: true }],
      ['github_whoami', {}],
      ['github_repos', {}],
      ['github_repo', { repo: 'acme/widgets' }],
      ['github_issues', { repo: 'acme/widgets' }],
      ['github_prs', { repo: 'acme/widgets' }],
      ['github_actions', { repo: 'acme/widgets' }],
      ['github_create_issue', { repo: 'acme/widgets', title: '开个 issue', confirm: true }],
      ['github_comment', { repo: 'acme/widgets', number: 1, body: '收到', confirm: true }],
    ]
    for (const [name, args] of calls) {
      const value = await gh.tool(name).execute(args)
      assertLossless(value, name)
      assert.ok(!JSON.stringify(value).includes(TOKEN), `${name} 的返回值里不许出现 token`)
    }
    // 删除是最后一步：判掉了才没有账户可读
    const removed = await gh.tool('github_account_remove').execute({ alias: 'work', confirm: true })
    assertLossless(removed, 'github_account_remove')
  } finally {
    await gh.cleanup()
  }
})
