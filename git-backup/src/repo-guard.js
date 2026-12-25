/**
 * 推送守卫：判断"这个远端谁能读"，并在它是**公开仓库**时把推送挡下来。
 *
 * 为什么单独一个文件、为什么必须有它：本插件的备份里**有会话正文**（用户的对话原文）。
 * 用户很可能只是随手填了个仓库地址，而一个匿名可读的仓库就等于把这些对话公开。
 *
 * 这层是**纯逻辑 + 一次只读探测**，不碰工作树、不写任何东西，所以可以离线完整测到
 * （见 `test/guard.test.mjs`）。
 */
import { runGit } from './git.js'

/**
 * 这个远端地址是不是**本地路径**（本地裸仓库、盘符路径、`file://`、UNC）。
 * 本地路径不涉及"公开暴露"，守卫要跳过它——否则我们自己的沙箱演练会被自己拦住。
 * @param {string} url
 * @returns {boolean}
 */
export function isLocalTarget(url) {
  const text = String(url ?? '').trim()
  if (!text) return false
  return /^file:\/\//i.test(text) || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('/') || text.startsWith('\\\\')
}

/**
 * 探测远端是否**匿名可读**（也就是"公开仓库"）。
 *
 * **必须是真匿名**：显式清掉凭据助手（`-c credential.helper=`）并禁掉交互提问
 * （`GIT_TERMINAL_PROMPT=0`），否则本机 git 缓存过的凭据会让**私有仓库也探测成公开**，
 * 守卫就形同虚设。同理这里**不传 token**。
 *
 * 三种结论要分清，尤其是"网络不通"不能当成"私有"——那会让守卫在某天静默失效。
 *
 * @param {object} options
 * @param {string} options.url 远端地址
 * @param {(args: string[], options?: object) => Promise<{code: number|null, stdout: string, stderr: string}>} [options.run] 便于测试注入
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{ verdict: 'public'|'private'|'local'|'unknown', detail: string }>}
 */
export async function probeRepoVisibility({ url, run = runGit, timeoutMs = 20_000 } = {}) {
  if (isLocalTarget(url)) {
    return { verdict: 'local', detail: '本地路径，不涉及公开暴露' }
  }
  const args = ['-c', 'credential.helper=', 'ls-remote', '--heads', url]
  let out
  try {
    out = await run(args, { env: { GIT_TERMINAL_PROMPT: '0' }, timeoutMs })
  } catch (error) {
    return { verdict: 'unknown', detail: `探测失败：${String(error?.message ?? error)}` }
  }
  if (out.code === 0) {
    return { verdict: 'public', detail: '不带任何凭据就能列出它的分支' }
  }
  const stderr = String(out.stderr ?? '')
  if (/authentication failed|could not read username|terminal prompts disabled|access denied|403|401|repository not found|not found/i.test(stderr)) {
    return { verdict: 'private', detail: '需要凭据才能读（或仓库不存在）' }
  }
  return { verdict: 'unknown', detail: (stderr.trim() || `git 退出码 ${out.code}`).slice(0, 300) }
}

/**
 * 推送守卫：**只允许推到能证明是私有的远端，没有任何开关能放行**。
 *
 * 两条边界，缺一不可：
 * 1. 判成 `public` 一律拒推——不留放行分支。使用者的要求是"备份只允许推到私有仓库"，
 *    所以"推公开仓库"不该在代码里还有一条可达路径：留一个开关就等于把这个可能性留着。
 * 2. 判成 `unknown`（探测失败、网络不通、远端不存在）**同样拒推**。守卫的意义是
 *    "证明不了是私有就不推"，把"不知道"当成"私有"等于在真正出事的那天静默失效。
 *
 * 做成纯函数是为了能离线把每种情形都测到——真去连一个公开仓库的测试是不能进测试套件的。
 *
 * @param {object} input
 * @param {{ verdict: string, detail: string }} input.visibility
 * @returns {{ ok: true } | { ok: false, code: string, message: string }}
 */
export function guardPushTarget({ visibility }) {
  const verdict = visibility?.verdict ?? 'unknown'
  // 只有能证明是私有的两种才放行：本地路径不涉及公开暴露，private 是探测过需要凭据。
  if (verdict === 'local' || verdict === 'private') return { ok: true }
  const detail = visibility?.detail ? `（${visibility.detail}）` : ''
  if (verdict !== 'public') {
    return {
      ok: false,
      code: 'unknown-visibility',
      message: [
        `拒绝推送：无法判定远端${detail}是否私有。`,
        '本插件只允许私有仓库：证明不了是私有，就不能把它当私有——网络不通、地址写错、仓库不存在都会落在这里。',
        '处置建议：先用 git_backup_check 确认仓库能连上、能读到；确认它是私有仓库后再备份。',
      ].join('\n'),
    }
  }
  return {
    ok: false,
    code: 'public-repo',
    message: [
      `拒绝推送：远端${detail}是**公开可读**的。`,
      '本插件只允许私有仓库：这份备份里有你的**会话正文**（对话原文），推到公开仓库就等于把对话公开。',
      '处置建议：把这个仓库改成**私有仓库**，或者换一个私有仓库（在设置页或 git_backup_config 里改 repoUrl）。',
    ].join('\n'),
  }
}
