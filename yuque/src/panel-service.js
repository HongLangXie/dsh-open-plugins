/**
 * Host half of the Yuque **notes panel** (a top-level tab next to 「对话」/「Git」,
 * not a settings page - the slot key is still TBD, see docs/设计/yuque.md).
 *
 * Contract (must match `client.js` descriptor for descriptor):
 *   status()                                          -> token flag + who am I + repos
 *   listDocs({ namespace, q, limit, offset })          -> one knowledge base's documents
 *   getDoc({ namespace, id })                          -> full document, ready to edit
 *   saveDoc({ namespace, id, title, body, slug })      -> update, or create when id is empty
 *   deleteDoc({ namespace, id, confirm })              -> delete one document
 *   setToken({ token })                                -> store the personal token
 *
 * Answer shape follows the gateway convention: a method returns the **bare
 * value** and **throws** on failure. The gateway wraps the value into
 * `{ok:true,value}` and a throw into `{ok:false,error:{code,message}}`, and the
 * client's `unwrap()` strips exactly that one layer - building an envelope here
 * as well would put a second, un-stripped `{ok,value}` in front of the page.
 *
 * Token rule: a token travels **page -> the credentials service** and nowhere
 * else. Never written to settings.json, never returned, never logged.
 *
 * readOnly, deliberately: it gates the **model's** write tools, not this panel.
 * Saving a note here is the human's own click; delete still demands `confirm`
 * because it is irreversible. See docs/设计/yuque.md, "两道门只拦模型".
 */
import { MAX_PAGE_SIZE, createApi } from './api.js'
import { YuqueError } from './http.js'
import { redact } from './redact.js'
import {
  PANEL_MAX_BODY_CHARS, mergeConfig, normalizeNamespace,
  readSettingsFile, readToken, requireTokenText, resolveDshHome, writeToken,
} from './settings.js'

/** Marker for "this error already carries the code the page should see". */
const PANEL_ERROR = Symbol('yuque.panelError')

/**
 * @param {string} code stable code the client shows verbatim
 * @param {string} message already human-readable, no credential
 * @returns {Error}
 */
function panelError(code, message) {
  const error = new Error(redact(message))
  error.code = code
  error[PANEL_ERROR] = true
  return error
}

/**
 * Turn any caught error into the one thing the gateway understands: a thrown
 * Error carrying a stable `code`.
 *
 * @param {string} code fallback code (`status-failed` / `save-failed` / ...)
 * @param {unknown} error
 * @returns {Error}
 */
function failure(code, error) {
  if (error && error[PANEL_ERROR] === true) return error
  const message = error instanceof YuqueError
    ? [error.message, error.hint ? `（${error.hint}）` : ''].join('')
    : redact(error?.message ?? error)
  const wrapped = new Error(message)
  wrapped.code = error instanceof YuqueError ? error.code : code
  return wrapped
}

/** Trimmed string, or '' - a form field is never `undefined`. */
function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function requireNamespaceInput(value, fallback = '') {
  const namespace = normalizeNamespace(value) || fallback
  if (!namespace) {
    throw panelError(
      'invalid-namespace',
      '没有可用的 namespace：先在页面里选一个知识库（形如 login/repo-name；列表来自 status 的 repos）',
    )
  }
  return namespace
}

/**
 * @param {object} deps
 * @param {object} deps.ctx cordis host context (credentials is a soft dependency)
 * @param {string} [deps.dshHome] injectable for tests; resolved from env otherwise
 * @param {object} [deps.configDefaults] profile config, the default layer
 * @param {typeof fetch} [deps.fetchImpl] injected in tests
 */
export function createPanelService(deps = {}) {
  const ctx = deps.ctx
  const configDefaults = deps.configDefaults
  const fetchImpl = deps.fetchImpl
  const dshHome = deps.dshHome ?? resolveDshHome()

  async function settingsNow() {
    return mergeConfig(await readSettingsFile(dshHome), configDefaults)
  }

  /** One API facade per call, always bound to the current settings snapshot. */
  function apiFor(settings, token) {
    return createApi({
      token, timeoutMs: settings.timeoutMs, requestIntervalMs: settings.requestIntervalMs, fetchImpl,
    })
  }

  async function status() {
    try {
      const settings = await settingsNow()
      const record = await readToken(ctx)
      if (!record.configured) {
        return {
          tokenConfigured: false, loggedIn: false, login: null, name: null,
          defaultNamespace: settings.defaultNamespace, repos: [], readOnly: settings.readOnly !== false,
        }
      }
      const api = apiFor(settings, record.token)
      let loggedIn = false
      let login = null
      let name = null
      let repos = []
      try {
        const me = await api.whoami()
        login = me.login || null
        name = me.name || null
        loggedIn = true
        // One bounded page: the tab needs a picker, not an export of everything.
        const list = await api.listRepos({ login: me.login, limit: 50 })
        repos = list.map((repo) => ({ namespace: repo.namespace, name: repo.name, docCount: repo.docCount }))
      } catch {
        // A bad or rate-limited token must not brick the tab: report it as
        // "not logged in" and let setToken fix it.
        loggedIn = false
        repos = []
      }
      return {
        tokenConfigured: true, loggedIn, login, name,
        defaultNamespace: settings.defaultNamespace, repos, readOnly: settings.readOnly !== false,
      }
    } catch (error) {
      throw failure('status-failed', error)
    }
  }

  /**
   * List one knowledge base's documents. `q` filters on the title locally (the
   * list endpoint has no query parameter), walking at most a bounded number of
   * pages so a filter never turns into a request storm.
   */
  async function listDocs(args) {
    try {
      const settings = await settingsNow()
      const namespace = requireNamespaceInput(args?.namespace, settings.defaultNamespace)
      const record = await readToken(ctx)
      if (!record.configured) throw panelError('unconfigured', '还没保存语雀令牌：在页面里粘贴一次个人访问令牌')

      const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.round(Number(args?.limit) || 30)))
      const offset = Math.max(0, Math.round(Number(args?.offset) || 0))
      const query = text(args?.q).toLowerCase()
      const hit = (doc) => doc.title.toLowerCase().includes(query) || doc.slug.toLowerCase().includes(query)
      const api = apiFor(settings, record.token)

      if (!query) {
        const items = await api.listDocs({ namespace, offset, limit })
        return { items, total: items.length, namespace }
      }

      const pageSize = MAX_PAGE_SIZE
      const seen = []
      let cursor = offset
      for (let page = 0; page < 3; page += 1) {
        const nodes = await api.listDocs({ namespace, offset: cursor, limit: pageSize })
        seen.push(...nodes)
        if (nodes.length < pageSize) break
        if (seen.filter(hit).length >= limit) break
        cursor += nodes.length
      }
      const items = seen.filter(hit).slice(0, limit)
      return { items, total: items.length, namespace }
    } catch (error) {
      throw failure('list-failed', error)
    }
  }

  /** Full body, **not** truncated: a truncated body saved back would lose the tail. */
  async function getDoc(args) {
    try {
      const settings = await settingsNow()
      const namespace = requireNamespaceInput(args?.namespace, settings.defaultNamespace)
      const id = text(args?.id)
      if (!id) throw panelError('invalid-argument', '刷新一篇文档需要 id（列表里那一篇的 id 或 slug）')
      const record = await readToken(ctx)
      if (!record.configured) throw panelError('unconfigured', '还没保存语雀令牌：在页面里粘贴一次个人访问令牌')

      const api = apiFor(settings, record.token)
      const doc = await api.getDoc({ namespace, idOrSlug: id })
      if (doc.body.length > PANEL_MAX_BODY_CHARS) {
        throw panelError(
          'doc-too-large',
          `这篇文档太长（${doc.body.length} 字符），界面一次加载不下（上限 ${PANEL_MAX_BODY_CHARS}）。`
          + '用 yuque_doc_get 分段读，或用 yuque_doc_update 只改需要的部分。',
        )
      }
      return {
        id: doc.id, slug: doc.slug, title: doc.title, body: doc.body,
        updatedAt: doc.updatedAt, wordCount: doc.wordCount, format: 'markdown',
      }
    } catch (error) {
      throw failure('doc-failed', error)
    }
  }

  /**
   * Save: `id` empty means **create**, otherwise update the given fields only.
   * The answer's `created` flag is what the page uses to switch from "new note"
   * to "editing an existing note".
   */
  async function saveDoc(args) {
    try {
      const settings = await settingsNow()
      const namespace = requireNamespaceInput(args?.namespace, settings.defaultNamespace)
      const record = await readToken(ctx)
      if (!record.configured) throw panelError('unconfigured', '还没保存语雀令牌：在页面里粘贴一次个人访问令牌')

      const api = apiFor(settings, record.token)
      const id = text(args?.id)
      const title = typeof args?.title === 'string' ? args.title.trim() : ''
      const body = typeof args?.body === 'string' ? args.body : undefined
      const slug = text(args?.slug)

      if (!id) {
        if (!title) throw panelError('invalid-title', '新建笔记需要有标题')
        const created = await api.createDoc({
          namespace, title, body: body ?? '', slug: slug || undefined,
        })
        return {
          id: created.id, slug: created.slug, title: created.title || title,
          updatedAt: created.updatedAt, created: true,
        }
      }

      const patch = { namespace, id }
      if (title) patch.title = title
      if (body !== undefined) patch.body = body
      if (slug) patch.slug = slug
      if (Object.keys(patch).length === 2) {
        throw panelError('invalid-argument', '这次保存没有任何内容：title / body / slug 至少给一个')
      }
      const updated = await api.updateDoc(patch)
      return {
        id: updated?.id ?? id, slug: updated?.slug ?? slug, title: updated?.title ?? title,
        updatedAt: updated?.updatedAt ?? null, created: false,
      }
    } catch (error) {
      throw failure('save-failed', error)
    }
  }

  /**
   * Delete one document. Irreversible on Yuque's side, so the page must send
   * `confirm: true` after its own second-click; a missing flag never deletes.
   */
  async function deleteDoc(args) {
    try {
      if (args?.confirm !== true) {
        throw panelError('confirm-required', '删除不可恢复：请再点一次确认（confirm: true）')
      }
      const settings = await settingsNow()
      const namespace = requireNamespaceInput(args?.namespace, settings.defaultNamespace)
      const id = text(args?.id)
      if (!id) throw panelError('invalid-argument', '删除一篇文档需要 id')
      const record = await readToken(ctx)
      if (!record.configured) throw panelError('unconfigured', '还没保存语雀令牌：在页面里粘贴一次个人访问令牌')

      const api = apiFor(settings, record.token)
      await api.deleteDoc({ namespace, id })
      return { ok: true, id }
    } catch (error) {
      throw failure('delete-failed', error)
    }
  }

  /**
   * Store the personal access token. Verified first (GET /user), so a wrong
   * token is refused **without** replacing a working one. A network failure
   * says nothing about the token, so it is stored and `login` comes back null;
   * the page can tell the user it was not verified.
   */
  async function setToken(args) {
    try {
      const token = requireTokenText(args?.token)
      const settings = await settingsNow()
      const probe = createApi({
        token, timeoutMs: settings.timeoutMs, requestIntervalMs: 0, fetchImpl,
      })
      let login = null
      try {
        const me = await probe.whoami()
        login = me.login || null
      } catch (error) {
        const code = error instanceof YuqueError ? error.code : 'unknown'
        if (code === 'http-401') {
          throw panelError(
            'invalid-token',
            '这个令牌语雀不认（HTTP 401）：去语雀网页 设置 → 令牌 重新生成一个，再粘贴一次（没有保存）。',
          )
        }
        if (code !== 'network' && code !== 'timeout') throw error
        // Fall through: store an unverified token rather than refusing outright.
      }
      await writeToken(ctx, token)
      return { ok: true, login }
    } catch (error) {
      throw failure('token-failed', error)
    }
  }

  return { status, listDocs, getDoc, saveDoc, deleteDoc, setToken }
}

/** Invocation names, in wire order. */
export const PANEL_METHODS = Object.freeze([
  'status', 'listDocs', 'getDoc', 'saveDoc', 'deleteDoc', 'setToken',
])

/** Parameter names per method - the one place to keep both halves honest. */
export const PANEL_PARAMETERS = Object.freeze({
  status: [],
  listDocs: ['namespace', 'q', 'limit', 'offset'],
  getDoc: ['namespace', 'id'],
  saveDoc: ['namespace', 'id', 'title', 'body', 'slug'],
  deleteDoc: ['namespace', 'id', 'confirm'],
  setToken: ['token'],
})
