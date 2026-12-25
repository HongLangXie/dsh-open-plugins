/**
 * 令牌读写：走宿主 `credentials` 服务的**记录（record）半边**。
 *
 * 为什么不用「引用（ref）半边」：ref 那半边的键是**环境变量名**，语义是"这个环境变量背后是什么"，
 * 而且写入会被环境变量遮蔽（服务会直接拒绝）。我们要的是"本插件为某个仓库持有哪个令牌"，
 * 这正是 record 半边的定义（`<scope>/<id>`）。
 *
 * 为什么每条仓库一个记录：用户可能换仓库、也可能同时备份到两个地方；按仓库地址分记录，
 * 换仓库时旧令牌还在，不会互相覆盖。
 *
 * 令牌**只进 credentials 服务**：不写进 settings.json、不进备份、不写进 git 配置、不进进程参数。
 */
import { isSegment, repoId } from './slug.js'

/** 本插件在 credentials 里的 scope（就用插件名，方便在凭据列表里认出来）。 */
export const CREDENTIAL_SCOPE = 'git-backup'

/**
 * 某个仓库对应的凭据键，形如 `git-backup/gitee-com-example-xxx`。
 *
 * 这里**手工拼**字符串而不是 import 官方的 `credentialKey()`：品牌化只是 TypeScript 的虚构，
 * 运行时就是普通字符串，而本插件坚持零依赖。格式由 {@link repoId} 保证，并在此自检。
 * @param {string} repoUrl
 * @returns {string}
 */
export function credentialKeyOf(repoUrl) {
  const id = repoId(repoUrl)
  if (!isSegment(CREDENTIAL_SCOPE) || !isSegment(id)) {
    throw new Error(`git-backup: 凭据键不合法（${CREDENTIAL_SCOPE}/${id}）——这是插件 bug，请报 issue`)
  }
  return `${CREDENTIAL_SCOPE}/${id}`
}

/**
 * 取可选的 `credentials` 服务。
 *
 * **必须用 `ctx.get('credentials')`，不能写 `ctx.credentials`**：cordis 里访问一个
 * **没有 inject 声明**的服务会**直接抛错**（`cannot get property "credentials" without inject`），
 * 而不是返回 undefined。所以 `ctx?.credentials` 这种"可选访问"的写法是错的——
 * 它在真宿主上炸，而这个错**用普通对象当假 ctx 测不出来**（普通对象不执行 inject 规则）。
 *
 * 本插件故意不把 `credentials` 写进插件级 `inject`：它只服务于"用令牌访问私有仓库"，
 * 没有它公开仓库照样能备份（插件规范 第五节第 2 条）。
 */
function credentialsOf(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
}

function requireService(ctx) {
  const credentials = credentialsOf(ctx)
  if (!credentials) {
    throw new Error('git-backup: 宿主没有 credentials 服务，无法管理令牌（本插件需要它来存 git 令牌）')
  }
  return credentials
}

/**
 * 读令牌。没设置过返回 undefined；**凭据服务本身不存在时也返回 undefined**（走匿名路径）。
 * 这是"软依赖"该有的语义：读不到就当没有，而不是把整个备份挡下来。
 * @param {object} ctx 宿主上下文
 * @param {string} repoUrl
 * @returns {Promise<string|undefined>}
 */
export async function readToken(ctx, repoUrl) {
  const credentials = credentialsOf(ctx)
  if (!credentials) return undefined
  const record = await credentials.readRecord(credentialKeyOf(repoUrl))
  if (!record) return undefined
  if (record.kind === 'api-key' && typeof record.key === 'string' && record.key.length) return record.key
  // 不是我们写的记录（例如 grant）：当成"没有可用令牌"，但不要静默——返回 undefined 让调用方走匿名路径
  return undefined
}

/**
 * 写令牌。空字符串一律拒绝——"空"应当表达为清除，免得存进去一个空值。
 * @param {object} ctx
 * @param {string} repoUrl
 * @param {string} token
 */
export async function writeToken(ctx, repoUrl, token) {
  const credentials = requireService(ctx)
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('git-backup: 令牌不能为空；要清除请用清除操作')
  }
  await credentials.modifyRecord(credentialKeyOf(repoUrl), () => ({
    kind: 'api-key',
    key: token.trim(),
  }))
}

/**
 * 清除令牌。
 * @param {object} ctx
 * @param {string} repoUrl
 */
export async function clearToken(ctx, repoUrl) {
  const credentials = requireService(ctx)
  await credentials.deleteRecord(credentialKeyOf(repoUrl))
}

/**
 * 描述令牌状态（**不含令牌本身**，界面与工具输出只准用这个）。
 * @param {object} ctx
 * @param {string} repoUrl
 * @returns {Promise<{ id: string, key: string, configured: boolean, writable: boolean, unavailable?: boolean, error?: string }>}
 */
export async function describeToken(ctx, repoUrl) {
  const id = repoId(repoUrl)
  const key = credentialKeyOf(repoUrl)
  const credentials = credentialsOf(ctx)
  if (!credentials) return { id, key, configured: false, writable: false, unavailable: true }
  try {
    const info = await credentials.describeRecord(key)
    return { id, key, configured: info?.configured === true, writable: info?.writable === true }
  } catch (error) {
    return { id, key, configured: false, writable: false, error: String(error?.message ?? error) }
  }
}
