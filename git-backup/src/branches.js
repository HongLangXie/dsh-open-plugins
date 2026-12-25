/**
 * 远端分支查询：`git ls-remote --heads` 的调用与解析。
 *
 * 单独一层是因为「检测」这件事本身就值得独立：使用者在真的推一次之前，
 * 最需要知道的就是"地址/令牌对不对"与"要用的分支在不在"。
 * 解析单独抽出来还能**离线测**（真去连远端的测试不能进套件）。
 */
import { runGit } from './git.js'

/**
 * 把 `git ls-remote --heads` 的输出解析成分支名列表。
 * @param {string} stdout
 * @returns {string[]} 去重、排好序的分支名（不含 `refs/heads/` 前缀）
 */
export function parseRemoteBranches(stdout) {
  const names = []
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const matched = /\trefs\/heads\/(.+)$/.exec(line.trim())
    if (matched) names.push(matched[1])
  }
  return [...new Set(names)].sort()
}

function requireDir(dir, who) {
  if (typeof dir !== 'string' || !dir.trim()) throw new TypeError(`${who}: 需要 dir`)
  return dir
}

/**
 * 列远端有哪些分支。
 *
 * **用 `origin` 而不是仓库地址**：令牌与应答脚本是挂在那个仓库上的，走 `origin` 才不会漏，
 * 也避免把令牌再传一遍。
 *
 * @param {object} options
 * @param {string} options.dir 工作树
 * @param {string} [options.remote]
 * @param {string} [options.token] 私有仓库需要
 * @param {(args: string[], options?: object) => Promise<{code: number|null, stdout: string, stderr: string}>} [options.run] 便于测试注入
 * @returns {Promise<{ ok: boolean, branches: string[], failure?: string }>}
 */
export async function listRemoteBranches({ dir, remote = 'origin', token, run = runGit } = {}) {
  const target = requireDir(dir, 'listRemoteBranches')
  const out = await run(['ls-remote', '--heads', remote], { cwd: target, token, timeoutMs: 60_000 })
  if (out.code !== 0) {
    return { ok: false, branches: [], failure: (out.stderr || out.stdout || `git 退出码 ${out.code}`).trim().slice(0, 300) }
  }
  return { ok: true, branches: parseRemoteBranches(out.stdout) }
}
