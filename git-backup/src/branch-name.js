/**
 * 分支名的合法性。
 *
 * 单独一个模块是因为它被两边都要用：`git.js`（拼 `refs/heads/<name>` 之前要挡）与
 * `operations.js`（「检测」时要**把"分支名写错"和"仓库连不上"分开报**）。
 * 放在 `git.js` 里会让文件超 600 行；放进 `branches.js` 又会和 `git.js` 形成循环导入
 * （那个文件要 import `runGit`）。所以它自己一层，谁都能引，谁也不引谁。
 *
 * 为什么只放行这么保守的一组字符：分支名会被拼进 `refs/heads/<name>` 传给 git，
 * **以 `-` 开头会被 git 当选项吃掉**（argv 注入），空格、`..`、结尾 `/` 也都是坏东西。
 */

/** 分支名是否合法。 */
export function isValidBranchName(name) {
  const text = String(name ?? '')
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(text) && !text.includes('..') && !text.endsWith('/')
}

/** 不合法就抛。用在"拼给 git 之前"的那些地方。 */
export function assertBranchName(branch, fallback) {
  const name = branch === undefined || branch === null || branch === '' ? fallback : String(branch)
  if (!isValidBranchName(name)) throw new Error(`分支名不合法：${name}`)
  return name
}
