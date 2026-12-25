/**
 * Read-only workspace checks (design: `docs/设计/charter强制规范.md`).
 *
 * Three checks, two facts and one read — all of them read-only:
 *   1. **workspace root** holds only what the charter allows (the repo dir(s), `reference/`, `AGENTS.md`)
 *      — unless the root is a **generated remote-workspace mirror**, where ①②③ do not apply
 *      (`isGeneratedRemoteMirror`);
 *   2. every git repo found at the root sits on `master`/`work`. **Uncommitted changes are a fact,
 *      not a violation** (2026-10-31 — see `checkWorkingTree`);
 *   3. `pnpm run check` reports 0 errors — with a hard timeout; a timeout is **"unchecked"**, never "pass";
 *   4. **fact**: every `plugins/dsh-plugin-*` in the repo is wired into the current profile
 *      (`src/profile.js` → `插件装配 N/M`; a mismatch is configuration, not 返工);
 *   5. **使用者反馈规矩** (`src/rules.js`) is read **once**, for the injected tail. Not a verdict:
 *      a missing / empty / unreadable list becomes `report.rules.status`, never a violation.
 *
 * charter only observes: nothing here deletes files, edits configuration or commits
 * (AGENTS.md 铁律 3 / 设计正文第三节).
 *
 * Everything that touches the outside world goes through an injectable `deps` object so the
 * decision logic can be tested without spawning git or pnpm.
 */
import { spawn } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import { resolveDshHome } from './home.js'
import { PROFILE_CHECK, checkProfileWiring } from './profile.js'
import { DEFAULT_RULES_COUNT, RULES_RELATIVE, loadFeedbackRules } from './rules.js'

/** The only file the workspace root may hold besides directories. */
export const ALLOWED_ROOT_FILES = new Set(['AGENTS.md'])
/** Reference material: allowed to exist, never committed. */
export const ALLOWED_ROOT_DIRS = new Set(['reference'])
/** One-off / throwaway names that are never allowed at the workspace root. */
export const JUNK_NAMES = new Set([
  'venv', '.venv', 'virtualenv', '.virtualenv', 'env', 'node_modules',
  '__pycache__', '.pytest_cache', '.tox', 'tmp', 'temp', 'dist', 'build',
])
/** `*.tmp*`, `tmp-*`, `*-tmp` … the constitution names `*.tmp` explicitly. */
export const JUNK_PATTERNS = [/\.tmp/i, /^tmp[-_.]/i, /[-_.]tmp$/i]

/**
 * Generated remote-workspace mirrors (`<DSH_HOME>/remote-workspaces/<id>/`).
 *
 * The remote-ssh plugin mirrors a **remote repo's content** into that directory, so the workspace
 * root *is* the repo: there is no "parent dir + repo subdir" split, and `.git` is deliberately
 * never synced. The marker file `.remote-ssh.json` in the root is what tells such a mirror apart
 * from "a workspace root somebody filled with junk".
 *
 * Whitelist / git / self-check **do not apply** there: they could never pass, and would re-fire
 * after **every** sync (2026-10-21 真机：一个镜像工作区被报 8 条违规). "Not applicable" is not
 * "unchecked" — a mirror reports one fact instead (`REMOTE_MIRROR_FACT`).
 */
export const REMOTE_MIRRORS_DIR = 'remote-workspaces'
/** The marker the remote-ssh plugin writes into every mirror root. */
export const REMOTE_MIRROR_MARKER = '.remote-ssh.json'
/** What a mirror root reports instead of ①②③. */
const REMOTE_MIRROR_FACT = '工作区根：远端工作区镜像（内容由远端同步，白名单与 git 检查不适用）'

/** Branch policy (AGENTS.md Git 规范 A.5). */
export const DEFAULT_ALLOWED_BRANCHES = ['master', 'work']
/** The repo's own self-check (AGENTS.md 第三节). */
export const DEFAULT_CHECK_COMMAND = 'pnpm run check'
/** Hard cap on the check command. Over this it counts as "unchecked", not "pass". */
export const DEFAULT_CHECK_TIMEOUT_MS = 60_000

/** Is this name obviously throwaway? */
export function isJunkName(name) {
  const lower = String(name ?? '').toLowerCase()
  if (!lower) return false
  if (JUNK_NAMES.has(lower)) return true
  return JUNK_PATTERNS.some((pattern) => pattern.test(lower))
}

/**
 * Judge one directory entry of the workspace root.
 * @param {{ name: string, isDirectory?: boolean, isRepo?: boolean }} entry
 * @returns {{ kind: string, name: string, detail: string } | null} `null` = allowed
 */
export function classifyWorkspaceEntry(entry) {
  const name = String(entry?.name ?? '')
  if (!name) return null
  // A checkout (or a git worktree — its `.git` is a file) is exactly "仓库目录": always allowed.
  if (entry?.isRepo === true) return null
  if (!entry?.isDirectory && ALLOWED_ROOT_FILES.has(name)) return null
  if (entry?.isDirectory && ALLOWED_ROOT_DIRS.has(name)) return null
  if (isJunkName(name)) {
    return { kind: 'junk', name, detail: `${name}（临时/一次性东西，收尾要删）` }
  }
  // Hidden leftovers from the host/OS are noise, not a charter violation.
  if (name.startsWith('.')) return null
  return { kind: 'unexpected', name, detail: `${name}（${entry?.isDirectory ? '目录' : '文件'}不在白名单：只许仓库目录、reference/、AGENTS.md）` }
}

/**
 * Judge the whole root listing.
 * @param {Array<object>} entries
 */
export function classifyWorkspaceEntries(entries = []) {
  const allowed = []
  const violations = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const verdict = classifyWorkspaceEntry(entry)
    if (verdict) violations.push(verdict)
    else allowed.push(String(entry?.name ?? ''))
  }
  return { allowed, violations }
}

/** Branch policy: local heads may only be `master` / `work`. */
export function checkBranches(branches = [], allowed = DEFAULT_ALLOWED_BRANCHES) {
  const list = [...new Set((Array.isArray(branches) ? branches : []).map((item) => String(item ?? '').trim()).filter(Boolean))]
  const extra = list.filter((name) => !allowed.includes(name))
  return { ok: extra.length === 0, branches: list, extra }
}

/** Working tree dirtiness, from `git status --porcelain`. **A fact only** — see `collectWorkspaceReport`. */
export function checkWorkingTree(porcelain = '') {
  const lines = String(porcelain ?? '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)
  return { ok: lines.length === 0, count: lines.length, samples: lines.slice(0, 3).map(shortStatusLine) }
}

/** ` M AGENTS.md` → `M AGENTS.md` (one short sample, no flooding). */
function shortStatusLine(line) {
  const text = String(line).trim()
  return text.length > 40 ? `${text.slice(0, 38)}…` : text
}

/**
 * Turn a finished check process into a verdict. **A timeout is never a pass** (需求第 1 条).
 * @param {{ code?: number|null, timedOut?: boolean, stdout?: string, stderr?: string, spawnFailed?: boolean }} result
 */
export function parseCheckResult(result = {}) {
  if (result.timedOut) {
    return { status: 'unchecked', reason: 'timeout', detail: '跑超时了（未核，**不算通过**）' }
  }
  if (result.spawnFailed) {
    return { status: 'unchecked', reason: 'spawn-failed', detail: `起不来（未核）：${oneLine(result.stderr).slice(0, 120) || '没有输出'}` }
  }
  if (result.code === 0) return { status: 'pass', reason: 'ok', detail: '0 错' }
  return { status: 'fail', reason: 'nonzero', detail: summarizeFailure(result.stdout, result.stderr) }
}

/**
 * The most informative single line out of a failing `pnpm run check`.
 *
 * Real incident (2026-11-10): this used to take **the last line matching** `/个错误|个警告|✗|[check]|error/`,
 * so a failing check was reported to the user as
 * `[check] 行数目标线 450 行：71 个服务端文件已过线 —— 不拦截…` — a note that literally says it does
 * **not** block anything — while the actual cause (`[catalog] 插件目录已过期`) never showed up.
 * A report that names the wrong line is worse than no report: it sends someone editing line counts.
 *
 * So the choice is now ranked by "how much does this look like the cause", never "last match":
 *   1. `  ✗ …` error lines (what check-plugins / check-docs print per failure);
 *   2. one-line causes: a stale generated catalog, a non-zero error total, a real `error`/`failed`;
 *   3. fall back to the last line that is **not** one of the "we do not block on this" notes.
 */
export function summarizeFailure(stdout = '', stderr = '') {
  const lines = `${stdout}\n${stderr}`
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const clip = (text) => {
    const flat = oneLine(text)
    return flat.length > 120 ? `${flat.slice(0, 118)}…` : flat
  }

  const marked = lines.filter((line) => line.startsWith('✗'))
  if (marked.length) {
    const more = marked.length > 1 ? `（等 ${marked.length} 条）` : ''
    return clip(`${marked[0]}${more}`)
  }

  const causes = [
    (line) => /已过期/.test(line), // [catalog] 插件目录已过期 — the usual shared-tree cause
    (line) => /个错误/.test(line) && !/\b0 个错误/.test(line),
    (line) => /\b(error|failed|failure|ELIFECYCLE)\b/i.test(line),
  ]
  for (const isCause of causes) {
    const hit = lines.find(isCause)
    if (hit) return clip(hit)
  }

  const informative = lines.filter((line) => !/不拦截|不逐条报/.test(line))
  const picked = informative[informative.length - 1] ?? lines[lines.length - 1] ?? '失败'
  return clip(picked)
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/** Does the path exist (file or directory)? */
export async function existsFile(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/**
 * Is `root` a **generated remote-workspace mirror**?
 *
 * Both halves must hold, and nothing else is consulted:
 *   1. `root` sits **under** `<dshHome>/remote-workspaces/` (any depth below it, not the dir itself);
 *   2. `root` carries the marker `.remote-ssh.json` (existence only — the file's content is the
 *      remote-ssh plugin's business, not charter's).
 *
 * Only the marker + location are used on purpose: a root that merely *looks* like a repo content
 * dump, but sits somewhere else, stays on the normal path (the exemption must not be widened).
 *
 * @param {string} root workspace root
 * @param {string} dshHome absolute `$DSH_HOME`
 * @param {(target: string) => Promise<boolean>} [hasFile] injectable `existsFile`
 * @returns {Promise<boolean>}
 */
export async function isGeneratedRemoteMirror(root, dshHome, hasFile = existsFile) {
  if (typeof root !== 'string' || !root.trim()) return false
  if (typeof dshHome !== 'string' || !dshHome.trim()) return false
  const mirrors = path.resolve(dshHome, REMOTE_MIRRORS_DIR)
  const here = path.resolve(root)
  const rel = path.relative(mirrors, here)
  // `''` = the mirrors directory itself; a parent/sibling is `..` or `../…`; absolute = another drive.
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false
  if (typeof hasFile !== 'function') return false
  try {
    return (await hasFile(path.join(here, REMOTE_MIRROR_MARKER))) === true
  } catch {
    // An unreadable root is simply "not proven to be a mirror" — the normal checks then apply.
    return false
  }
}

/**
 * `isGeneratedRemoteMirror` with `$DSH_HOME` resolved the way the rest of the plugin does it.
 * **Never throws** (a read-only check may not take the session down): a failure means "not a mirror".
 */
async function detectRemoteMirror({ root, deps, hasFile }) {
  try {
    return await isGeneratedRemoteMirror(root, resolveDshHome(deps.env ?? process.env), hasFile)
  } catch {
    return false
  }
}

/**
 * List the workspace root **with just enough detail** for the whitelist check.
 * @param {string} root
 */
export async function listWorkspaceEntries(root) {
  const entries = await readdir(root, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    const isDirectory = entry.isDirectory() || (entry.isSymbolicLink() && (await existsFile(path.join(root, entry.name))))
    out.push({
      name: entry.name,
      isDirectory,
      // A worktree's `.git` is a file, so a plain `stat` is what we want here.
      isRepo: isDirectory ? await existsFile(path.join(root, entry.name, '.git')) : false,
    })
  }
  return out
}

/**
 * Run a process and always resolve (never reject) — the plugin must not be able to throw into the host.
 * @param {string} file executable, or a command line when `shell` is true
 * @param {string[]} [args]
 * @param {{ cwd?: string, timeoutMs?: number, shell?: boolean }} [options]
 */
export function runProcess(file, args = [], { cwd, timeoutMs = 0, shell = false } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(file, args, { cwd, shell, windowsHide: true })
    } catch (error) {
      resolve({ ok: false, code: null, timedOut: false, stdout: '', stderr: String(error?.message ?? error), spawnFailed: true })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const finish = (payload) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(payload)
    }
    // Resolve **at the deadline**: that is what "超过上限 = 未核" means. If the child lingers
    // afterwards we have already stopped waiting for it.
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true
        killTree(child)
        finish({ ok: false, code: null, timedOut: true, stdout, stderr })
      }, timeoutMs)
      : null
    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', (error) => finish({ ok: false, code: null, timedOut, stdout, stderr: `${stderr}${String(error?.message ?? error)}`, spawnFailed: true }))
    child.on('close', (code) => finish({ ok: !timedOut && code === 0, code, timedOut, stdout, stderr }))
  })
}

/** Best effort: `pnpm` is a `.cmd` wrapper on Windows, so killing the shell is not enough. */
function killTree(child) {
  try {
    if (process.platform === 'win32' && child?.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      return
    }
    child?.kill?.('SIGTERM')
  } catch {
    // Only our own child process; if it cannot be stopped, the deadline still holds.
  }
}

/** Local branch names of one repo (throws on failure — the caller records it as "unchecked"). */
export async function gitBranches(repoDir, run = runProcess) {
  const result = await run('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: repoDir, timeoutMs: 10_000 })
  if (result.timedOut) throw new Error('git for-each-ref 超时')
  if (!result.ok) throw new Error(oneLine(result.stderr) || `git 退出码 ${result.code}`)
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
}

/** `git status --porcelain` of one repo. */
export async function gitStatusPorcelain(repoDir, run = runProcess) {
  const result = await run('git', ['status', '--porcelain'], { cwd: repoDir, timeoutMs: 10_000 })
  if (result.timedOut) throw new Error('git status 超时')
  if (!result.ok) throw new Error(oneLine(result.stderr) || `git 退出码 ${result.code}`)
  return result.stdout
}

/** Run the repo's self-check with a hard timeout. */
export async function runCheckCommand({ cwd, command = DEFAULT_CHECK_COMMAND, timeoutMs = DEFAULT_CHECK_TIMEOUT_MS, run = runProcess } = {}) {
  const result = await run(command, [], { cwd, timeoutMs, shell: true })
  return parseCheckResult(result)
}

/**
 * Collect the whole read-only report for one workspace root.
 *
 * @param {object} input
 * @param {string} input.root workspace root to inspect
 * @param {object} [input.settings] see `normalizeSettings` in `run.js`
 * @param {object} [input.deps] injectable IO (`listEntries` / `gitBranches` / `gitStatusPorcelain` / `runCheckCommand` / `existsFile` / `checkWiring` / `readRules` / `env`)
 * @returns {Promise<{ root: string, violations: object[], unchecked: object[], facts: string[], rules: object }>}
 */
export async function collectWorkspaceReport({ root, settings = {}, deps = {} } = {}) {
  const listEntries = deps.listEntries ?? listWorkspaceEntries
  const branchesOf = deps.gitBranches ?? gitBranches
  const statusOf = deps.gitStatusPorcelain ?? gitStatusPorcelain
  const checkOf = deps.runCheckCommand ?? runCheckCommand
  const hasFile = deps.existsFile ?? existsFile
  const wiringOf = deps.checkWiring ?? checkProfileWiring
  const rulesOf = deps.readRules ?? loadFeedbackRules
  const allowedBranches = settings.allowedBranches ?? DEFAULT_ALLOWED_BRANCHES

  const violations = []
  const unchecked = []
  const facts = []

  // A **generated remote-workspace mirror** is the remote repo's content at the root with no `.git`
  // (that is the remote-ssh plugin's design), so ①②③ cannot apply — see `isGeneratedRemoteMirror`.
  // Running them anyway yields violations that no human could ever fix, re-reported after each sync.
  const mirror = await detectRemoteMirror({ root, deps, hasFile })

  // ①②③ judge a workspace root a human built; ④⑤ are about the profile and the rules list and run
  // either way. `repos` therefore has to live out here (④⑤ read it).
  let entries = []
  let repos = []
  if (mirror) {
    // 不适用 ≠ 未核, the same principle as "no `plugins/` directory → the wiring check stays silent":
    // one fact, no violation, no "unchecked" line.
    facts.push(REMOTE_MIRROR_FACT)
  } else {
    // ① workspace root whitelist -----------------------------------------------
    try {
      entries = await listEntries(root)
      const classified = classifyWorkspaceEntries(entries)
      for (const item of classified.violations) violations.push({ check: '工作区根', detail: item.detail })
      facts.push(`工作区根 ${classified.allowed.length}/${entries.length} 项在白名单`)
    } catch (error) {
      unchecked.push({ check: '工作区根', detail: `读不到（${oneLine(error?.message ?? error) || '未知原因'}）` })
    }

    // ② git repos -------------------------------------------------------------
    const forced = typeof settings.repoDir === 'string' && settings.repoDir.trim() ? settings.repoDir.trim() : undefined
    const allRepos = entries.filter((entry) => entry.isRepo).map((entry) => path.join(root, entry.name))
    repos = forced
      ? allRepos.filter((dir) => path.resolve(dir) === path.resolve(root, forced) || path.resolve(dir) === path.resolve(forced))
      : allRepos

    if (!repos.length) {
      unchecked.push({ check: 'git', detail: forced ? `没找到仓库目录 "${forced}"` : '工作区根下没有 git 仓库' })
    } else {
      const branchNames = new Set()
      // Uncommitted changes are **a fact, not a violation** (2026-10-31): a workspace under active
      // development is *always* dirty, and charter cannot tell whose half-finished work a line is
      // (the ledger's "19 处改动" was another session's in-flight edit). It is reported only when the
      // report has no violations at all (`renderReport` shows facts only then), so it can never
      // masquerade as 返工. Reading `git status` failing is still worth an "unchecked" line.
      let dirtyCount = 0
      for (const repoDir of repos) {
        const label = path.basename(repoDir)
        try {
          const branches = await branchesOf(repoDir)
          const verdict = checkBranches(branches, allowedBranches)
          for (const name of verdict.branches) branchNames.add(name)
          if (!verdict.ok) {
            violations.push({ check: 'git 分支', detail: `${label} 不止 ${allowedBranches.join('/')}：${verdict.extra.join('、')}` })
          }
        } catch (error) {
          unchecked.push({ check: 'git 分支', detail: `${label}：${oneLine(error?.message ?? error) || '读不到'}` })
        }
        try {
          const tree = checkWorkingTree(await statusOf(repoDir))
          if (!tree.ok) dirtyCount += tree.count
        } catch (error) {
          unchecked.push({ check: 'git 状态', detail: `${label}：${oneLine(error?.message ?? error) || '读不到'}` })
        }
      }
      facts.push(`git ${repos.length} 个仓库 · 分支 ${[...branchNames].join('/') || '-'} · ${dirtyCount ? `未提交改动 ${dirtyCount} 处` : '干净'}`)
    }

    // ③ the repo's own self-check ----------------------------------------------
    if (settings.runCheck === false) {
      unchecked.push({ check: 'pnpm run check', detail: '本次没跑（配置 runCheck: false）' })
    } else {
      try {
        const target = await pickCheckDir({ repos, settings, hasFile })
        if (!target) {
          unchecked.push({ check: 'pnpm run check', detail: '没找到带 package.json 的仓库目录' })
        } else {
          const verdict = await checkOf({ cwd: target, command: settings.checkCommand ?? DEFAULT_CHECK_COMMAND, timeoutMs: settings.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS })
          const label = path.basename(target)
          if (verdict.status === 'pass') facts.push(`${settings.checkCommand ?? DEFAULT_CHECK_COMMAND}：${verdict.detail}（${label}）`)
          else if (verdict.status === 'fail') violations.push({ check: 'pnpm run check', detail: `${label}：${verdict.detail}` })
          else unchecked.push({ check: 'pnpm run check', detail: verdict.detail })
        }
      } catch (error) {
        unchecked.push({ check: 'pnpm run check', detail: `没跑成（未核）：${oneLine(error?.message ?? error) || '未知原因'}` })
      }
    }
  }

  // ④ repo plugins vs. the current profile --------------------------------------
  // A plugin that is in the repo but not mounted in the profile never runs (2026-10-19 事故) —
  // the same shape of "looks done, is dead". Since 2026-10-31 this is a **fact** (`插件装配 N/M`),
  // not a violation: which plugins a profile mounts is a local configuration choice.
  if (settings.checkWiring === false) {
    unchecked.push({ check: PROFILE_CHECK, detail: '本次没查（配置 checkWiring: false）' })
  } else {
    try {
      const repoDir = await pickPluginsRepo({ repos, hasFile })
      // No repo with a `plugins/` directory: this check does not apply here at all, so it stays
      // silent — "not applicable" is not the same as "unchecked" (a workspace that holds no
      // plugins must not gain a permanent "未核" line).
      if (repoDir) {
        const verdict = await wiringOf({ repoDir, profileName: settings.profileName, env: deps.env })
        // No violations are harvested here on purpose: the wiring verdict never produces any.
        for (const fact of Array.isArray(verdict?.facts) ? verdict.facts : []) facts.push(fact)
        if (verdict?.status === 'unchecked') unchecked.push({ check: PROFILE_CHECK, detail: verdict.detail ?? '没核成' })
      }
    } catch (error) {
      unchecked.push({ check: PROFILE_CHECK, detail: `没查成（未核）：${oneLine(error?.message ?? error) || '未知原因'}` })
    }
  }

  // ⑤ 使用者反馈规矩 (design 3.5) ------------------------------------------------
  // Read **once**, as part of the one self-check per session (the caller caches this report).
  // This is content charter carries along, not a verdict: every failure mode lands in
  // `rules.status`, which `report.js` renders as a single "未核" line — never a violation, and
  // never a reason for the injection to fail.
  let rules
  try {
    rules = await rulesOf({
      root,
      repos,
      file: settings.rulesFile,
      count: settings.rulesCount ?? DEFAULT_RULES_COUNT,
      exists: hasFile,
    })
  } catch (error) {
    rules = { status: 'unchecked', items: [], total: 0, label: RULES_RELATIVE, detail: oneLine(error?.message ?? error) }
  }

  return { root, violations, unchecked, facts, rules }
}

/** Where to run the self-check: an explicit dir, else the first repo (sorted) that has a `package.json`. */
async function pickCheckDir({ repos, settings, hasFile }) {
  if (typeof settings.checkCwd === 'string' && settings.checkCwd.trim()) return path.resolve(settings.checkCwd.trim())
  for (const dir of [...repos].sort()) {
    if (await hasFile(path.join(dir, 'package.json'))) return dir
  }
  return undefined
}

/** Which repo holds the plugins: the first one (sorted) with a `plugins/` directory. */
async function pickPluginsRepo({ repos, hasFile }) {
  for (const dir of [...repos].sort()) {
    if (await hasFile(path.join(dir, 'plugins'))) return dir
  }
  return undefined
}
