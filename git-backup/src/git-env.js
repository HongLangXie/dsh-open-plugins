/**
 * Git 环境净化：宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），
 * 那会让任何 git 命令直接失败；起子进程前先净化。
 */
export function sanitizeGitEnv(env = process.env) {
  const copy = { ...env }
  const count = Number(copy.GIT_CONFIG_COUNT)
  if (Number.isInteger(count) && count > 0 && copy.GIT_CONFIG_KEY_0 === undefined) {
    for (const key of Object.keys(copy)) {
      if (key === 'GIT_CONFIG_COUNT' || key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
        delete copy[key]
      }
    }
  }
  return copy
}
