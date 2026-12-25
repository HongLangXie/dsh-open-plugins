/**
 * 恢复的"最后一步"：在 profile 里把依赖真正装上。
 *
 * 为什么需要它：恢复只把 `package.json` / `pnpm-lock.yaml` / `cordis.patch.yml` 写回去，
 * 那只是**声明**——第三方插件一个都还没装。使用者的场景是"换机"，那就必须有人真的跑一次安装，
 * 否则他换到新机器上会遇到"配置都在、插件都不工作"。
 *
 * 两条纪律：
 * 1. **用宿主自带的 pnpm**（`dsh-runtimes/<runtime>/dependencies/pnpm`），不用 PATH 上那个 ——
 *    插件管理器就是这么做的，版本一致才不会有"在我这装得上、在别处装不上"。
 * 2. **可注入 runner**：真跑 pnpm 的测试不能进测试套件（慢、依赖网络），所以这里只负责"拼出正确的
 *    命令与工作目录"，由测试注入假 runner 来断言。
 */
import path from 'node:path'
import { execFile } from 'node:child_process'
import { access, readdir } from 'node:fs/promises'

const MAX_BUFFER = 8 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

/**
 * 默认 runner：跑一条命令，把"退出码 + 输出"折成普通对象，**不往外抛**。
 * @param {string[]} args argv（args[0] 是可执行文件）
 * @param {{ cwd?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string }>}
 */
export function runCommand(args, { cwd, timeoutMs } = {}) {
  return new Promise((resolve) => {
    execFile(
      args[0],
      args.slice(1),
      {
        cwd,
        timeout: timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
        resolve({
          code: typeof error.code === 'number' ? error.code : null,
          stdout: stdout ?? '',
          stderr: stderr ?? String(error.message ?? error),
        })
      },
    )
  })
}

/**
 * 找宿主自带的 pnpm 入口（`bin/pnpm.cjs`）。
 *
 * 宿主运行时目录形如 `<DSH_HOME>/dsh-runtimes/<runtime>/dependencies/pnpm/`；
 * 里面还有 `runtime.json` 记着版本与 node 版本。找不到就返回 undefined，
 * 由调用方决定"要不要退化到 PATH 上的 pnpm"，而不是在这里猜。
 *
 * @param {string} dshHome
 * @returns {Promise<{ entry: string, runtime: string }|undefined>}
 */
export async function resolveBundledPnpm(dshHome) {
  const root = path.join(dshHome, 'dsh-runtimes')
  let runtimes
  try {
    runtimes = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory())
  } catch {
    return undefined
  }
  for (const runtime of runtimes.sort((a, b) => a.name.localeCompare(b.name))) {
    for (const candidate of ['bin/pnpm.cjs', 'bin/pnpm.js']) {
      const entry = path.join(root, runtime.name, 'dependencies', 'pnpm', ...candidate.split('/'))
      try {
        await access(entry)
        return { entry, runtime: runtime.name }
      } catch {
        // 试下一个
      }
    }
  }
  return undefined
}

/**
 * 在一个 profile 目录里跑安装。
 *
 * @param {object} options
 * @param {string} options.profileDir profile 目录（`<DSH_HOME>/profiles/<名字>`）
 * @param {string} [options.dshHome] 用来找自带 pnpm；不给就不找
 * @param {string} [options.nodePath] 用哪个 node 跑 pnpm（默认当前进程的 node）
 * @param {string} [options.pnpmEntry] 直接指定 pnpm 入口（测试用）
 * @param {(args: string[], options?: object) => Promise<{code: number|null, stdout: string, stderr: string}>} [options.run]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{ ok: boolean, command: string, code: number|null, tail: string, usedBundled: boolean }>}
 */
export async function installProfileDeps({ profileDir, dshHome, nodePath, pnpmEntry, run = runCommand, timeoutMs } = {}) {
  if (typeof profileDir !== 'string' || !profileDir.trim()) {
    throw new TypeError('installProfileDeps: 需要 profileDir')
  }
  const target = path.resolve(profileDir)
  const node = nodePath ?? process.execPath

  let entry = pnpmEntry
  let bundled
  if (!entry && dshHome) {
    bundled = await resolveBundledPnpm(dshHome)
    if (bundled) entry = bundled.entry
  }

  // 自带 pnpm 是 JS 入口，要用 node 跑；退化到 PATH 上的 pnpm 时它自己就是可执行文件。
  const args = entry ? [node, entry, 'install'] : ['pnpm', 'install']
  const command = args.map((part) => (part.includes(' ') ? `"${part}"` : part)).join(' ')

  const out = await run(args, { cwd: target, timeoutMs })
  const text = `${out.stdout ?? ''}\n${out.stderr ?? ''}`.trim()
  return {
    ok: out.code === 0,
    command,
    code: out.code ?? null,
    // 只留尾巴：pnpm 的输出很长，前面的进度条对使用者没用
    tail: text.split(/\r?\n/).slice(-12).join('\n'),
    usedBundled: Boolean(entry),
  }
}
