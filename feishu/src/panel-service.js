/**
 * Host side of the 「飞书」 tab: the typert remote service `feishu`.
 *
 * Contract (must match `client.js` REMOTE one for one: same methods, same named
 * parameters, same order -- `client.js` fails as "the tab renders and every button
 * does nothing" when these drift):
 *
 *   status()                                     -> {configured,login,name,expiresAt,target,docsCount,error}
 *   authUrl()                                    -> {url,redirect}
 *   authPoll()                                   -> {pending,ok,login,error}
 *   search(q,count)                              -> {items,count}
 *   list(folderToken,pageToken)                  -> {items,nextPageToken}
 *   getDoc(id,type)                              -> {id,title,body,format,updatedAt,url}
 *   saveDoc(id,title,body,folderToken)           -> {id,url,created}
 *
 * Rules kept from the rest of the plugin:
 *  - bare values returned, failures thrown (the gateway wraps both) - except
 *    `status()`, which answers "not configured" instead of failing;
 *  - no request is sent while nothing is configured;
 *  - a user token never appears in a return value, an error message or a log;
 *  - the OAuth callback listener is **temporary**: it closes on the first code or
 *    after 180 s, and a second `authUrl()` closes the previous one first.
 */

import http from 'node:http'

import { createApi } from './api.js'
import {
  CALLBACK_HOST, CALLBACK_PATH, buildAuthorizeUrl, exchangeCode,
  checkSession, getAccessToken, readSession, redirectUri, writeSession,
} from './auth.js'
import { createHttp, describeError } from './http.js'
import {
  cacheStatus, clearCache as clearCacheEntries, normalizeTtlMinutes, readCacheEntry,
  writeCacheEntry, } from './cache.js'
import { parseWithSource } from './markdown.js'
import { markIndexDirty } from './index-store.js'
import { createPanelActions } from './panel-actions.js'
import { readSettingsSurface, writeSettingsSurface } from './settings-surface.js'
import {
  appendSweepLog, isSweepDue, normalizeKeepVersions, normalizeRetentionDays, readFolders, readSweepState, rememberFolder, snapshotVersion, sweepVersions as sweepVersionFiles, writeSweepState,
} from './versions.js'
import {
  APP_SECRET_CREDENTIAL_KEY, DEFAULT_SEARCH_COUNT, MAX_SEARCH_COUNT, readSettings,
  resolveDshHome, } from './settings.js'
/**
 * Wire order matters: `panelInvocations()` on the host side walks this array.
 * `getDoc` gained a third argument (`refresh`)、`clearCache` 与 `preview` 是后面加的：
 * 页签是"带本地缓存的阅读器"，所以「强制刷新」「清缓存」都要能过线；而「实时」模式编辑
 * 单个块后要立刻看到渲染结果，就需要一次不落库的 `preview(text)`。
 */
export const PANEL_METHODS = Object.freeze([
  'status', 'authUrl', 'authPoll', 'search',
  'list', 'getDoc', 'saveDoc', 'deleteDoc',
  'clearCache', 'preview', 'getSettings', 'updateSettings', 'createFolder', 'renameDoc', 'moveDoc', 'localSearch', 'getImages', ])
export const PANEL_PARAMETERS = Object.freeze({
  status: Object.freeze([]), authUrl: Object.freeze([]), authPoll: Object.freeze([]), search: Object.freeze(['q', 'count']),
  list: Object.freeze(['folderToken', 'pageToken']), getDoc: Object.freeze(['id', 'type', 'refresh']), saveDoc: Object.freeze(['id', 'title', 'body', 'folderToken']), deleteDoc: Object.freeze(['id', 'type']),
  clearCache: Object.freeze(['scope']), preview: Object.freeze(['text']),
  getSettings: Object.freeze([]), updateSettings: Object.freeze(['patch']),
  createFolder: Object.freeze(['name', 'folderToken']), renameDoc: Object.freeze(['id', 'name', 'docType']),
  moveDoc: Object.freeze(['id', 'folderToken', 'docType']), localSearch: Object.freeze(['q', 'limit']),
  deleteFolder: Object.freeze(['id']), renameFolder: Object.freeze(['id', 'name', 'parentToken']), syncLocal: Object.freeze([]), getImages: Object.freeze(['id']), })
/** How long an authorize attempt stays open before the listener gives up. */
const AUTH_WINDOW_MS = 180_000
function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}
/** `''`/`null` become `null`: the client renders "unknown" instead of a blank. */
function nullableText(value) {
  const out = text(value)
  return out === null ? null : out
}
function makeError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}
/**
 * Read the app secret from the host credential service.
 *
 * The service is reached as `ctx.get('credentials')` and read with
 * **`readRecord(key)`** - the host's only read method, and exactly what
 * `plugins/git-backup/src/token.js:67` and `plugins/github/src/settings.js:270`
 * call. It is a soft dependency: a host without it still loads the plugin, it
 * just cannot refresh or re-authorize, so we report that instead of throwing.
 *
 * @returns {Promise<{ secret: string, available: boolean, error: string|null }>}
 */
async function appSecretState(ctx) {
  const noService = { secret: '', available: false, error: '宿主没有 credentials 服务' }
  if (!ctx || typeof ctx.get !== 'function') return noService
  let service
  try {
    service = ctx.get('credentials')
  } catch {
    return noService
  }
  if (!service || typeof service.readRecord !== 'function') return noService
  try {
    const record = await service.readRecord(APP_SECRET_CREDENTIAL_KEY)
    // The host's api-key record carries the value in `key`; `secret`/`value` are
    // tolerated only so an older record stays readable.
    const value = record && typeof record === 'object'
      ? (record.key ?? record.value ?? record.secret)
      : record
    const secret = text(value)
    return secret
      ? { secret, available: true, error: null }
      : { secret: '', available: false, error: `凭据服务里没有 ${APP_SECRET_CREDENTIAL_KEY}` }
  } catch (error) {
    // "Not found" and "unreadable" look alike here: one line, never a throw.
    return { secret: '', available: false, error: `读 appSecret 失败：${error?.message ?? error}` }
  }
}
/** The secret alone, for the token supplier (`''` when unavailable). */
async function readAppSecret(ctx) {
  return (await appSecretState(ctx)).secret
}
/**
 * @param {{ ctx?: object, dshHome?: string, configDefaults?: object, fetchImpl?: Function }} [options]
 */
export function createPanelService(options = {}) {
  const { ctx } = options
  const dshHome = options.dshHome || resolveDshHome(); const fetchImpl = options.fetchImpl || globalThis.fetch
  /** One transport + api per service instance; the token is fetched per request. */
  let cached = null
  /** The single in-flight (or just-finished) authorize attempt. */
  let attempt = null

  async function currentSettings() {
    return readSettings(dshHome)
  }

  async function build() {
    if (cached) return cached
    const settings = await currentSettings(); const appSecret = await readAppSecret(ctx)
    const httpClient = createHttp({
      getToken: async () => {
        const { accessToken } = await getAccessToken({ dshHome, appSecret, fetchImpl })
        return accessToken
      }, fetchImpl, intervalMs: settings.requestIntervalMs, })
    cached = {
      settings, appSecret, http: httpClient, api: createApi({ http: httpClient }),
    }
    return cached
  }

  /** Drop the cached transport so the next call re-reads settings and tokens. */
  function reset() {
    cached = null
  }

  /** `GET /authen/v1/user_info` - the only place a display name comes from. */
  async function userInfo() {
    const { http: httpClient } = await build()
    const payload = await httpClient.request('GET', '/authen/v1/user_info')
    const data = payload && typeof payload.data === 'object' && payload.data !== null
      ? payload.data
      : payload
    return {
      login: nullableText(data?.user_id) ?? nullableText(data?.open_id), name: nullableText(data?.name) ?? nullableText(data?.en_name), }
  }

  function targetOf(settings) {
    const folderToken = text(settings.targetFolderToken)
    return folderToken ? { folderToken, name: null } : null
  }

  async function status() {
    const settings = await currentSettings()
    const session = await readSession(dshHome).catch(() => null)
    // One rule for "configured" (same as tools.js): a session is what makes the
    // tab usable. A missing appSecret only stops refresh / re-authorize, so it is
    // reported as a note - never as "not configured".
    const hasSession = Boolean(session && (session.accessToken || session.refreshToken))
    const configured = Boolean(settings.appId && hasSession)
    const secret = await appSecretState(ctx)
    const out = {
      configured, reauthRequired: false, login: null, name: null, expiresAt: session && Number(session.expiresAt) ? Number(session.expiresAt) : null,
      target: targetOf(settings), docsCount: null, error: null, }
    if (!settings.appId) { out.error = '还没有填 appId：在设置里填入飞书自建应用的 App ID 后重新授权'; return out }
    if (!hasSession) { out.error = '还没有授权：点「去授权」在浏览器里登录一次'; return out }
    const notes = []
    if (!secret.secret) notes.push(`${secret.error ?? `凭据服务里没有 ${APP_SECRET_CREDENTIAL_KEY}`}——令牌过期后要重新授权`)
    // Validate/refresh the session first; a dead refresh token must surface as "re-authorize" (2026-12-22 oauth-20037).
    const check = await checkSession({ dshHome, appSecret: secret.secret, fetchImpl })
    if (check.reauthRequired) return { ...out, configured: false, reauthRequired: true, error: describeError(check.error) }
    if (check.ok) out.expiresAt = check.expiresAt || out.expiresAt; else notes.push(describeError(check.error))
    try {
      const me = await userInfo()
      out.login = me.login
      out.name = me.name
    } catch (failure) {
      // A configured-but-failing account is still "configured": report the reason
      // as one line instead of turning the page into an error state.
      notes.push(describeError(failure))
    }
    try {
      const fresh = await currentSettings()
      const one = await (await build()).api.listFiles({
        folderToken: text(fresh.targetFolderToken) || undefined, pageSize: 50, })
      out.docsCount = Array.isArray(one.files) ? one.files.length : null
    } catch {
      out.docsCount = null
    }
    out.error = notes.length ? notes.join('；') : null
    return out
  }

  function closeAttempt() {
    if (attempt && attempt.server) {
      try {
        attempt.server.close()
      } catch {
        // Already closed - nothing to do.
      }
      if (attempt.timer) clearTimeout(attempt.timer)
    }
    if (attempt) attempt.closed = true
  }

  /**
   * Start a one-shot OAuth attempt and hand back the URL to open.
   *
   * The listener binds 127.0.0.1 only, answers exactly one callback, and always
   * shuts itself down (code received, error received, or 180 s). Starting a new
   * attempt closes the previous listener so no port is ever leaked.
   */
  async function authUrl() {
    const settings = await currentSettings()
    const appSecret = await readAppSecret(ctx)
    if (!appSecret) {
      throw makeError('not-configured', `飞书：凭据服务里还没有 appSecret（键 ${APP_SECRET_CREDENTIAL_KEY}）—— 填上后再授权`)
    }
    if (!settings.appId) {
      throw makeError('not-configured', '飞书：还没有填 appId —— 先在设置里填上自建应用的 App ID')
    }
    closeAttempt()

    const port = Number(settings.redirectPort) || 8765
    const redirect = redirectUri(port)
    const state = `dsh${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    const url = buildAuthorizeUrl({
      appId: settings.appId, redirectUri: redirect, state, scopes: settings.scopes,
    })

    const record = { pending: true, ok: false, login: null, error: null, server: null, timer: null, closed: false }
    attempt = record

    const server = http.createServer((req, res) => {
      let parsed
      try {
        parsed = new URL(req.url, `http://${CALLBACK_HOST}:${port}`)
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('bad request')
        return
      }
      if (parsed.pathname !== CALLBACK_PATH) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<h3>授权回调已收到，可以关掉这一页回到 DSH</h3>')
      void finishAuth(record, parsed)
    })

    record.server = server
    server.unref?.()
    await new Promise((resolve, reject) => {
      server.once('error', (error) => {
        record.pending = false
        record.error = `飞书：本地回调端口 ${port} 起不来（${error?.code ?? 'unknown'}）—— 换一个端口再试`
        reject(makeError('callback-listen-failed', record.error))
      })
      server.listen(port, CALLBACK_HOST, resolve)
    })
    record.timer = setTimeout(() => {
      if (record.pending) {
        record.pending = false
        record.error = record.error || `飞书：${Math.round(AUTH_WINDOW_MS / 1000)} 秒内没有收到授权回调，请再点一次「去授权」`
      }
      closeAttempt()
    }, AUTH_WINDOW_MS)
    record.timer.unref?.()

    return { url, redirect }
  }

  /** Exchange the code, persist the session, and record the outcome for authPoll(). */
  async function finishAuth(record, parsed) {
    const code = parsed.searchParams.get('code')
    const failure = parsed.searchParams.get('error')
    if (!code) {
      record.pending = false
      record.error = failure
        ? `飞书返回了授权错误：${failure}`
        : '授权回调里没有 code —— 请重新点一次「去授权」'
      closeAttempt()
      return
    }
    try {
      const settings = await currentSettings()
      const appSecret = await readAppSecret(ctx)
      const result = await exchangeCode({
        appId: settings.appId, appSecret, code, redirectUri: redirectUri(Number(settings.redirectPort) || 8765),
        fetchImpl, })
      await writeSession(dshHome, {
        accessToken: result.accessToken, refreshToken: result.refreshToken, expiresAt: result.expiresAt, scope: result.scope,
        updatedAt: Date.now(), })
      reset()
      record.pending = false
      record.ok = true
      try {
        const me = await userInfo()
        record.login = me.login
      } catch {
        record.login = null
      }
    } catch (cause) {
      record.pending = false
      record.ok = false
      record.error = describeError(cause)
    } finally {
      closeAttempt()
    }
  }

  async function authPoll() {
    const settings = await currentSettings()
    if (!attempt) {
      const session = await readSession(dshHome).catch(() => null)
      return {
        pending: false, ok: Boolean(settings.appId && session && (session.accessToken || session.refreshToken)), login: null, error: null,
      }
    }
    return {
      pending: Boolean(attempt.pending), ok: Boolean(attempt.ok), login: attempt.login ?? null, error: attempt.error ?? null,
    }
  }

  async function search(q, count) {
    const settings = await currentSettings()
    const wanted = Number.isFinite(Number(count)) && Number(count) > 0
      ? Math.min(Math.trunc(Number(count)), MAX_SEARCH_COUNT)
      : (Number(settings.searchCount) > 0
          ? Math.min(Math.trunc(Number(settings.searchCount)), MAX_SEARCH_COUNT)
          : DEFAULT_SEARCH_COUNT)
    const { api } = await build()
    const items = await api.search({ q: q === undefined || q === null ? '' : String(q), count: wanted })
    return { items, count: items.length }
  }

  /**
   * One folder for the tab.
   *
   * The tab is a **simple notebook**, deliberately narrower than Feishu: it shows folders and
   * `docx` notes only. Sheets / bitables / wikis / uploads are still fully reachable — by the
   * AI through the tools, not by a human through this list — so the sidebar stays as calm as
   * 有道云 rather than becoming a drive explorer. `hidden` reports what was left out, honestly.
   */
  async function list(folderToken, pageToken) {
    const { api } = await build()
    const result = await api.listFiles({
      folderToken: text(folderToken) || undefined, pageToken: text(pageToken) || undefined, })
    const all = (Array.isArray(result.files) ? result.files : []).map((file) => ({
      id: file.token ?? null, title: file.name ?? null, type: file.type ?? null, url: file.url ?? null,
      updatedAt: file.updatedAt ?? null, }))
    const items = all.filter((item) => item.type === 'folder' || item.type === 'docx')
    return {
      items, hidden: all.length - items.length, nextPageToken: result.nextPageToken ?? null, hasMore: result.hasMore ?? null,
    }
  }

  /**
   * Read one document for the panel.
   *
   * Cache-first: a body younger than `cacheTtlMinutes` is served from disk with
   * `cached: true` (the panel says how old it is); `refresh === true` forces a re-fetch.
   * The body is parsed into blocks on this side, because the client half can only
   * `require('react')` and has a line budget.
   */
  async function getDoc(id, type, refresh) {
    const docId = text(id)
    if (!docId) throw makeError('id-required', '飞书：getDoc 需要一个文档 id')
    const docType = text(type) || 'docx'
    const settingsNow = await readSettings(dshHome)
    const ttlMinutes = normalizeTtlMinutes(settingsNow.cacheTtlMinutes)
    const now = Date.now()

    if (refresh !== true) {
      const hit = await readCacheEntry(dshHome, docId)
      if (hit && hit.fetchedAt && now - hit.fetchedAt <= ttlMinutes * 60_000) {
        return {
          id: docId, title: hit.title || docId, body: hit.content, blocks: parseWithSource(hit.content),
          format: 'markdown', updatedAt: null, url: null, cached: true,
          fetchedAt: hit.fetchedAt, ttlMinutes, }
      }
    }

    const { api } = await build()
    const { content } = await api.readDoc({ id: docId, docType })
    let title = null
    let url = null
    const updatedAt = null
    try {
      const meta = await api.resolveDoc({ token: docId, docType })
      title = nullableText(meta.title)
      url = nullableText(meta.url)
    } catch {
      // Metadata is a nicety: a document whose metas are unavailable is still readable.
    }
    const body = content ?? ''
    await writeCacheEntry(dshHome, docId, { title: title ?? docId, content: body, now })
    return {
      id: docId, title: title ?? docId, body, blocks: parseWithSource(body),
      format: 'markdown', updatedAt, url, cached: false,
      fetchedAt: now, ttlMinutes, }
  }

  /**
   * Parse a draft body **without storing anything** — the 「实时」 editor's per-edit preview.
   *
   * It exists so the tab can re-render a note the instant a block is edited. Nothing here
   * touches Feishu or the cache: `saveDoc` is still the only write path.
   */
  async function preview(text) {
    const body = typeof text === 'string' ? text : ''
    return { blocks: parseWithSource(body), chars: body.length }
  }

  /** Drop cached bodies (`scope: 'all' | 'stale'`); returns what was removed. */
  async function clearCache(scope) {
    const settingsNow = await readSettings(dshHome)
    const ttlMinutes = normalizeTtlMinutes(settingsNow.cacheTtlMinutes)
    const result = scope === 'all'
      ? await clearCacheEntries(dshHome, {})
      : await clearCacheEntries(dshHome, { olderThanMs: ttlMinutes * 60_000 })
    const status = await cacheStatus(dshHome, ttlMinutes)
    return { ...result, ...status }
  }

  /**
   * Human-clicked save (the tab is a person, not the model - same split as the
   * other note plugin): empty `id` creates, a non-empty `id` appends.
   */
  async function saveDoc(id, title, body, folderToken) {
    const { api } = await build()
    const docId = text(id)
    const content = body === undefined || body === null ? '' : String(body)
    if (!docId) {
      const name = text(title)
      if (!name) throw makeError('title-required', '飞书：新建文档需要一个标题')
      const created = await api.createDoc({ title: name, folderToken: text(folderToken) || undefined })
      if (content) await api.appendText({ id: created.documentId, text: content })
      return { id: created.documentId, url: created.url ?? null, created: true }
    }
    // 保存 = 让飞书上的文档变成你眼前这一份：整篇替换，而不是再追加一份。
    // 覆盖前先留一份「旧版」快照（保留最近 N 份，默认 3），失败也照样保存，不挡人。
    const settingsNow = await readSettings(dshHome)
    const keep = normalizeKeepVersions(settingsNow.backupVersions)
    let backup = null
    try {
      const before = await api.readBlocks({ id: docId })
      const oldText = (before?.items ?? [])
        .filter((block) => String(block.parentId) === docId && typeof block.text === 'string' && block.text !== '')
        .map((block) => block.text)
        .join('\n')
      if (oldText.trim()) {
        const where = text(folderToken) || ''
        await rememberFolder(dshHome, where).catch(() => {})
        backup = await snapshotVersion({
          api, text: oldText, title: text(title) || docId, folderToken: where, keep, retentionDays: normalizeRetentionDays(settingsNow.backupRetentionDays),
        })
      }
    } catch {
      backup = null
    }
    const replaced = await api.replaceDoc({ id: docId, text: content })
    // 自己刚写完：顺手把这条笔记的本地副本更新掉，不等定时同步。
    try {
      const { syncOneDocument } = await import('./local-sync.js')
      await syncOneDocument({ api, dshHome, id: docId })
    } catch { /* 本地副本失败不影响云端保存 */ }
    await markIndexDirty(dshHome).catch(() => {})
    return {
      id: docId, url: null, created: false, updated: true, replacedBlocks: replaced.replacedBlocks ?? 0, backupId: backup?.backupId ?? '', backupPruned: backup?.pruned ?? 0, }
  }

  /**
   * Human-clicked delete from the tab (moves the document to the Feishu trash).
   * Same shape as the tool: the host returns no task id for docx, so the caller must
   * re-read to confirm (`readDoc` then answers 1770003 resource deleted).
   */
  async function deleteDoc(id, type) {
    const docId = text(id)
    if (!docId) throw makeError('id-required', '飞书：删除需要一个文档 id')
    const { api } = await build()
    const docType = text(type) || 'docx'
    const result = await api.deleteDoc({ id: docId, docType })
    return { id: docId, type: docType, taskId: result?.taskId ?? '', deleted: true }
  }

  /**
   * Pull the cloud notes into the local mirror, then rebuild the local views.
   *
   * Called by the host timer (every 5 minutes; the real interval is `localSyncMinutes`, default
   * 10, 0 = manual only) and by `feishu_sync_local`. Feishu cannot push to a desktop machine, so
   * this pull is what "staying in sync" means here.
   */
  async function syncLocal(force) {
    const settingsNow = await readSettings(dshHome)
    const minutes = Number(settingsNow.localSyncMinutes)
    const { isSyncDue, readSyncState, syncLocalNotes, readLocalBodies } = await import('./local-sync.js')
    const state = await readSyncState(dshHome)
    if (!isSyncDue({ lastAt: state.lastAt, minutes, force: force === true })) {
      return { ran: false, reason: minutes > 0 ? 'not-due' : 'disabled', lastAt: state.lastAt }
    }
    const { api } = await build()
    const result = await syncLocalNotes({
      api,
      dshHome,
      rootToken: text(settingsNow.targetFolderToken) || '',
      force: force === true,
    })
    const { refreshIndex } = await import('./tools-index.js')
    const bodies = await readLocalBodies(dshHome)
    await refreshIndex({ api, dshHome }, { bodies })
    return { ran: true, ...result }
  }

  /**
   * Background retention sweep for the 旧版 snapshots.
   *
   * The host timer calls this every 30 minutes; it only does real work when
   * `versionSweepHours` has passed since the last run (`0` turns it off). That way "3 份"
   * cannot survive forever just because you stopped saving, and a frequently-called timer
   * costs nothing.
   */
  async function sweepVersions(force) {
    const settingsNow = await readSettings(dshHome)
    const hours = Number(settingsNow.versionSweepHours)
    const now = Date.now()
    const state = await readSweepState(dshHome)
    if (!isSweepDue({ lastAt: state.lastAt, hours, now, force: force === true })) {
      return { ran: false, reason: hours > 0 ? 'not-due' : 'disabled', lastAt: state.lastAt }
    }
    const folders = await readFolders(dshHome)
    const target = text(settingsNow.targetFolderToken)
    if (target && !folders.includes(target)) folders.push(target)
    if (!folders.length) {
      await writeSweepState(dshHome, { lastAt: now })
      await appendSweepLog(dshHome, 'sweep: no folders registered yet (nothing to scan)')
      return { ran: true, folders: 0, deleted: 0, expired: 0, overCount: 0 }
    }
    const { api } = await build()
    const result = await sweepVersionFiles({
      api, folders,
      keep: normalizeKeepVersions(settingsNow.backupVersions), retentionDays: normalizeRetentionDays(settingsNow.backupRetentionDays),
      now, })
    await writeSweepState(dshHome, { lastAt: now, folders: result.folders, deleted: result.deleted })
    await appendSweepLog(dshHome, `sweep: folders=${result.folders} deleted=${result.deleted} (age=${result.expired}, count=${result.overCount})`)
    return { ran: true, ...result }
  }
  /** The settings section reads/writes through here (numbers only, whitelisted). */
  /** 日常操作（新建笔记本 / 重命名 / 移动 / 本地搜索）不经过 AI，也不需要 session。 */
  const actions = createPanelActions({ getApi: async () => (await build()).api, dshHome })
  async function getSettings() { return await readSettingsSurface(dshHome) }
  async function updateSettings(patch) { return await writeSettingsSurface(dshHome, patch) }
  return {
    status, authUrl, authPoll, search, list, getDoc, saveDoc, deleteDoc, clearCache, preview, sweepVersions, syncLocal,
    createFolder: actions.createFolder, renameDoc: actions.renameDoc, moveDoc: actions.moveDoc, localSearch: actions.localSearch,
    deleteFolder: actions.deleteFolder, renameFolder: actions.renameFolder, getImages: actions.getImages, getSettings, updateSettings,
  }
}

/**
 * Bind a hand-written panel service to the Typert Remote gateway.
 *
 * DSH 0.2.x requires the receiver to carry a `typertRemote` binding whose `service`
 * is that very object; a plain object handed to `ctx.reflect.provide()` fails every
 * call with `gateway/binding-invalid` **before** the method runs (the tab renders and
 * nothing happens). Semantics match the host's `bindTypertRemote()`; the five lines
 * are repeated per plugin on purpose instead of importing host internals.
 */
export function bindPanelService(service, namespace = 'feishu') {
  if (!service || typeof service !== 'object') {
    throw new TypeError('bindPanelService: service must be an object')
  }
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: namespace, namespace }), enumerable: false, writable: false, configurable: false,
  })
  return service
}
