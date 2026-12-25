/**
 * The four account / settings tools.
 *
 * Kept apart from `tools.js` so neither file approaches the 600-line ceiling,
 * and because these two groups answer different questions: "with which
 * identity?" versus "what does GitHub say?".
 *
 * Gate discipline for this half: storing or deleting a credential is a **write
 * to the host**, so it needs `confirm: true`. It deliberately does **not** obey
 * `readOnly`: that flag protects GitHub's data, and refusing to save a PAT while
 * read-only would make the plugin impossible to configure. Changing `readOnly`
 * itself does need `confirm: true` - otherwise the gate could be opened by the
 * model in the same breath as the write it is supposed to block.
 */
import { GitHubError } from './http.js'
import { assertConfirmed, fail, nullable, text } from './tooling.js'
import {
  MAX_ACCOUNTS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, normalizeAlias, normalizeApiBase,
  readSettingsFile, redactedView, resolveDshHome, writeSecret, clearSecret, writeSettingsFile,
  DEFAULT_TIMEOUT_MS,
} from './settings.js'

/**
 * Alias charset is narrow because it becomes part of a credentials record key
 * (`github/<alias>`); a stray space would create a record nobody can find.
 */
function requireAlias(value) {
  const alias = normalizeAlias(value)
  if (!alias) {
    throw new GitHubError(
      'invalid-argument',
      'github: alias 不合法：1-32 位小写字母/数字/_/-，且以字母或数字开头（例如 work、personal、acme-corp）',
    )
  }
  return alias
}

function accountView(account, saved) {
  return {
    alias: account.alias,
    login: account.login || null,
    apiBase: account.apiBase,
    isDefault: saved.defaultAccount === account.alias,
    tokenConfigured: true,
  }
}

/** Store one PAT under one alias. Credential first, settings second. */
function registerAccountAdd(ctx) {
  return ctx.tools.register({
    name: 'github_account_add',
    description: '存一个 GitHub 账户：alias（如 work / personal）+ token（PAT）。'
      + '第一次存会自动成为默认账户；default: true 可显式设默认；同步改 PAT 就用同一个 alias 再调一次。'
      + '**写操作（改宿主凭据）**：必须带 confirm: true。token 只进宿主凭据服务，任何返回值都不会回显它。'
      + '什么时候用：第一次接 GitHub、PAT 换了/过期了、企业号和个人号分开存。',
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: '账户别名（1-32 位小写字母/数字/_/-），例如 work、personal' },
        token: { type: 'string', description: 'GitHub PAT（classic 的 ghp_... 或 fine-grained 的 github_pat_...）；只写不读回' },
        apiBase: { type: 'string', description: 'API 根，默认 https://api.github.com；GitHub Enterprise 写 https://主机/api/v3' },
        login: { type: 'string', description: '账户名（非秘密，可选），例如 octocat；不知道就先不填，用 github_whoami 查' },
        default: { type: 'boolean', description: '设为默认账户（true）' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不会写入任何东西）' },
      },
      required: ['alias', 'token', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' }, alias: { type: 'string' }, login: nullable('string'),
          apiBase: { type: 'string' }, isDefault: { type: 'boolean' }, tokenConfigured: { type: 'boolean' },
          accountCount: { type: 'number' }, defaultAccount: nullable('string'), readOnly: { type: 'boolean' },
        },
      },
      render(args, value) {
        return [{
          type: 'text',
          text: `已存账户 ${value?.alias}（${value?.apiBase}）${value?.isDefault ? '，当前默认' : ''}。`
            + `共 ${value?.accountCount} 个账户，默认：${value?.defaultAccount ?? '（无）'}；只读模式：${value?.readOnly === false ? '关（可写）' : '开'}。`
            + 'PAT 只在凭据服务里，不会回显。',
        }]
      },
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        assertConfirmed(args, '存 GitHub 账户是写操作')
        const alias = requireAlias(args?.alias)
        const token = text(args?.token).trim()
        if (!token) {
          throw new GitHubError('invalid-argument', 'github: token 不能为空（GitHub PAT，形如 ghp_... 或 github_pat_...）')
        }
        const dshHome = resolveDshHome()
        const current = await readSettingsFile(dshHome)
        const existing = current.accounts.find((account) => account.alias === alias)
        // "Same alias again" means **rotate the token**: keep what was already
        // known about the account instead of blanking it out.
        const providedBase = text(args?.apiBase).trim()
        const apiBase = providedBase ? normalizeApiBase(providedBase) : (existing?.apiBase || normalizeApiBase(''))
        if (!apiBase) {
          throw new GitHubError(
            'invalid-argument',
            'github: apiBase 必须是 http(s) 地址，例如 https://api.github.com 或 https://ghe.example.com/api/v3',
          )
        }
        const login = text(args?.login).trim() || existing?.login || ''
        const kept = current.accounts.filter((account) => account.alias !== alias)
        if (kept.length >= MAX_ACCOUNTS) {
          throw new GitHubError(
            'invalid-argument',
            `github: 最多存 ${MAX_ACCOUNTS} 个账户；先用 github_account_remove 删一个（confirm: true）`,
          )
        }
        const accounts = [...kept, { alias, login, apiBase }]
        // Credential first: a settings entry without a token is loud and
        // recoverable, a stored token with no entry is invisible.
        await writeSecret(ctx, alias, token)
        const saved = await writeSettingsFile(dshHome, {
          accounts,
          defaultAccount: args?.default === true ? alias : current.defaultAccount,
        })
        const stored = saved.accounts.find((account) => account.alias === alias)
        return {
          ok: true,
          ...accountView(stored, saved),
          accountCount: saved.accounts.length,
          defaultAccount: saved.defaultAccount || null,
          readOnly: saved.readOnly !== false,
        }
      } catch (error) {
        throw fail(error, '保存账户')
      }
    },
  })
}

/** List accounts. Read-only, offline, and never returns a token. */
function registerAccounts(ctx) {
  return ctx.tools.register({
    name: 'github_accounts',
    description: '列出已存的 GitHub 账户：alias / login / apiBase / 是否默认 / token 是否已配置。'
      + '**绝不返回 token**（只报 configured 真假）。只读、不发任何请求；'
      + '什么时候用：不确定该传哪个 account、或想确认 token 到底存没存上。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          accounts: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                alias: { type: 'string' }, login: nullable('string'), apiBase: { type: 'string' },
                isDefault: { type: 'boolean' }, tokenConfigured: { type: 'boolean' }, unavailable: { type: 'boolean' },
              },
            },
          },
          accountCount: { type: 'number' }, defaultAccount: nullable('string'),
          readOnly: { type: 'boolean' }, timeoutMs: { type: 'number' }, maxAccounts: { type: 'number' },
        },
      },
      render(args, value) {
        const accounts = value?.accounts ?? []
        const rows = accounts.map((account) => {
          const marks = [account.isDefault ? '默认' : null, account.tokenConfigured ? 'PAT 已存' : '缺 PAT'].filter(Boolean)
          return `- ${account.alias}  ${account.login ?? '（未填 login）'}  ${account.apiBase}  [${marks.join(' / ')}]`
        })
        return [{
          type: 'text',
          text: [
            `已存账户 ${value?.accountCount ?? 0}/${value?.maxAccounts ?? MAX_ACCOUNTS} 个（默认：${value?.defaultAccount ?? '（无）'}）：`,
            ...(rows.length ? rows : ['（还没有账户：用 github_account_add 存一个 alias + PAT）']),
            '',
            `只读模式：${value?.readOnly === false ? '关（可写）' : '开（写工具会被拒绝）'}｜超时：${value?.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`,
          ].join('\n'),
        }]
      },
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    async execute() {
      try {
        const settings = await readSettingsFile(resolveDshHome())
        return await redactedView(ctx, settings)
      } catch (error) {
        throw fail(error, '读取账户')
      }
    },
  })
}

/** Delete one account: the stored token first, then the settings entry. */
function registerAccountRemove(ctx) {
  return ctx.tools.register({
    name: 'github_account_remove',
    description: '删掉一个已存的 GitHub 账户（连同它的 PAT）。**写操作**：必须带 confirm: true。'
      + '删掉默认账户后默认落在剩下的第一个；什么时候用：PAT 作废/换号/不再需要这个身份。',
    parameters: {
      type: 'object',
      properties: {
        alias: { type: 'string', description: '要删的账户别名，例如 work' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不会删任何东西）' },
      },
      required: ['alias', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' }, removed: { type: 'string' }, accountCount: { type: 'number' },
          defaultAccount: nullable('string'), readOnly: { type: 'boolean' },
        },
      },
      render(args, value) {
        return [{
          type: 'text',
          text: `已删账户 ${value?.removed}（参数与凭据一起清了）。剩余 ${value?.accountCount} 个，默认：${value?.defaultAccount ?? '（无）'}。`,
        }]
      },
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        assertConfirmed(args, '删账户会清掉它的 PAT')
        const alias = requireAlias(args?.alias)
        const dshHome = resolveDshHome()
        const current = await readSettingsFile(dshHome)
        if (!current.accounts.some((account) => account.alias === alias)) {
          const known = current.accounts.map((account) => account.alias).join('、') || '（空）'
          throw new GitHubError('invalid-argument', `github: 没有别名为 ${alias} 的账户（已存：${known}）`)
        }
        // Credential first (see registerAccountAdd): a leftover token must not
        // outlive the entry that documents it.
        await clearSecret(ctx, alias)
        const accounts = current.accounts.filter((account) => account.alias !== alias)
        const saved = await writeSettingsFile(dshHome, {
          accounts,
          defaultAccount: current.defaultAccount === alias ? '' : current.defaultAccount,
        })
        return {
          ok: true,
          removed: alias,
          accountCount: saved.accounts.length,
          defaultAccount: saved.defaultAccount || null,
          readOnly: saved.readOnly !== false,
        }
      } catch (error) {
        throw fail(error, '删除账户')
      }
    },
  })
}

/**
 * Change the non-secret settings by hand (there is no settings page in this
 * release). Reading them needs no confirmation; changing anything does.
 */
function registerConfigure(ctx) {
  return ctx.tools.register({
    name: 'github_configure',
    description: '改本插件的非秘密设置（readOnly / defaultAccount / timeoutMs），并返回当前设置'
      + '（秘密只报 configured 真假）。不传任何字段就是**纯读**，不需要 confirm；'
      + '传了就**必须**带 confirm: true —— 关掉 readOnly 等于打开写权限，不能顺手做。'
      + '什么时候用：想放开写操作、想换默认账户、想调大超时。',
    parameters: {
      type: 'object',
      properties: {
        readOnly: { type: 'boolean', description: '只读开关：true=写工具一律拒绝（默认）；false=允许写（写调用仍要各自的 confirm:true）' },
        defaultAccount: { type: 'string', description: '默认账户别名；传空字符串表示不指定（回到第一个账户）' },
        timeoutMs: { type: 'number', description: `请求超时（毫秒），范围 ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}，默认 ${DEFAULT_TIMEOUT_MS}` },
        confirm: { type: 'boolean', description: '改设置时必须为 true（纯读时不需要）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' }, changed: { type: 'array', items: { type: 'string' } },
          accounts: { type: 'array', items: { type: 'object' } }, accountCount: { type: 'number' },
          defaultAccount: nullable('string'), readOnly: { type: 'boolean' },
          timeoutMs: { type: 'number' }, maxAccounts: { type: 'number' },
        },
      },
      render(args, value) {
        const changed = value?.changed ?? []
        const head = changed.length ? `已改：${changed.join('、')}` : '未改动（只读查询）'
        return [{
          type: 'text',
          text: `${head}。只读模式：${value?.readOnly === false ? '关（可写）' : '开'}｜`
            + `默认账户：${value?.defaultAccount ?? '（无）'}｜超时：${value?.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`,
        }]
      },
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const patch = {}
        if (typeof args?.readOnly === 'boolean') patch.readOnly = args.readOnly
        if (args?.timeoutMs !== undefined && args?.timeoutMs !== null) {
          const timeoutMs = Number(args.timeoutMs)
          if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
            throw new GitHubError(
              'invalid-argument',
              `github: timeoutMs 要在 ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS} 之间（当前 ${text(args?.timeoutMs)}）`,
            )
          }
          patch.timeoutMs = Math.round(timeoutMs)
        }
        if (args?.defaultAccount !== undefined && args?.defaultAccount !== null) {
          const wanted = text(args.defaultAccount).trim()
          patch.defaultAccount = wanted ? requireAlias(wanted) : ''
        }

        const dshHome = resolveDshHome()
        const current = await readSettingsFile(dshHome)
        const changed = Object.keys(patch)
        if (!changed.length) {
          return { ok: true, changed, ...(await redactedView(ctx, current)) }
        }
        assertConfirmed(args, '改插件设置')
        if (patch.defaultAccount && !current.accounts.some((account) => account.alias === patch.defaultAccount)) {
          const known = current.accounts.map((account) => account.alias).join('、') || '（空）'
          throw new GitHubError(
            'invalid-argument',
            `github: 没有别名为 ${patch.defaultAccount} 的账户（已存：${known}）；先用 github_account_add 存`,
          )
        }
        const saved = await writeSettingsFile(dshHome, patch)
        return { ok: true, changed, ...(await redactedView(ctx, saved)) }
      } catch (error) {
        throw fail(error, '改设置')
      }
    },
  })
}

/** Register the four account/settings tools; returns their disposers. */
export function registerAccountTools(ctx) {
  const disposers = []
  for (const register of [registerAccountAdd, registerAccounts, registerAccountRemove, registerConfigure]) {
    const dispose = register(ctx)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return disposers
}
