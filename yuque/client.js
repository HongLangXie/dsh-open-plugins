/**
 * Client half of the yuque plugin: the 「语雀」 tab on the **main interface**, in the
 * same row as 「对话」/「轨迹」/「Git」 (conversation view slot).
 *
 * Shape (plugin spec, "client half"): a lazy CJS factory on
 * `window.__ModuleLoader__.load`; evaluating the file only registers the factory.
 * No import/export, no JSX, and **only** `require('react')` - the host shell freezes
 * React in place, anything else cannot resolve in the browser and would take the
 * whole Web app down (which is also why all UI lives in this one file).
 *
 * Calls: `ctx.remote.$mount(REMOTE)` -> `ctx.inject(['remote.yuque'])` -> answers are
 * `{ok,value}|{ok:false,error:{code,message}}`, so `unwrap()` strips one layer; both
 * descriptor lists must match the host one for one (`test/panel-contract.test.mjs`).
 * A typed token goes straight to `setToken`, is cleared on success and never echoed.
 */

;(function registerYuqueClient(global) {
  const loader = global && global.__ModuleLoader__
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-plugin-yuque',
    factory: function (require) {
      const exports = {}
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
      // Provided by the host base: neither bundled nor installed.
      const React = require('react')

      const NS = 'yuque'
      const PKG = 'dsh-plugin-yuque'
      /**
       * Slot key of the main-interface tab row, declared by
       * `@deepseek-ai/dsh-client-ui-conversation`'s `conversation.session` entry
       * (`kind:'list'`, `scope:'session'`). `slots.inject(key, cb)` runs `cb`
       * synchronously when the slot is declared and waits otherwise; the disposer
       * belongs to the caller's fiber, so no cleanup of ours (and no extra
       * `ctx.effect`). A **blank** session (`hideChrome = blank`) renders no tab
       * row at all, so the tab is invisible there.
       */
      const VIEW = 'conversation.view'
      const TAB_ID = 'yuque'
      /** Right of 「对话」(0) / 「轨迹」(10) / 「Git」(20). */
      const TAB_ORDER = 30
      /** One page is plenty for a note picker; the host caps it too. */
      const LIST_LIMIT = 200
      const SWITCH_CONFIRM = '有未保存的修改，确定切换？'
      /** 语雀个人令牌页；未登录会 302 到 /login?goto=…，登录后自动回到这里（2026-10-23 实测）。 */
      const TOKEN_URL = 'https://www.yuque.com/settings/tokens'

      // ---------- text (zh is also the fallback) ----------
      const zh = {
        'view.tab': '语雀', 'view.loading': '加载中…', 'view.refresh': '刷新',
        'connect.title': '连接语雀', 'connect.hint': '按钮会打开语雀令牌页；没登录会先跳登录，登录后自动回到这一页。',
        'connect.openToken': '打开语雀令牌页 ↗', 'connect.openFailed': '没能打开浏览器窗口：手动复制下面的地址。',
        'connect.placeholder': '粘贴个人访问令牌', 'connect.save': '保存并验证', 'connect.saving': '验证中…',
        'connect.badToken': '存着的令牌语雀不认（或暂时连不上）：重新粘贴一次',
        'connect.footer': '令牌只进宿主凭据服务：不写进设置文件、不回显、不写日志。',
        'status.line': '{login} · {repo} · {count} 篇', 'status.noLogin': '未登录', 'status.noRepo': '未选知识库',
        'list.namespace': '知识库', 'list.searchPlaceholder': '搜索标题', 'list.search': '搜索',
        'list.empty': '这个知识库还没有文档', 'list.noHit': '没有匹配的文档', 'list.new': '＋ 新建笔记',
        'editor.titlePlaceholder': '笔记标题', 'editor.bodyPlaceholder': '正文（Markdown）',
        'editor.save': '保存', 'editor.create': '创建', 'editor.saving': '保存中…',
        'editor.delete': '删除', 'editor.deleteArmed': '再点确认删除',
        'editor.updated': '更新于 {time}', 'editor.never': '还没保存', 'editor.meta': '{count} 字 / {updated}',
        'error.titleRequired': '新建笔记需要一个标题', 'error.noNamespace': '先选一个知识库',
        'error.deleteUnsaved': '这篇还没保存，没有可删的', 'error.tokenEmpty': '先把令牌粘进来',
      }
      const en = {
        'view.tab': 'Yuque', 'view.loading': 'Loading…', 'view.refresh': 'Refresh',
        'connect.title': 'Connect Yuque', 'connect.hint': 'The button opens Yuque\'s token page; sign in first if needed.',
        'connect.openToken': 'Open Yuque token page ↗', 'connect.openFailed': 'Could not open a browser window: copy the address below.',
        'connect.placeholder': 'Paste your personal access token', 'connect.save': 'Save and verify',
        'connect.saving': 'Verifying…',
        'connect.badToken': 'The stored token is not accepted (or Yuque is unreachable): paste a new one',
        'connect.footer': 'The token only goes to the host credentials service: not to settings.json, not echoed, not logged.',
        'status.line': '{login} · {repo} · {count} docs', 'status.noLogin': 'not signed in', 'status.noRepo': 'no knowledge base',
        'list.namespace': 'Knowledge base', 'list.searchPlaceholder': 'Search titles', 'list.search': 'Search',
        'list.empty': 'This knowledge base has no documents yet', 'list.noHit': 'No matching document', 'list.new': '+ New note',
        'editor.titlePlaceholder': 'Note title', 'editor.bodyPlaceholder': 'Body (Markdown)',
        'editor.save': 'Save', 'editor.create': 'Create', 'editor.saving': 'Saving…',
        'editor.delete': 'Delete', 'editor.deleteArmed': 'Click again to delete',
        'editor.updated': 'updated {time}', 'editor.never': 'not saved yet', 'editor.meta': '{count} chars / {updated}',
        'error.titleRequired': 'A new note needs a title', 'error.noNamespace': 'Pick a knowledge base first',
        'error.deleteUnsaved': 'This note was never saved, nothing to delete', 'error.tokenEmpty': 'Paste the token first',
      }

      function interpolate(template, params) {
        if (!params) return template
        return String(template).replace(/\{(\w+)\}/g, function (whole, name) {
          const value = params[name]
          return value === undefined ? whole : String(value)
        })
      }

      /** A missing locale service, a missing key or a throwing translator must never blank the tab. */
      function makeT(bound) {
        return function t(key, params) {
          let text
          try {
            text = typeof bound === 'function' ? bound(key, params) : undefined
          } catch (error) {
            text = undefined
          }
          if (typeof text !== 'string' || text === '' || text === key) text = zh[key] || key
          return interpolate(text, params)
        }
      }
      const fallbackT = makeT(null)

      // ---------- remote descriptors (must equal the host one for one) ----------
      /**
       * The client codec must be **strict** and carry `create()`; the host type
       * fixes its shape word for word. Without `create()` `$mount` fails with
       * "strict codec has no create() factory" and the tab renders with dead
       * buttons. Plain JSON crosses the wire, so this is a pass-through.
       */
      function strictCodec(typeSymbol) {
        return Object.freeze({
          mode: 'strict',
          typeSymbol: typeSymbol,
          create: function () {
            return Object.freeze({ parse: function (value) { return value } })
          },
        })
      }

      const TYPE_SYMBOL = PKG + '#json'

      function descriptor(method, parameters) {
        return Object.freeze({
          id: PKG + '#' + NS + '/' + method,
          service: NS,
          namespace: NS,
          method: method,
          invocation: Object.freeze({ kind: 'direct' }),
          parameters: Object.freeze(parameters.map(function (name) {
            return Object.freeze({ name: name, wire: name, source: 'json', codec: strictCodec(TYPE_SYMBOL) })
          })),
          result: strictCodec(TYPE_SYMBOL),
        })
      }

      /** Host `index.js#panelInvocations` declares the same six, in this order. */
      const REMOTE = Object.freeze({
        package: PKG,
        descriptors: Object.freeze([
          descriptor('status', []),
          descriptor('listDocs', ['namespace', 'q', 'limit', 'offset']),
          descriptor('getDoc', ['namespace', 'id']),
          descriptor('saveDoc', ['namespace', 'id', 'title', 'body', 'slug']),
          descriptor('deleteDoc', ['namespace', 'id', 'confirm']),
          descriptor('setToken', ['token']),
        ]),
      })

      const METHOD_NAMES = REMOTE.descriptors.map(function (item) { return item.method })
      const messageOf = function (error) {
        return error ? String(error.message == null ? error : error.message) : '未知错误'
      }

      /** Strip the gateway's one envelope layer: `{ok:true,value}` -> value. */
      function unwrap(result) {
        if (!result || !result.ok) {
          const err = result && result.error
          throw new Error(err ? (err.code || '?') + '：' + (err.message || '') : '宿主返回了空响应')
        }
        return result.value
      }

      /**
       * A zero-parameter method must be called with **no argument at all**
       * (`status()`): the gateway compares the JS argument count with the
       * descriptor and rejects `status(undefined)` before the host method runs -
       * the page then looks like "the tab is there, the buttons do nothing".
       */
      const NO_ARGUMENT_METHODS = new Set(REMOTE.descriptors
        .filter(function (item) { return item.parameters.length === 0 })
        .map(function (item) { return item.method }))

      function makePanel(holder) {
        function call(fn) {
          return Promise.resolve().then(function () {
            const service = holder.service
            if (!service) {
              throw new Error(holder.note
                ? '宿主半边不可用：' + holder.note
                : '宿主半边尚未提供 remote.' + NS + ' 服务（当前的只读降级模式）')
            }
            return fn(service)
          }).then(unwrap)
        }
        const api = { available: function () { return holder.service !== null } }
        /** Re-render hook: the namespace may arrive after this tab mounted. */
        api.subscribe = function (listener) {
          holder.listeners.add(listener)
          return function () { holder.listeners.delete(listener) }
        }
        for (const method of METHOD_NAMES) {
          api[method] = function (args) {
            return call(function (service) {
              return NO_ARGUMENT_METHODS.has(method) ? service[method]() : service[method](args)
            })
          }
        }
        return api
      }

      // ---------- styles (inline + host CSS variables, never hashed CSS modules) ----------
      const S = {
        // `flex:1 1 auto` + `min-height:0` lets the tab own the pane it is given;
        // never 100vh / height:100% / position:fixed inside the conversation shell.
        root: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 10, padding: '14px 18px', color: 'var(--dsw-alias-label-primary, inherit)', fontSize: 13, lineHeight: 1.55 },
        dim: { opacity: 0.6, fontSize: 12.5 }, errorRow: { padding: '6px 9px', borderRadius: 6, fontSize: 12.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--dsw-alias-state-error-primary, #e5484d)', border: '1px solid var(--dsw-alias-state-error-primary, rgba(229,72,77,.6))' },
        statusRow: { display: 'flex', alignItems: 'center', gap: 10, minHeight: 24 }, statusText: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.85 },
        card: { margin: 'auto', width: '100%', maxWidth: 440, boxSizing: 'border-box', padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 10, border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))', borderRadius: 12, background: 'var(--dsw-alias-bg-base, transparent)' }, cardTitle: { fontSize: 15, fontWeight: 600 },
        cardHint: { opacity: 0.75, fontSize: 12.5 }, cardWarn: { color: 'var(--dsw-alias-state-error-primary, #e5484d)', fontSize: 12.5 },
        // The raw address stays visible so a blocked popup costs a copy, not a hunt.
        cardUrl: { fontSize: 11.5, opacity: 0.6, wordBreak: 'break-all', userSelect: 'all', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }, rowEnd: { display: 'flex', alignItems: 'center', gap: 8 },
        input: { flex: '1 1 auto', minWidth: 0, padding: '6px 9px', fontSize: 13, color: 'inherit', background: 'transparent', borderRadius: 6, outline: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))' }, split: { display: 'flex', gap: 14, flex: '1 1 auto', minHeight: 0, alignItems: 'stretch' },
        side: { flex: '0 0 280px', width: 280, minWidth: 280, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 8 }, sideTop: { display: 'flex', flexDirection: 'column', gap: 6 },
        select: { width: '100%', padding: '5px 8px', fontSize: 12.5, color: 'inherit', borderRadius: 6, background: 'var(--dsw-alias-bg-base, transparent)', outline: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))' }, searchRow: { display: 'flex', gap: 6, alignItems: 'center' },
        list: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))', background: 'var(--dsw-alias-bg-base, transparent)' }, listEmpty: { padding: '10px 9px', opacity: 0.6, fontSize: 12.5 },
        item: { padding: '7px 9px', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 2, borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.14))' }, itemTitle: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13 },
        itemMeta: { opacity: 0.55, fontSize: 11.5 }, main: { flex: '1 1 auto', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 8 },
        titleInput: { width: '100%', boxSizing: 'border-box', padding: '7px 9px', fontSize: 14, fontWeight: 600, color: 'inherit', background: 'transparent', borderRadius: 6, outline: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))' },
        body: { flex: '1 1 auto', minHeight: 180, boxSizing: 'border-box', width: '100%', padding: '9px 10px', fontSize: 13, lineHeight: 1.6, color: 'inherit', resize: 'none', background: 'transparent', borderRadius: 6, outline: 'none', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))' },
        btn: { padding: '5px 12px', fontSize: 12.5, borderRadius: 6, cursor: 'pointer', color: 'inherit', background: 'transparent', font: 'inherit', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))' }, btnSmall: { padding: '4px 9px', fontSize: 12, borderRadius: 5, cursor: 'pointer', color: 'inherit', background: 'transparent', font: 'inherit', flex: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))' },
        newBtn: { padding: '6px 10px', fontSize: 12.5, borderRadius: 6, cursor: 'pointer', color: 'inherit', background: 'transparent', font: 'inherit', border: '1px dashed var(--dsw-alias-border-l2, rgba(127,127,127,.45))' }, footer: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
        meta: { marginLeft: 'auto', opacity: 0.6, fontSize: 12 },
      }
      S.btnPrimary = Object.assign({}, S.btn, { color: 'var(--dsw-alias-state-business-primary, #4d6bfe)', borderColor: 'var(--dsw-alias-state-business-primary, rgba(77,107,254,.7))' })
      S.btnDanger = Object.assign({}, S.btn, { color: 'var(--dsw-alias-state-error-primary, #e5484d)', borderColor: 'var(--dsw-alias-state-error-primary, rgba(229,72,77,.7))' })
      S.itemActive = Object.assign({}, S.item, { background: 'var(--dsw-alias-bg-elevated, rgba(127,127,127,.12))', boxShadow: 'inset 2px 0 0 var(--dsw-alias-state-business-primary, #4d6bfe)' })

      // ---------- pure helpers ----------
      function emptyEditor() {
        return { id: '', slug: '', title: '', body: '', updatedAt: null, dirty: false }
      }

      const pad2 = function (value) { return (value < 10 ? '0' : '') + value }

      function formatTime(value) {
        if (!value) return ''
        const date = new Date(value)
        if (Number.isNaN(date.getTime())) return String(value)
        return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
          + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes())
      }

      /** "字数" = characters that are not whitespace; good enough for a note counter. */
      function countWords(text) {
        return typeof text === 'string' ? text.replace(/\s+/g, '').length : 0
      }

      /** `window.confirm` is fine here: this is our own page, not a host modal API. */
      function confirmDiscard() {
        try {
          if (typeof window !== 'undefined' && window && typeof window.confirm === 'function') {
            return window.confirm(SWITCH_CONFIRM) !== false
          }
        } catch (error) {
          return true
        }
        // No browser confirm (tests / SSR): never trap the user on an unsaved note.
        return true
      }

      // ---------- component ----------
      function YuqueTab(props) {
        // The host hands no `t` to conversation.view entries; `apply()` passes ours
        // through `inject`. `props.t` is only a safety net.
        const t = props.t || fallbackT
        const panel = props.panel
        // Hooks run unconditionally on every render: a conditional hook changes the
        // hook count and takes the whole view down.
        const [view, setView] = React.useState(null)
        const [docs, setDocs] = React.useState(null)
        const [namespace, setNamespace] = React.useState('')
        const [query, setQuery] = React.useState('')
        const [editor, setEditor] = React.useState(emptyEditor)
        const [busy, setBusy] = React.useState(null)
        const [error, setError] = React.useState(null)
        const [armedDelete, setArmedDelete] = React.useState(false)
        const [token, setToken] = React.useState('')
        const [reloadKey, setReloadKey] = React.useState(0)
        /** Guards against an older list answer landing after a newer one. */
        const seq = React.useRef(0)
        const el = React.createElement

        React.useEffect(function () {
          return panel.subscribe(function () {
            if (panel.available()) setReloadKey(function (n) { return n + 1 })
          })
        }, [])

        React.useEffect(function () {
          let closed = false
          setBusy('status')
          setError(null)
          void (async function () {
            try {
              const value = await panel.status()
              if (closed) return
              setView(value)
              if (value && value.tokenConfigured === true && value.loggedIn !== false) {
                const first = namespace || value.defaultNamespace
                  || (value.repos[0] && value.repos[0].namespace) || ''
                if (first) setNamespace(first)
                await loadDocs(first, '')
              } else {
                setDocs(null)
              }
            } catch (failure) {
              if (closed) return
              setView(null)
              setError(messageOf(failure))
            } finally {
              if (!closed) setBusy(null)
            }
          })()
          return function () { closed = true }
        }, [reloadKey])

        function activeNamespace() { return namespace || (view && view.defaultNamespace) || '' }

        async function loadDocs(ns, q) {
          const mine = seq.current + 1
          seq.current = mine
          if (!ns) {
            setDocs({ items: [], total: 0, namespace: '' })
            return
          }
          setBusy('list')
          setError(null)
          try {
            const value = await panel.listDocs({ namespace: ns, q: q, limit: LIST_LIMIT, offset: 0 })
            if (seq.current === mine) setDocs(value)
          } catch (failure) {
            if (seq.current === mine) setError(messageOf(failure))
          } finally {
            if (seq.current === mine) setBusy(null)
          }
        }

        function refresh() { setReloadKey(function (n) { return n + 1 }) }
        function runSearch() { void loadDocs(activeNamespace(), query) }

        function changeNamespace(next) {
          if (next === namespace) return
          if (editor.dirty && !confirmDiscard()) return
          setNamespace(next)
          void loadDocs(next, query)
        }

        /** Switching away drops unsaved edits only after the user says so. */
        function canLeaveEditor() { return !editor.dirty || confirmDiscard() }

        async function openDoc(id) {
          setError(null)
          setArmedDelete(false)
          setBusy('doc')
          try {
            // `id` must be a string on the wire: the host's `text()` ignores a
            // number, and a numeric id would be read as "create a new note".
            const value = await panel.getDoc({ namespace: activeNamespace(), id: String(id) })
            setEditor({ id: String(value.id), slug: value.slug || '', title: value.title || '', body: value.body || '', updatedAt: value.updatedAt || null, dirty: false })
          } catch (failure) {
            setError(messageOf(failure))
          } finally {
            setBusy(null)
          }
        }

        function selectDoc(item) {
          if (!canLeaveEditor()) return
          void openDoc(item.id)
        }

        function newNote() {
          if (!canLeaveEditor()) return
          setError(null)
          setArmedDelete(false)
          setEditor(emptyEditor())
        }

        function patchEditor(field, value) {
          setEditor(function (current) {
            const next = Object.assign({}, current)
            next[field] = value
            next.dirty = true
            return next
          })
        }

        function saveNote() {
          const ns = activeNamespace()
          if (!ns) return setError(t('error.noNamespace'))
          if (!editor.title.trim()) return setError(t('error.titleRequired'))
          setBusy('save')
          setError(null)
          // Empty id = create; the host answers with the new id and this page becomes
          // "editing a saved note", so the next click is an update.
          return panel.saveDoc({
            namespace: ns, id: String(editor.id || ''), title: editor.title.trim(),
            body: editor.body, slug: editor.slug || '',
          }).then(function (value) {
            setEditor(function (current) {
              return Object.assign({}, current, {
                id: String(value && value.id ? value.id : current.id),
                slug: (value && value.slug) || current.slug,
                title: (value && value.title) || current.title,
                updatedAt: (value && value.updatedAt) || null,
                dirty: false,
              })
            })
            return loadDocs(ns, query)
          }).catch(function (failure) { setError(messageOf(failure)) }).finally(function () { setBusy(null) })
        }

        /** Two clicks: the first one only turns the button red. */
        function deleteNote() {
          if (!editor.id) return setError(t('error.deleteUnsaved'))
          if (!armedDelete) {
            setArmedDelete(true)
            setError(null)
            return undefined
          }
          setArmedDelete(false)
          setBusy('delete')
          setError(null)
          return panel.deleteDoc({ namespace: activeNamespace(), id: String(editor.id), confirm: true })
            .then(function () { setEditor(emptyEditor()); return loadDocs(activeNamespace(), query) })
            .catch(function (failure) { setError(messageOf(failure)) }).finally(function () { setBusy(null) })
        }

        /** 打开语雀令牌页（新标签）；宿主没有 window（测试）或调用失败时只报一句错，不崩。 */
        function openTokenPage() {
          if (typeof window === 'undefined' || !window || typeof window.open !== 'function') return setError(t('connect.openFailed'))
          try { window.open(TOKEN_URL, '_blank', 'noopener,noreferrer') } catch (failure) { setError(t('connect.openFailed')) }
        }

        function saveToken() {
          const text = String(token || '').trim()
          if (!text) return setError(t('error.tokenEmpty'))
          setBusy('token')
          setError(null)
          return panel.setToken({ token: text }).then(function () {
            setToken(''); setDocs(null); setEditor(emptyEditor()); refresh()
          }).catch(function (failure) { setError(messageOf(failure)) }).finally(function () { setBusy(null) })
        }

        // ---------- render ----------
        const locked = busy !== null
        const kids = []
        if (error) kids.push(el('div', { key: 'error', style: S.errorRow, role: 'alert' }, error))

        if (!view) {
          // Loading, or status itself failed: one line plus a way out, never a blank pane.
          kids.push(el('div', { key: 'loading', style: S.dim }, busy === 'status' ? t('view.loading') : ''))
          kids.push(el('div', { key: 'retry', style: S.rowEnd }, el('button', { key: 'b', type: 'button', style: S.btnSmall, onClick: refresh }, t('view.refresh'))))
          return el('div', { key: 'root', style: S.root }, kids)
        }

        if (view.tokenConfigured !== true || view.loggedIn === false) {
          const cardKids = [el('div', { key: 'title', style: S.cardTitle }, t('connect.title')),
            el('div', { key: 'hint', style: S.cardHint }, t('connect.hint'), ' ', el('span', { key: 'url', style: S.cardUrl }, TOKEN_URL)),
            el('div', { key: 'open', style: S.rowEnd }, el('button', { key: 'openToken', type: 'button', style: S.btnSmall, onClick: openTokenPage }, t('connect.openToken')))]
          if (view.tokenConfigured === true) cardKids.push(el('div', { key: 'bad', style: S.cardWarn }, t('connect.badToken')))
          cardKids.push(el('div', { key: 'row', style: S.rowEnd },
            el('input', { key: 'i', type: 'password', style: S.input, value: token, autoComplete: 'new-password', placeholder: t('connect.placeholder'), 'aria-label': t('connect.placeholder'), onChange: function (ev) { setToken(ev.target.value) }, onKeyDown: function (ev) { if (ev.key === 'Enter') void saveToken() } }),
            el('button', { key: 'b', type: 'button', style: S.btnPrimary, disabled: locked, onClick: saveToken },
              busy === 'token' ? t('connect.saving') : t('connect.save'))))
          cardKids.push(el('div', { key: 'footer', style: S.dim }, t('connect.footer')))
          kids.push(el('div', { key: 'card', style: S.card }, cardKids))
          return el('div', { key: 'root', style: S.root }, kids)
        }

        const repos = Array.isArray(view.repos) ? view.repos : []
        const items = docs && Array.isArray(docs.items) ? docs.items : []
        const total = docs && typeof docs.total === 'number' ? docs.total : items.length
        const repo = repos.find(function (item) { return item.namespace === namespace }) || {}
        const repoName = repo.name || namespace || t('status.noRepo')
        const loginLine = view.login || view.name || t('status.noLogin')

        kids.push(el('div', { key: 'status', style: S.statusRow },
          el('span', { key: 's', style: S.statusText }, t('status.line', { login: loginLine, repo: repoName, count: total })),
          el('button', { key: 'r', type: 'button', style: S.btnSmall, disabled: locked, onClick: refresh }, t('view.refresh'))))

        const rows = items.map(function (item) {
          const selected = editor.id !== '' && String(item.id) === String(editor.id)
          return el('div', { key: String(item.id), style: selected ? S.itemActive : S.item, onClick: function () { selectDoc(item) } },
            el('div', { key: 't', style: S.itemTitle }, item.title || item.slug || String(item.id)),
            el('div', { key: 'm', style: S.itemMeta }, formatTime(item.updatedAt)))
        })
        if (!items.length) {
          rows.push(el('div', { key: 'empty', style: S.listEmpty },
            busy === 'list' ? t('view.loading') : (query ? t('list.noHit') : t('list.empty'))))
        }

        const side = el('div', { key: 'side', style: S.side },
          el('div', { key: 'top', style: S.sideTop },
            el('select', { key: 'ns', style: S.select, value: namespace, 'aria-label': t('list.namespace'), onChange: function (ev) { changeNamespace(ev.target.value) } }, repos.length
              ? repos.map(function (item) {
                return el('option', { key: item.namespace, value: item.namespace }, item.name + '（' + (item.docCount || 0) + '）')
              })
              : [el('option', { key: 'none', value: '' }, t('status.noRepo'))]),
            el('div', { key: 'search', style: S.searchRow },
              el('input', { key: 'q', style: S.input, value: query, placeholder: t('list.searchPlaceholder'), 'aria-label': t('list.searchPlaceholder'), onChange: function (ev) { setQuery(ev.target.value) }, onKeyDown: function (ev) { if (ev.key === 'Enter') runSearch() } }),
              el('button', { key: 'go', type: 'button', style: S.btnSmall, disabled: locked, onClick: runSearch }, t('list.search')))),
          el('div', { key: 'list', style: S.list }, rows),
          el('button', { key: 'new', type: 'button', style: S.newBtn, disabled: locked, onClick: newNote },
            t('list.new')))

        const updatedText = editor.updatedAt
          ? t('editor.updated', { time: formatTime(editor.updatedAt) })
          : t('editor.never')
        const main = el('div', { key: 'main', style: S.main },
          el('input', { key: 'title', style: S.titleInput, value: editor.title, placeholder: t('editor.titlePlaceholder'), 'aria-label': t('editor.titlePlaceholder'), onChange: function (ev) { patchEditor('title', ev.target.value) } }),
          el('textarea', { key: 'body', style: S.body, value: editor.body, spellCheck: false, placeholder: t('editor.bodyPlaceholder'), 'aria-label': t('editor.bodyPlaceholder'), onChange: function (ev) { patchEditor('body', ev.target.value) } }),
          el('div', { key: 'footer', style: S.footer },
            el('button', { key: 'save', type: 'button', style: S.btnPrimary, disabled: locked, onClick: saveNote },
              busy === 'save' ? t('editor.saving') : (editor.id ? t('editor.save') : t('editor.create'))),
            el('button', { key: 'delete', type: 'button', style: armedDelete ? S.btnDanger : S.btn, disabled: locked || !editor.id, onClick: deleteNote },
              armedDelete ? t('editor.deleteArmed') : t('editor.delete')),
            el('span', { key: 'meta', style: S.meta }, t('editor.meta', { count: countWords(editor.body), updated: updatedText }))))

        kids.push(el('div', { key: 'split', style: S.split }, side, main))
        return el('div', { key: 'root', style: S.root }, kids)
      }

      // ---------- plugin body ----------
      // `remote` is listed on purpose: `ctx.remote.$mount` is used below, and a
      // service that was not injected is not guaranteed to exist.
      const inject = ['slots', 'locale', 'remote']

      function apply(ctx) {
        const holder = { service: null, note: null, listeners: new Set() }
        const panel = makePanel(holder)
        let t = fallbackT
        try {
          if (ctx.locale && typeof ctx.locale.register === 'function') {
            ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }) }, 'yuque: dictionaries')
            if (typeof ctx.locale.bind === 'function') t = makeT(ctx.locale.bind(NS))
          }
        } catch (failure) {
          console.warn('[yuque] locale unavailable, falling back to the built-in Chinese text', failure)
        }

        // 1. Publish this half's Host-for-Client descriptors. `$mount` is async and
        //    unload may arrive first, hence the `unloaded` guard.
        ctx.effect(function () {
          let mounted = null
          let pending = true
          let unloaded = false
          void (async function () {
            try {
              mounted = await ctx.remote.$mount(REMOTE)
            } catch (failure) {
              holder.note = messageOf(failure)
              console.error('[yuque] remote.$mount failed (host half may not have registered yuque typert invocations yet):', failure)
            }
            pending = false
            if (unloaded) void (mounted && mounted())
          })()
          return function () {
            unloaded = true
            if (!pending) void (mounted && mounted())
          }
        }, 'yuque: remote contribution')

        // 2. Wait for the namespace; without it the tab still renders, degraded.
        ctx.inject(['remote.' + NS], function (scope) {
          holder.service = scope.remote[NS]
          holder.note = null
          for (const listener of [...holder.listeners]) listener()
        })

        // 3. The tab. `label` is a thunk so it re-resolves on a language change;
        //    `order:30` puts it right of 「Git」. No icon / title / className: the tab
        //    is a plain text <button role="tab">.
        ctx.slots.inject(VIEW, function () {
          return ctx.slots.register({
            name: VIEW,
            id: TAB_ID,
            order: TAB_ORDER,
            label: function () { return t('view.tab') },
            locale: NS,
            inject: function () { return { panel: panel, t: t } },
          }, YuqueTab)
        })
      }

      exports.inject = inject
      exports.apply = apply
      return exports
    },
  })
})(typeof window === 'undefined' ? globalThis : window)
