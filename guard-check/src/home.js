// DSH_HOME 解析：环境变量优先，否则 ~/.dsh。
// 单独一个文件是因为测试要把 HOME 指到临时目录（resolveDshHome 不缓存）。
import os from 'node:os'
import path from 'node:path'

export function resolveDshHome() {
  const fromEnv = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(os.homedir(), '.dsh')
}
