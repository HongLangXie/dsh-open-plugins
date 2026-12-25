/**
 * git-repos — host half.
 *
 * Answers one question the harness itself never answers: **"how many git
 * repositories live under this workspace, and what is each one doing?"**
 *
 * Two ways out:
 *   - a typert service (`gitRepos.*`) that the panel in `client.js` calls:
 *     `overview` / `refresh` are read-only, the rest are the actionable half
 *     (`status`, `diff`, `commitDiff`, `log`, `branches`, `stage`, `unstage`,
 *     `discard`, `commit`, `checkout`, `createBranch`, `push`, `pull`)
 *     implemented in `src/gitops.js`;
 *   - a `git_repos` tool so the agent can ask the scanning question directly.
 *
 * The tool stays read-only. The service can write, but only through
 * `src/gitops.js`, which refuses paths outside the repository, builds git
 * arguments as arrays (never a shell string), caps every output, and returns
 * failures as values instead of throwing. `discard` additionally needs
 * `confirm: true` from the caller — it is the one method that loses work.
 * Every registration is reversible.
 */
import { homedir } from 'node:os'
import { resolve } from 'node:path'

import {
  branchesOf,
  checkoutBranch,
  commitDiffOf,
  commitOf,
  createBranch,
  diffOf,
  discardPaths,
  logOf,
  pullUpstream,
  pushUpstream,
  stagePaths,
  statusOf,
  unstagePaths,
} from './src/gitops.js'
import { graphOf, layoutCommits } from './src/graph.js'
import { localToRemote, readRemoteMarker } from './src/remote.js'
import { scanRemoteWorkspace } from './src/remote-scan.js'
import { scanWorkspace } from './src/scan.js'
import { syncOf, upstreamDiffOf } from './src/sync.js'

export const name = 'git-repos'

/** typert namespace; `client.js` must use the same string. */
export const PANEL_NAMESPACE = 'gitRepos'

/** Package name; prefixes the invocation ids. Must equal `package.json.name`. */
export const PANEL_PACKAGE = 'dsh-plugin-git-repos'

const DEFAULTS = Object.freeze({
  refreshSeconds: 20,
  maxRepos: 30,
  maxDepth: 4,
  repoTimeoutMs: 4000,
  /** Remote scans cross ssh; 4 s would abort a healthy big repository. */
  remoteTimeoutMs: 30000,
  /** Compare with the upstream automatically (a fetch at most every N minutes). */
  autoFetch: true,
  fetchMinutes: 2,
})

/**
 * Clamp the row config into legal values.
 * @param {object} [config]
 * @returns {{ refreshSeconds:number, maxRepos:number, maxDepth:number, repoTimeoutMs:number, remoteTimeoutMs:number, autoFetch:boolean, fetchMinutes:number }}
 */
export function normalizeConfig(config = {}) {
  const seconds = Number(config?.refreshSeconds)
  const repos = Number(config?.maxRepos)
  const depth = Number(config?.maxDepth)
  const timeout = Number(config?.repoTimeoutMs)
  const remoteTimeout = Number(config?.remoteTimeoutMs)
  const fetchMinutes = Number(config?.fetchMinutes)
  return {
    refreshSeconds: Number.isFinite(seconds) ? Math.min(Math.max(Math.floor(seconds), 5), 3600) : DEFAULTS.refreshSeconds,
    maxRepos: Number.isFinite(repos) ? Math.min(Math.max(Math.floor(repos), 1), 200) : DEFAULTS.maxRepos,
    maxDepth: Number.isFinite(depth) ? Math.min(Math.max(Math.floor(depth), 1), 8) : DEFAULTS.maxDepth,
    repoTimeoutMs: Number.isFinite(timeout) ? Math.min(Math.max(Math.floor(timeout), 500), 30_000) : DEFAULTS.repoTimeoutMs,
    remoteTimeoutMs: Number.isFinite(remoteTimeout) ? Math.min(Math.max(Math.floor(remoteTimeout), 5_000), 120_000) : DEFAULTS.remoteTimeoutMs,
    // `false` must survive: `Number(false) === 0`, so only an explicit boolean counts.
    autoFetch: typeof config?.autoFetch === 'boolean' ? config.autoFetch : DEFAULTS.autoFetch,
    fetchMinutes: Number.isFinite(fetchMinutes) ? Math.min(Math.max(Math.floor(fetchMinutes), 1), 60) : DEFAULTS.fetchMinutes,
  }
}

/** `$DSH_HOME` is not needed here, but tests pin it; kept for symmetry with sibling plugins. */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME
  if (fromEnv && fromEnv.trim()) return fromEnv.trim()
  return homedir() + '/.dsh'
}

export function apply(ctx, config = {}) {
  const settings = normalizeConfig(config)
  /** cwd → { at, value } so a 20-second poll can be free. */
  const cache = new Map()
  /** cwd → in-flight scan, so concurrent callers share one walk. */
  const inflight = new Map()
  /** repoPath → last automatic `git fetch` attempt, so a poll cannot hammer a remote. */
  const fetchedAt = new Map()
  const warned = new Set()

  const warnOnce = (key, message) => {
    if (warned.has(key)) return
    warned.add(key)
    try {
      ctx.logger?.warn?.(`git-repos: ${message}`)
    } catch {
      // Logging must never break the feature.
    }
  }

  const scan = (cwd, force) => {
    const key = cwd
    const hit = cache.get(key)
    if (!force && hit && Date.now() - hit.at < settings.refreshSeconds * 1000) return Promise.resolve(hit.value)
    const running = inflight.get(key)
    if (running) return running
    // A remote workspace is a local mirror directory: the marker says its git
    // lives on another machine, so the scan has to run over SSH instead of
    // walking an empty tree here. A session may sit in a SUBDIRECTORY of the
    // mirror, so the remote root is mapped from the actual cwd, not from the
    // marker alone.
    const marker = readRemoteMarker(cwd)
    const mapped = marker ? localToRemote(marker, cwd) : null
    const remoteContext = marker
      ? { info: marker.info, mirrorRoot: marker.mirrorRoot, remotePath: mapped?.ok ? mapped.remoteDir : marker.remotePath }
      : null
    const work = remoteContext
      ? scanRemoteWorkspace(cwd, remoteContext, {
        maxRepos: settings.maxRepos,
        maxDepth: settings.maxDepth,
        repoTimeoutMs: settings.remoteTimeoutMs,
      })
      : scanWorkspace(cwd, {
        maxRepos: settings.maxRepos,
        maxDepth: settings.maxDepth,
        repoTimeoutMs: settings.repoTimeoutMs,
      })
    const started = work.catch((error) => ({
      ok: false,
      root: cwd,
      reason: 'scan-failed',
      detail: String(error?.message ?? error),
      repos: [],
      totals: { repos: 0, changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, ahead: 0, behind: 0, failing: 0 },
      truncated: false,
      scannedDirs: 0,
      elapsedMs: 0,
      at: new Date().toISOString(),
      remote: marker ? { host: marker.info?.host ?? '', user: marker.info?.user ?? '', remotePath: marker.remotePath } : null,
    })).then((value) => {
      // Every caller (panel + `git_repos` tool) reads the same shape; a local
      // scan says `remote: null` rather than leaving the key absent.
      if (value && typeof value === 'object' && !('remote' in value)) value.remote = null
      cache.set(key, { at: Date.now(), value })
      if (cache.size > 32) {
        const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (oldest) cache.delete(oldest[0])
      }
      return value
    }).finally(() => {
      inflight.delete(key)
    })
    inflight.set(key, started)
    return started
  }

  /** Wrap a value so it survives the gateway: no `undefined`, plain JSON only. */
  const jsonSafe = (value) => {
    if (value === undefined) return null
    try {
      return JSON.parse(JSON.stringify(value))
    } catch {
      return value
    }
  }

  const guard = (code, fn) => async (...args) => {
    try {
      return jsonSafe(await fn(...args))
    } catch (error) {
      if (typeof error?.code === 'string' && error.code) throw error
      const failure = new Error(String(error?.message ?? error))
      failure.code = code
      throw failure
    }
  }

  ctx.inject(['tools', 'sessions', 'agents'], (scope) => {
    /** Session → its effective working directory. */
    const cwdOfSession = (sessionId) => {
      if (typeof sessionId !== 'string' || sessionId === '') return null
      try {
        const session = scope.sessions?.get?.(sessionId)
        const cwd = session?.header?.cwd ?? session?.cwd
        return typeof cwd === 'string' && cwd.trim() ? cwd : null
      } catch {
        return null
      }
    }

    const overview = async (sessionId, force) => {
      const cwd = cwdOfSession(sessionId)
      if (!cwd) {
        return {
          ok: false,
          root: null,
          reason: 'no-cwd',
          detail: null,
          repos: [],
          totals: { repos: 0, changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0, ahead: 0, behind: 0, failing: 0 },
          truncated: false,
          scannedDirs: 0,
          elapsedMs: 0,
          at: new Date().toISOString(),
          remote: null,
        }
      }
      const value = await scan(cwd, force === true)
      return { remote: null, ...value, stale: false }
    }

    const service = {
      /** Two parameters, always both sent: the gateway validates the argument count. */
      overview: guard('overview-failed', (sessionId) => overview(sessionId, false)),
      refresh: guard('refresh-failed', (sessionId) => overview(sessionId, true)),

      // --- actionable half (src/gitops.js) -------------------------------
      // Every method spells out its parameters instead of forwarding `...args`:
      // the gateway checks the declared arity, and a typo here must be visible
      // in this file rather than lost in a spread. `sessionId` is not needed by
      // git; it is kept so the client can call by session (and so the wire
      // shape stays uniform with `overview`).
      status: guard('status-failed', (sessionId, repoPath) => statusOf(repoPath)),
      diff: guard('diff-failed', (sessionId, repoPath, path, staged) => diffOf(repoPath, path, staged)),
      commitDiff: guard('commit-diff-failed', (sessionId, repoPath, hash, path) => commitDiffOf(repoPath, hash, path ?? null)),
      log: guard('log-failed', (sessionId, repoPath, limit) => logOf(repoPath, limit)),
      branches: guard('branches-failed', (sessionId, repoPath) => branchesOf(repoPath)),
      stage: guard('stage-failed', (sessionId, repoPath, paths) => stagePaths(repoPath, paths)),
      unstage: guard('unstage-failed', (sessionId, repoPath, paths) => unstagePaths(repoPath, paths)),
      /** The one destructive method: without `confirm: true` it does nothing. */
      discard: guard('discard-failed', (sessionId, repoPath, paths, confirm) => (
        confirm === true
          ? discardPaths(repoPath, paths)
          : { ok: false, error: 'not-confirmed', detail: 'discard requires confirm:true' }
      )),
      commit: guard('commit-failed', (sessionId, repoPath, message, amend) => commitOf(repoPath, message, amend)),
      checkout: guard('checkout-failed', (sessionId, repoPath, branch) => checkoutBranch(repoPath, branch)),
      createBranch: guard('create-branch-failed', (sessionId, repoPath, name, checkout) => createBranch(repoPath, name, checkout)),
      push: guard('push-failed', (sessionId, repoPath) => pushUpstream(repoPath)),
      pull: guard('pull-failed', (sessionId, repoPath) => pullUpstream(repoPath)),

      // --- read-only views (0.4.0) ---------------------------------------
      // `graph` ships the lane layout with the commits: the client bundle is a
      // single file under a size limit, and layout is a pure function that is
      // tested here rather than re-implemented in the browser.
      graph: guard('graph-failed', async (sessionId, repoPath, limit) => {
        const value = await graphOf(repoPath, limit)
        if (value && value.ok === true) value.rows = layoutCommits(value.commits)
        return value
      }),
      /** Compare with the upstream; `force` refetches even inside the throttle. */
      sync: guard('sync-failed', (sessionId, repoPath, force) => {
        const key = String(repoPath ?? '')
        const last = fetchedAt.get(key) ?? 0
        const due = force === true || Date.now() - last >= settings.fetchMinutes * 60_000
        const doFetch = settings.autoFetch && due
        // Recorded before the attempt on purpose: an unreachable remote must not
        // be hammered once per panel poll. The result says whether it worked.
        if (doFetch) fetchedAt.set(key, Date.now())
        return syncOf(repoPath, { fetch: doFetch })
      }),
      upstreamDiff: guard('upstream-diff-failed', (sessionId, repoPath, path) => upstreamDiffOf(repoPath, path)),
    }

    scope.effect(() => scope.tools.register({
      name: 'git_repos',
      description:
        '列出当前工作区下的所有 git 仓库（不要求工作区本身就是仓库根）：每个仓库的分支、领先/落后上游的提交数、' +
        '已暂存/未暂存/未跟踪/冲突的文件数，以及前几个改动文件的路径。只读，不执行任何写操作。' +
        '远程工作区（本地镜像目录里有 .remote-ssh.json）会自动改由 SSH 在远端执行同样的扫描，返回里的 remote 字段标明主机与远端目录。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '要扫描的目录（绝对路径）。不填就用当前会话的工作目录。',
          },
          refresh: {
            type: 'boolean',
            description: 'true = 跳过缓存重新扫描（默认 false，缓存有效期见插件配置 refreshSeconds）。',
          },
        },
        required: [],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            root: { type: 'string' },
            reason: { type: 'string' },
            repos: { type: 'array', items: { type: 'object' } },
            totals: { type: 'object' },
            truncated: { type: 'boolean' },
            elapsedMs: { type: 'number' },
            at: { type: 'string' },
          },
          required: ['ok', 'root', 'repos', 'totals', 'truncated', 'elapsedMs', 'at'],
        },
        render(_args, value) {
          const totals = value?.totals ?? {}
          const where = value?.remote
            ? `（远程 ${value.remote.user ? `${value.remote.user}@` : ''}${value.remote.host}:${value.remote.remotePath}）`
            : ''
          if (value?.ok !== true) {
            return [{ type: 'text', text: `扫描失败：${value?.reason ?? 'unknown'}${value?.root ? `（${value.root}）` : ''}${where}${value?.detail ? ` — ${value.detail}` : ''}` }]
          }
          if (!Array.isArray(value.repos) || value.repos.length === 0) {
            return [{ type: 'text', text: `在 ${value.root} 下没有找到 git 仓库${where}。` }]
          }
          const lines = [`${value.root} 下有 ${value.repos.length} 个 git 仓库${where}，共 ${totals.changed ?? 0} 处改动：`]
          for (const repo of value.repos) {
            const flags = []
            if (repo.staged) flags.push(`暂存 ${repo.staged}`)
            if (repo.unstaged) flags.push(`未暂存 ${repo.unstaged}`)
            if (repo.untracked) flags.push(`未跟踪 ${repo.untracked}`)
            if (repo.conflicted) flags.push(`冲突 ${repo.conflicted}`)
            const diverge = repo.ahead || repo.behind ? ` ↑${repo.ahead ?? 0} ↓${repo.behind ?? 0}` : ''
            const partOf = repo.insideRepo && repo.partOf ? ` (属于 ${repo.partOf})` : ''
            lines.push(`- ${repo.relPath}${partOf} [${repo.branch ?? '?'}${repo.error ? ` / ${repo.error}` : ''}]${diverge} ${flags.join('，') || '干净'}`)
          }
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args = {}) {
        const explicit = typeof args?.path === 'string' && args.path.trim() ? resolve(args.path.trim()) : null
        let cwd = explicit
        if (!cwd) {
          try {
            const initiator = scope.agents?.currentInitiator?.()
            const fromSession = initiator?.session?.header?.cwd
            if (typeof fromSession === 'string' && fromSession.trim()) cwd = fromSession
          } catch {
            cwd = null
          }
        }
        if (!cwd) cwd = process.cwd()
        const value = await scan(cwd, args?.refresh === true)
        return value
      },
    }), 'git-repos: tool')

    registerPanel(scope, service, warnOnce)
  })

  ctx.logger?.info?.(
    `git-repos: 已启用（每个工作区最多 ${settings.maxRepos} 个仓库、扫描深度 ${settings.maxDepth}、` +
    `缓存 ${settings.refreshSeconds} 秒）`,
  )
}

/**
 * Host-side invocation descriptors. Must match `client.js` REMOTE.descriptors
 * exactly (id / service / namespace / method / parameter names).
 * @returns {readonly object[]}
 */
export function panelInvocations() {
  const descriptor = (method, parameters) => Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${method}`,
    service: PANEL_NAMESPACE,
    namespace: PANEL_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters.map((param) => Object.freeze({
      name: param,
      wire: param,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    result: Object.freeze({ mode: 'src-json' }),
  })
  return Object.freeze([
    descriptor('overview', ['sessionId']),
    descriptor('refresh', ['sessionId']),
    descriptor('status', ['sessionId', 'repoPath']),
    descriptor('diff', ['sessionId', 'repoPath', 'path', 'staged']),
    descriptor('commitDiff', ['sessionId', 'repoPath', 'hash', 'path']),
    descriptor('log', ['sessionId', 'repoPath', 'limit']),
    descriptor('branches', ['sessionId', 'repoPath']),
    descriptor('stage', ['sessionId', 'repoPath', 'paths']),
    descriptor('unstage', ['sessionId', 'repoPath', 'paths']),
    descriptor('discard', ['sessionId', 'repoPath', 'paths', 'confirm']),
    descriptor('commit', ['sessionId', 'repoPath', 'message', 'amend']),
    descriptor('checkout', ['sessionId', 'repoPath', 'branch']),
    descriptor('createBranch', ['sessionId', 'repoPath', 'name', 'checkout']),
    descriptor('push', ['sessionId', 'repoPath']),
    descriptor('pull', ['sessionId', 'repoPath']),
    descriptor('graph', ['sessionId', 'repoPath', 'limit']),
    descriptor('sync', ['sessionId', 'repoPath', 'force']),
    descriptor('upstreamDiff', ['sessionId', 'repoPath', 'path']),
  ])
}

/**
 * A hand-written provider object must carry its own `typertRemote` binding;
 * without it the gateway rejects every call with `gateway/binding-invalid`
 * before the method runs (same defect fixed in five sibling plugins).
 * @param {object} target
 * @param {string} [namespace]
 * @returns {object}
 */
export function bindPanelService(target, namespace = PANEL_NAMESPACE) {
  if (!target || typeof target !== 'object') throw new TypeError('bindPanelService: service must be an object')
  if (target.typertRemote !== undefined) return target
  Object.defineProperty(target, 'typertRemote', {
    value: Object.freeze({ service: target, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return target
}

function registerPanel(ctx, service, warnOnce) {
  const state = { provided: false }
  try {
    ctx.inject(['typert'], (scope) => {
      scope.effect(() => scope.typert.register({
        package: PANEL_PACKAGE,
        face: 'host',
        schemas: [],
        invocations: panelInvocations(),
        model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
      }), 'git-repos: typert invocations')
      scope.effect(() => {
        if (!state.provided) {
          try {
            scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(service))
            state.provided = true
          } catch (error) {
            warnOnce('provide-failed', `provide 失败（界面不可用，工具不受影响）：${String(error?.message ?? error)}`)
          }
        }
        return () => {
          if (!state.provided) return
          try {
            if (typeof scope.reflect?.unprovide === 'function') {
              scope.reflect.unprovide(PANEL_NAMESPACE)
              state.provided = false
            }
          } catch (error) {
            warnOnce('unprovide-failed', `撤销 provide 失败（忽略）：${String(error?.message ?? error)}`)
          }
        }
      }, 'git-repos: typert provide')
    })
  } catch (error) {
    warnOnce('typert-failed', `注册 typert 失败（界面不可用，工具不受影响）：${String(error?.message ?? error)}`)
  }
}
