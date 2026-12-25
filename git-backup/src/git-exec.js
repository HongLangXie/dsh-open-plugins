/**
 * git 通道的**底层**：起 git 子进程、令牌的提问应答脚本、错误渲染，以及几条
 * "只按退出码判定"的命令原语。
 *
 * 从 `git.js` 拆出来的原因只有一个：那个文件顶到了 600 行上限。**只搬家、不改行为**；
 * 语义层（备份仓库/分支怎么用这些原语）仍在 `./git.js`，文件头第 2 条硬约束的正文也在那里：
 * **令牌不落盘、不进 argv、不写 URL** —— 做法是运行时生成一个**提问应答脚本**交给
 * `GIT_ASKPASS`，令牌只经环境变量（{@link TOKEN_ENV}）流进这个脚本，`finally` 里连临时目录一起删。
 * 不拼进 URL 是因为 URL 会原样落进 `.git/config`，也会出现在进程列表里（`ps` / 任务管理器都能看见）。
 *
 * 零依赖：只用 node: 内置模块，连同目录的 paths.js 都不需要（这一层只管 git，不碰 DSH 目录布局）。
 * `execFile` 直接传参数数组，**不经过 shell** —— 没有引号、通配符、命令注入那一堆问题。
 */
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// 宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），那会让任何 git 命令直接失败；
// 起子进程前先净化，真实运行与测试走同一条净化逻辑。
import { sanitizeGitEnv } from '../src/git-env.js'

/** 令牌经这个环境变量交给提问应答脚本。变量名固定，脚本里只引用它、不含秘密。 */
export const TOKEN_ENV = 'DSH_GIT_BACKUP_TOKEN'

const ASKPASS_DIR_PREFIX = 'dsh-git-backup-askpass-'
const DEFAULT_TIMEOUT_MS = 120_000
/** git 的输出偶尔很大（ls-remote / show 一棵树），默认 1MB 会炸，这里放到 64MB。 */
const MAX_BUFFER = 64 * 1024 * 1024

/**
 * 跑一条 git 命令。
 *
 * **不抛异常**：失败用 `code` 表示（子进程起不来 / 超时等拿不到退出码的情况用 `failure` 说明）。
 * 传了 `token` 才会生成提问应答脚本 —— 没有令牌就一点多余的东西都不落盘。
 *
 * @param {string[]} args git 的子命令与参数（如 `['push', '--force', 'origin', 'HEAD:refs/heads/main']`）
 * @param {object} [options]
 * @param {string} [options.cwd] 工作目录
 * @param {NodeJS.ProcessEnv} [options.env] 追加/覆盖的环境变量
 * @param {number} [options.timeoutMs] 超时（默认 120s）；超时后 git 被杀掉，`failure` 为 `timeout`
 * @param {string} [options.token] 访问令牌；只经环境变量传给应答脚本，绝不进 argv
 * @param {string} [options.input] 写进子进程 stdin 的内容（例如 `git credential fill` 要的凭据描述）
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, failure?: 'exit'|'timeout'|'spawn' }>}
 */
export async function runGit(args, { cwd, env, timeoutMs, token, input } = {}) {
  if (!Array.isArray(args) || args.length === 0) throw new TypeError('runGit: args 必须是非空数组')
  if (token && args.some((arg) => String(arg).includes(token))) {
    // 硬约束的兜底：令牌进 argv 就会出现在进程列表里。宁可当场报错，也不悄悄带出去。
    throw new Error('runGit: 令牌不能出现在 git 参数里（会进进程列表），请用 token 选项')
  }

  // 先净化残缺的 GIT_CONFIG_* 注入，再叠加调用方给的环境变量（调用方显式给的优先）。
  const childEnv = { ...sanitizeGitEnv(), ...env }
  // 永不交互：没人看着的备份流程一旦卡在密码提示上就是死等。
  if (childEnv.GIT_TERMINAL_PROMPT === undefined) childEnv.GIT_TERMINAL_PROMPT = '0'
  // 让 git 的错误信息固定成英文，便于按文本判定（只影响消息，不影响文件字节）。
  if (childEnv.LC_ALL === undefined) childEnv.LC_ALL = 'C'
  if (childEnv.LANG === undefined) childEnv.LANG = 'C'

  let askpass
  if (token) {
    askpass = await createAskpassScript()
    childEnv.GIT_ASKPASS = askpass.file
    childEnv[TOKEN_ENV] = token
  }
  try {
    return await execGit(args, { cwd, env: childEnv, timeoutMs, input })
  } finally {
    // 用完即删：临时目录连同脚本一起删掉，异常路径上也要删。
    if (askpass) await rm(askpass.dir, { recursive: true, force: true })
  }
}

/** 真正把 git 跑起来的那一层；把"退出码 + 输出"折成普通对象，不往外抛。 */
function execGit(args, { cwd, env, timeoutMs, input }) {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      args,
      {
        cwd,
        env,
        timeout: timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        const out = stdout ?? ''
        const err = stderr ?? ''
        if (!error) {
          resolve({ code: 0, stdout: out, stderr: err })
          return
        }
        const code = typeof error.code === 'number' ? error.code : null
        const failure = error.killed ? 'timeout' : code === null ? 'spawn' : 'exit'
        resolve({ code, stdout: out, stderr: err, failure })
      },
    )
    // 我们永远不喂输入也不需要交互；立刻关掉 stdin，否则等 stdin 的子命令会一直挂着。
    child.stdin.on('error', () => {})
    child.stdin.end(input === undefined ? undefined : input)
  })
}

/**
 * 生成提问应答脚本（`GIT_ASKPASS`）。
 *
 * **这是一份实现、两种产物**：脚本的语义只有一份（读环境变量、把值打到 stdout），
 * 按平台生成两种文件形式 —— Windows 必须是 `.cmd`（git 在 Windows 下通过 cmd 执行应答程序），
 * 其它平台是带 shebang 的 `.sh`。**不是两份各写一遍的手工脚本**，改这个模板两边一起变。
 *
 * 脚本本体**不含令牌**（只引用 {@link TOKEN_ENV}），所以即便它短暂躺在临时目录里也不泄露；
 * 文件权限给 0700（所有者可执行，其它人不可读）也是照第六节第 2 条。
 *
 * @returns {Promise<{ dir: string, file: string }>}
 */
async function createAskpassScript() {
  const dir = await mkdtemp(path.join(tmpdir(), ASKPASS_DIR_PREFIX))
  const windows = process.platform === 'win32'
  const file = path.join(dir, windows ? 'askpass.cmd' : 'askpass.sh')
  // 注释一律用 ASCII：cmd.exe 按系统代码页读批处理文件，塞中文有乱码风险（只是注释，但不值得赌）。
  const lines = windows
    ? [
        '@echo off',
        'rem Generated at runtime by dsh-git-backup as GIT_ASKPASS. It carries no secret.',
        'rem The token arrives through the environment variable, so this file never holds it.',
        'setlocal enabledelayedexpansion',
        `if not defined ${TOKEN_ENV} exit /b 0`,
        'rem Delayed expansion is deliberate: &, %, ^, " and ! inside the token must not be re-parsed.',
        `echo(!${TOKEN_ENV}!`,
        'exit /b 0',
      ]
    : [
        '#!/bin/sh',
        '# Generated at runtime by dsh-git-backup as GIT_ASKPASS. It carries no secret:',
        `# the token arrives through $${TOKEN_ENV}, so this file never holds it.`,
        `if [ -z "\${${TOKEN_ENV}:-}" ]; then`,
        '  exit 0',
        'fi',
        `printf '%s\\n' "$${TOKEN_ENV}"`,
      ]
  // Windows 的批处理必须用 CRLF（纯 LF 的 .cmd 在某些分支语法上会出错）。
  const text = `${lines.join(windows ? '\r\n' : '\n')}\n`
  await writeFile(file, text, { mode: 0o700 })
  if (!windows) await chmod(file, 0o700)
  return { dir, file }
}

// ---------------------------------------------------------------------------
// 命令原语：只负责把一条 git 命令跑起来、按退出码给出结论
// ---------------------------------------------------------------------------

export async function assertRepo(dir, token) {
  const out = await runGit(['rev-parse', '--git-dir'], { cwd: dir, token })
  if (out.code !== 0) throw new Error(`${dir} 不是 git 仓库（先调用 ensureRepo）`)
}

/** 确认这个目录**本身就是**一个仓库（不是"被包在别人的仓库里"）。 */
export async function isOwnRepo(dir) {
  const found = await runGit(['rev-parse', '--absolute-git-dir'], { cwd: dir })
  if (found.code !== 0) return false
  return samePath(found.stdout.trim(), path.join(dir, '.git'))
}

/** 用 realpath 比路径：Windows 上同一个目录可能是短名（XR2025~1）或长名，直接比字符串会误判。 */
async function samePath(a, b) {
  try {
    return (await realpath(a)) === (await realpath(b))
  } catch {
    return false
  }
}

export async function stageAll(dir, token) {
  const args = ['add', '-A']
  const out = await runGit(args, { cwd: dir, token })
  if (out.code !== 0) throw gitError('暂存改动失败', args, out)
}

/** HEAD 的提交 id；仓库还没有任何提交时返回 undefined。 */
export async function headCommit(dir, token) {
  const out = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: dir, token })
  return out.code === 0 ? out.stdout.trim() || undefined : undefined
}

/** 暂存区里是否有待提交的内容。用管道命令按**退出码**判定（1 = 有差异），不看本地化的文字。 */
export async function hasStagedChanges(dir, token) {
  const args = ['diff', '--cached', '--quiet']
  const out = await runGit(args, { cwd: dir, token })
  if (out.code === 0 || out.code === 1) return out.code === 1
  throw gitError('检查暂存区失败', args, out)
}

export async function setLocalConfig(dir, key, value, token) {
  const args = ['config', '--local', key, value]
  const out = await runGit(args, { cwd: dir, token })
  if (out.code !== 0) throw gitError(`写本地配置 ${key} 失败`, args, out)
}

/** 读**本地**配置（`--local` 不会往全局/系统层穿透）；没设过返回 undefined。 */
export async function getLocalConfig(dir, key, token) {
  const out = await runGit(['config', '--local', '--get', key], { cwd: dir, token })
  if (out.code !== 0) return undefined
  const value = out.stdout.trim()
  return value === '' ? undefined : value
}

/** 取远端某个分支到 FETCH_HEAD。`--force` 是必须的：tip 是被 amend 后强推上去的，
 * 远端跟踪引用会非快进地"后退"，不加 --force，fetch 自己就会拒绝更新那个跟踪引用。 */
export async function fetchBranch(dir, branch, token) {
  return runGit(['fetch', '--no-tags', '--force', 'origin', branch], { cwd: dir, token })
}

/** 远端是否没有这个分支。用 `ls-remote --exit-code`：没有匹配的 ref 时退出码是 2，
 * 这是跟语言无关的判定，不用去猜 git 的本地化错误文字。 */
export async function remoteBranchMissing(dir, branch, token) {
  const out = await runGit(['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branch}`], {
    cwd: dir,
    token,
  })
  return out.code === 2
}

// ---------------------------------------------------------------------------
// 进 git 之前的参数校验，以及把 git 的失败讲清楚
// ---------------------------------------------------------------------------

export function requireDir(dir, who) {
  if (typeof dir !== 'string' || dir.trim() === '') throw new TypeError(`${who}: 需要 dir`)
  return path.resolve(dir)
}

/** 远端地址不许带凭据：URL 里的用户名/密码会原样落进 `.git/config`（第六节第 2 条硬约束）。 */
export function assertUrl(url) {
  const value = String(url)
  if (value.startsWith('-')) throw new Error(`仓库地址不合法（以 '-' 开头会被 git 当成选项）：${value}`)
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]*@/.test(value)) {
    throw new Error('仓库地址里不能带用户名/密码（会写进 .git/config）；令牌请用 token 选项传')
  }
  return value
}

export function defaultMessage(kind) {
  return `dsh-git-backup: ${kind} ${new Date().toISOString()}`
}

/** 把 git 的失败讲清楚：哪一层（哪条命令）、退出码、它自己的话（截断，避免刷屏）。 */
export function gitError(what, args, result) {
  const detail = `${result.stderr || ''}`.trim() || `${result.stdout || ''}`.trim()
  const compact = detail.replace(/\s+/g, ' ').slice(0, 400)
  const kind = result.failure ? ` / ${result.failure}` : ''
  return new Error(`${what}：git ${args.join(' ')} 退出码 ${result.code}${kind}${compact ? `：${compact}` : ''}`)
}
