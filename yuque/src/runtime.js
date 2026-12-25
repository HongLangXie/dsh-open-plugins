/**
 * Resolve everything one tool call needs: merged settings + the token + an API
 * facade bound to both.
 *
 * The token enters this object and stops here. Nothing below returns it; tools
 * and the panel report `configured: true` instead (see docs/设计/yuque.md,
 * "令牌的三条不").
 */
import { createApi } from './api.js'
import {
  checkConfigured, mergeConfig, readSettingsFile, readToken, resolveDshHome,
} from './settings.js'

/**
 * @param {object} ctx cordis host context (`credentials` is a soft dependency)
 * @param {object} [config] profile config, the default layer
 * @param {typeof fetch} [fetchImpl] injected in tests
 * @param {string} [dshHome] injected in tests; resolved from env otherwise
 */
export async function buildRuntime(ctx, config, fetchImpl, dshHome = resolveDshHome()) {
  const settings = mergeConfig(await readSettingsFile(dshHome), config)
  const record = await readToken(ctx)
  const readiness = checkConfigured(record)
  const api = createApi({
    token: record.token,
    timeoutMs: settings.timeoutMs,
    requestIntervalMs: settings.requestIntervalMs,
    fetchImpl,
  })
  return { dshHome, settings, record, readiness, api }
}

/**
 * Refuse before the network when there is no token: the message says what to
 * paste and where to get it.
 * @param {{ ok: boolean, message: string }} readiness
 * @param {string} what what the caller was trying to do
 */
export function requireReady(readiness, what) {
  if (!readiness.ok) throw new Error(`yuque: ${readiness.message}（配置好之后再${what}）`)
}
