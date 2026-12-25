/**
 * Runtime assembly for the feishu tools: settings, the app secret from the host
 * credentials store, a lazy token supplier, the HTTP transport and the api facade.
 *
 * Extracted from `tools.js` so both the read tools and `tools-write.js` can build the
 * same runtime without importing each other (no cycle), and to keep each file under the
 * 600-line ceiling (repo rule `README.md` 1.3 第 3 条).
 *
 * Building this does **not** touch the network — the first request happens on the first
 * `api.*` call.
 */
import { APP_SECRET_CREDENTIAL_KEY, readSettings, resolveDshHome } from './settings.js'
import { getAccessToken } from './auth.js'
import { createHttp } from './http.js'
import { createApi } from './api.js'

/** The credentials service is a soft dependency (plugin spec 5.2). */
export function credentialsOf(ctx) {
  return typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
}

/**
 * The app secret only ever lives in the host credentials store, key
 * `feishu/app-secret` (the settings file refuses secret-looking keys). A host
 * without the credentials service is reported, never thrown.
 */
export async function readAppSecret(ctx) {
  const credentials = credentialsOf(ctx)
  if (!credentials || typeof credentials.readRecord !== 'function') {
    return { secret: '', available: false, error: '宿主没有 credentials 服务，读不到 appSecret' }
  }
  try {
    const record = await credentials.readRecord(APP_SECRET_CREDENTIAL_KEY)
    const secret = typeof record?.key === 'string' ? record.key : ''
    return { secret, available: true, error: secret ? null : '凭据服务里还没有 feishu/app-secret 记录' }
  } catch (error) {
    return { secret: '', available: false, error: `读 appSecret 失败：${error?.message ?? error}` }
  }
}

export async function buildRuntime(ctx, deps = {}) {
  // `deps` normally comes from `index.js` as a plain object, but a cordis context is a
  // Proxy: touching a property it does not inject throws `cannot get property "X"
  // without inject`. Reading `deps.dshHome` inside a try keeps one bad caller from
  // turning every tool call into "飞书接口失败" (the 2026-10-31 real failure).
  let dshHome = ''
  try {
    if (deps && typeof deps.dshHome === 'string') dshHome = deps.dshHome
  } catch {
    dshHome = ''
  }
  if (!dshHome) dshHome = resolveDshHome()
  const settings = await readSettings(dshHome)
  const secret = await readAppSecret(ctx)
  let fetchImpl
  try {
    fetchImpl = deps?.fetchImpl
  } catch {
    fetchImpl = undefined
  }
  const getToken = async () => {
    const { accessToken } = await getAccessToken({ dshHome, appSecret: secret.secret, fetchImpl })
    return accessToken
  }
  const http = createHttp({
    getToken,
    fetchImpl,
    intervalMs: settings.requestIntervalMs,
  })
  return { dshHome, settings, secret, http, api: createApi({ http }) }
}
