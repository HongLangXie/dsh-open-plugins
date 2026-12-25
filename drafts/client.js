/**
 * drafts client half: one compact floating bar listing sessions that the host hides (blank
 * sessions other than the current one) but that still hold an unsent draft in `localStorage`.
 *
 * Shape follows `client.js` / `client.js`: a lazy CJS
 * factory registered through `window.__ModuleLoader__.load`. Evaluating this file only
 * registers the factory. There are no ES module statements and no JSX — React comes
 * from the host shell and is the only platform seed this file may require.
 *
 * Contract: this module reads `localStorage`, opens a session through `uiWorkspace`, copies
 * draft text to the clipboard, and — only after a two-step confirm — clears one `draft`
 * field. Nothing else in the stored record is touched; session logs are never edited.
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-drafts',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // Provided by the host shell; plugins neither bundle it nor declare a dependency on it.
    const React = require('react')

    const ID = 'drafts'
    /** Locale namespace owned by this plugin. */
    const NS = 'drafts'
    /** The host persists each session's conversation store under `dsh.conversation.<id>`. */
    const KEY_PREFIX = 'dsh.conversation.'
    /** Fixed keys that share the prefix but are preferences, not session stores. */
    // The host's conversation client stores the dragged transcript width under
    // `dsh.conversation.contentWidth`; it shares the prefix but is not a session store.
    const PREFERENCE_KEYS = new Set(['dsh.conversation.contentWidth'])
    /** How often to re-read storage; `storage` events do not fire inside the same tab. */
    const SCAN_MS = 1000
    /** Rows shown before collapsing the rest into "+N 条". */
    const MAX_ROWS = 5
    /** Draft preview length in characters (single line, CSS ellipsis). */
    const PREVIEW_CHARS = 60
    /** How long the delete button stays armed before falling back to its idle label. */
    const CONFIRM_MS = 4000

    // ---------- text ----------
    const zh = {
      'bar.count': '未发送的草稿 {count} 条',
      'bar.expand': '展开',
      'bar.collapse': '收起',
      'row.open': '打开',
      'row.copy': '复制',
      'row.copied': '已复制',
      'row.delete': '删除',
      'row.deleteConfirm': '确认删除',
      'row.more': '+{count} 条',
      'row.noDirectory': '未知目录',
      'row.openFailed': '打不开：宿主已不认识该会话',
      'row.deleteFailed': '删不掉：本地存储不可用',
    }
    const en = {
      'bar.count': '{count} unsent draft(s)',
      'bar.expand': 'Show',
      'bar.collapse': 'Hide',
      'row.open': 'Open',
      'row.copy': 'Copy',
      'row.copied': 'Copied',
      'row.delete': 'Delete',
      'row.deleteConfirm': 'Confirm',
      'row.more': '+{count} more',
      'row.noDirectory': 'unknown folder',
      'row.openFailed': 'Cannot open: the host no longer knows this session',
      'row.deleteFailed': 'Cannot delete: local storage unavailable',
    }

    // ---------- styles (inline; low-key, 14px, never competing with the composer) ----------
    const S = {
      head: { display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 },
      count: { flex: 'none', opacity: 0.8 },
      action: {
        background: 'transparent',
        border: 0,
        cursor: 'pointer',
        padding: 0,
        font: 'inherit',
        color: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      },
      rows: { display: 'flex', flexDirection: 'column', gap: '2px' },
      // Three buttons + preview + folder do not fit 200px: wrap instead of clipping.
      row: { display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0, flexWrap: 'wrap' },
      preview: {
        flex: '1 1 auto',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      where: {
        flex: '0 0 auto',
        maxWidth: '100%',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        opacity: 0.6,
        fontSize: '12px',
      },
      buttonRow: { flex: 'none', display: 'flex', gap: '8px' },
      error: { flex: 'none', color: 'var(--dsw-alias-state-error-primary, #e5484d)', fontSize: '12px' },
      // Overlay placement: the root must be the bar itself (the layer sets `pointer-events:auto`
      // on its direct children), so a wrapper element would swallow clicks.
      overlay: {
        position: 'absolute', right: '16px', bottom: '16px', boxSizing: 'border-box',
        width: 'max-content', maxWidth: '200px', maxHeight: '40vh', overflow: 'auto',
        padding: '6px 10px', borderRadius: 'var(--dsw-radius-md, 12px)',
        border: '.5px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))',
        background: 'var(--dsw-alias-bg-overlay, #2a2a2a)', color: 'var(--dsw-alias-label-primary, #fff)',
        boxShadow: 'var(--dsw-elevation-prominent, 0 8px 30px rgba(0,0,0,.3))', font: '13px/18px var(--dsw-font-family, system-ui, sans-serif)',
        pointerEvents: 'auto', display: 'flex', flexDirection: 'column', gap: '2px',
      },
    }
    /** Destructive variant of `S.action`: assigned after the literal so it can reuse it. */
    S.actionDanger = Object.assign({}, S.action, { color: 'var(--dsw-alias-state-error-primary, #e5484d)' })

    // ---------- pure helpers (exported for tests) ----------

    /**
     * Decode one `dsh.conversation.<id>` value into the draft text the composer would restore.
     *
     * The host accepted a plain string before it stored `{ text, references }`, so both
     * shapes are legal. Anything unparsable, empty, or missing `draft` yields "" — never throws.
     * @param raw - JSON string from `localStorage`, or anything else.
     * @returns the draft text, or "" when there is no usable draft.
     */
    function parseDraftText(raw) {
      if (typeof raw !== 'string' || raw === '') return ''
      let stored
      try {
        stored = JSON.parse(raw)
      } catch {
        return ''
      }
      if (typeof stored !== 'object' || stored === null || !('draft' in stored)) return ''
      const draft = stored.draft
      if (typeof draft === 'string') return draft
      if (draft !== null && typeof draft === 'object' && typeof draft.text === 'string') return draft.text
      return ''
    }

    function isBlankSummary(summary) {
      return summary !== null && typeof summary === 'object' && summary.blank === true
    }

    function numberOf(value) {
      const parsed = Number(value)
      return Number.isFinite(parsed) ? parsed : 0
    }

    function basename(cwd) {
      if (typeof cwd !== 'string' || cwd === '') return ''
      const parts = cwd.split(/[\\/]+/).filter((part) => part !== '')
      return parts.length === 0 ? cwd : parts[parts.length - 1]
    }

    function readKey(storage, key) {
      try {
        return storage.getItem(key)
      } catch {
        return null
      }
    }

    /** The `byId` map inside a `sessions.list` snapshot, or null when the shape is unusable. */
    function summariesById(summaries) {
      const byId = summaries !== null && typeof summaries === 'object' ? summaries.byId ?? summaries : {}
      return byId !== null && typeof byId === 'object' ? byId : null
    }

    /** The open session id: the row the main view retains. */
    function pickCurrentId(summaries) {
      const byId = summariesById(summaries)
      return byId === null ? null : Object.keys(byId).find((id) => numberOf((byId[id] ?? {}).retainedBy?.mainView) > 0) ?? null
    }

    /**
     * One pass over `localStorage` producing the draft rows the bar lists. Drafts are kept
     * only for non-blank text, a session still in the host list that is **blank** (the rows
     * the sidebar hides), and not the open session.
     * @param storage - a Storage-like object (`length`, `key`, `getItem`).
     * @param summaries - `sessions.list` snapshot (`{ byId }`) or a bare `byId` map.
     * @param currentId - session id shown in the composer; "" / null means "known nothing".
     * @returns the rows, newest first.
     */
    function collectDraftRows(storage, summaries, currentId) {
      const rows = []
      const byId = summariesById(summaries)
      if (byId === null || storage === null || storage === undefined) return rows
      if (typeof storage.length !== 'number' || typeof storage.key !== 'function') return rows
      const exclude = typeof currentId === 'string' && currentId !== ''
      let length = 0
      try {
        length = Number(storage.length) || 0
      } catch {
        return rows
      }
      for (let index = 0; index < length; index++) {
        let key
        try {
          key = storage.key(index)
        } catch {
          continue
        }
        if (typeof key !== 'string' || !key.startsWith(KEY_PREFIX)) continue
        if (PREFERENCE_KEYS.has(key)) continue
        const sessionId = key.slice(KEY_PREFIX.length)
        if (sessionId === '') continue
        if (exclude && sessionId === currentId) continue
        const summary = byId[sessionId]
        if (!isBlankSummary(summary)) continue
        const text = parseDraftText(readKey(storage, key))
        if (text.trim() === '') continue
        rows.push({
          sessionId,
          text,
          preview: text.slice(0, PREVIEW_CHARS),
          directory: basename(summary.cwd),
          updatedAt: numberOf(summary.updatedAt),
        })
      }
      rows.sort((left, right) => right.updatedAt - left.updatedAt || left.sessionId.localeCompare(right.sessionId))
      return rows
    }

    /**
     * Clear the unsent draft of one session, keeping the rest of the stored record (`view`,
     * `viewRequest`, …) exactly as it was. The host accepts `draft: ''` (the same as "no
     * draft"), so an unparsable or non-record value falls back to `removeItem`.
     * @param storage - a Storage-like object (`getItem` / `setItem` / `removeItem`).
     * @param sessionId - session whose draft to drop.
     * @returns true when something was cleared, false when there was nothing to clear or
     *   storage refused; never throws.
     */
    function clearDraft(storage, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      if (storage === null || storage === undefined) return false
      const key = KEY_PREFIX + sessionId
      try {
        const raw = storage.getItem(key)
        if (raw === null || raw === undefined) return false
        let stored = null
        try {
          stored = JSON.parse(raw)
        } catch {
          stored = null
        }
        if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) {
          storage.removeItem(key)
          return true
        }
        stored.draft = ''
        storage.setItem(key, JSON.stringify(stored))
        return true
      } catch {
        return false
      }
    }

    function interpolate(template, params) {
      if (params === null || params === undefined) return template
      return template.replace(/\{(\w+)\}/g, (whole, name) => {
        const value = params[name]
        return value === undefined ? whole : String(value)
      })
    }

    /** Call the slot's translator defensively: a missing locale must not blank the bar. */
    function translate(t, key, params) {
      let text
      try {
        text = typeof t === 'function' ? t(key, params) : undefined
      } catch {
        text = undefined
      }
      if (typeof text !== 'string' || text === '') text = key
      return interpolate(text, params)
    }

    function safeLocalStorage() {
      try {
        if (typeof window === 'undefined') return null
        const storage = window.localStorage
        return storage === null || storage === undefined ? null : storage
      } catch {
        return null
      }
    }

    /**
     * Fallback subscription to the host session list, used only when the slot does not
     * hand us its `useSessions` selector hook.
     * @param getSessions - returns the `sessions` service (or undefined).
     * @returns `{ subscribe, getSnapshot }` for `useSyncExternalStore`.
     */
    function createSessionStore(getSessions) {
      const empty = Object.freeze({ byId: Object.freeze({}) })
      const listOf = () => {
        try {
          const service = getSessions()
          return service === null || service === undefined ? undefined : service.list
        } catch {
          return undefined
        }
      }
      return {
        subscribe: (notify) => {
          const list = listOf()
          if (list === undefined || typeof list.subscribe !== 'function') return () => {}
          try {
            const dispose = list.subscribe(notify)
            return typeof dispose === 'function' ? dispose : () => {}
          } catch {
            return () => {}
          }
        },
        getSnapshot: () => {
          const list = listOf()
          if (list === undefined || typeof list.getSnapshot !== 'function') return empty
          try {
            return list.getSnapshot() ?? empty
          } catch {
            return empty
          }
        },
      }
    }

    /** Open a session through the workspace owner; never throws into React. */
    function openDraft(getWorkspace, sessionId) {
      try {
        const workspace = getWorkspace()
        if (workspace === null || workspace === undefined) return false
        if (typeof workspace.openSession !== 'function') return false
        workspace.openSession(sessionId)
        return true
      } catch {
        return false
      }
    }

    /** Copy to the clipboard; a refusal is silent (the row simply does not say "copied"). */
    function copyDraft(text) {
      try {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
        if (clipboard === undefined || clipboard === null) return Promise.resolve(false)
        if (typeof clipboard.writeText !== 'function') return Promise.resolve(false)
        return Promise.resolve(clipboard.writeText(text)).then(
          () => true,
          () => false,
        )
      } catch {
        return Promise.resolve(false)
      }
    }

    // ---------- components ----------

    /**
     * One draft row: preview + directory + open/copy/delete, with a local failure line.
     * Delete is a two-step confirm — the first click only arms the button (and starts the
     * `CONFIRM_MS` fallback timer); the second click clears the draft and drops the row.
     */
    function DraftRow(props) {
      const t = props.t
      const row = props.row
      const [errorKey, setErrorKey] = React.useState('')
      const [copied, setCopied] = React.useState(false)
      const [armed, setArmed] = React.useState(false)

      React.useEffect(() => {
        if (!armed) return undefined
        const timer = setTimeout(() => setArmed(false), CONFIRM_MS)
        return () => clearTimeout(timer)
      }, [armed])

      const onOpen = () => {
        setErrorKey(openDraft(props.getWorkspace, row.sessionId) ? '' : 'row.openFailed')
      }
      const onCopy = () => {
        copyDraft(row.text).then((ok) => {
          if (ok) setCopied(true)
        })
      }
      const onDelete = () => {
        if (!armed) {
          setArmed(true)
          return
        }
        setArmed(false)
        if (clearDraft(props.getStorage(), row.sessionId)) props.onDeleted(row.sessionId)
        else setErrorKey('row.deleteFailed')
      }
      const whereText = row.directory === '' ? translate(t, 'row.noDirectory') : row.directory
      return React.createElement(
        'div',
        { style: S.row, 'data-dsh-drafts-row': row.sessionId },
        React.createElement('span', { style: S.preview, title: row.text }, row.preview),
        React.createElement('span', { style: S.where, title: row.directory }, whereText),
        React.createElement(
          'span',
          { style: S.buttonRow },
          React.createElement(
            'button',
            { type: 'button', style: S.action, onClick: onOpen },
            translate(t, 'row.open'),
          ),
          React.createElement(
            'button',
            { type: 'button', style: S.action, onClick: onCopy },
            copied ? translate(t, 'row.copied') : translate(t, 'row.copy'),
          ),
          React.createElement(
            'button',
            { type: 'button', style: S.actionDanger, onClick: onDelete },
            armed ? translate(t, 'row.deleteConfirm') : translate(t, 'row.delete'),
          ),
        ),
        errorKey === '' ? null : React.createElement('span', { style: S.error }, translate(t, errorKey)),
      )
    }

    /** Stand-in for the slot's `useSessions` hook on host builds that do not pass it. */
    const noSessions = () => undefined

    /**
     * The drafts bar, pinned to the shell corner (`shell.overlay`): nothing while there is no
     * recoverable draft, otherwise a counter row plus (when expanded) one row per draft.
     */
    function DraftsOverlay(props) {
      const deps = props.deps
      const t = props.t
      const [expanded, setExpanded] = React.useState(false)
      const [rows, setRows] = React.useState([])
      // Bumped after a delete so the scanner runs again right away instead of waiting SCAN_MS.
      const [refreshToken, setRefreshToken] = React.useState(0)
      // Always call a hook here, so the hook order never depends on whether the host
      // supplied `useSessions` (it does on current builds; the store fallback is a safety net).
      const hostUseSessions = typeof props.useSessions === 'function' ? props.useSessions : noSessions
      const store = React.useMemo(() => createSessionStore(deps.getSessions), [])
      const localSnapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      const hostSnapshot = hostUseSessions((snapshot) => snapshot)
      const summaries = hostSnapshot === undefined ? localSnapshot : hostSnapshot
      // Root scope has no `sessionId`, so the open session is read off the list itself.
      const explicitId = typeof props.sessionId === 'string' && props.sessionId !== '' ? props.sessionId : null
      const currentId = explicitId === null ? pickCurrentId(summaries) : explicitId

      React.useEffect(() => {
        const storage = safeLocalStorage()
        if (storage === null) {
          setRows([])
          return undefined
        }
        let alive = true
        let signature = ''
        const scan = () => {
          if (!alive) return
          const next = collectDraftRows(storage, summaries, currentId)
          const nextSignature = next
            .map((row) => row.sessionId + '\u0001' + row.text + '\u0001' + row.directory)
            .join('\u0002')
          if (nextSignature === signature) return
          signature = nextSignature
          setRows(next)
        }
        scan()
        const timer = setInterval(scan, SCAN_MS)
        const onStorage = () => scan()
        try {
          window.addEventListener('storage', onStorage)
        } catch {}
        return () => {
          alive = false
          clearInterval(timer)
          try {
            window.removeEventListener('storage', onStorage)
          } catch {}
        }
      }, [summaries, currentId, refreshToken])

      const onDeleted = (sessionId) => {
        setRows((current) => current.filter((item) => item.sessionId !== sessionId))
        setRefreshToken((token) => token + 1)
      }

      if (rows.length === 0) return null
      const visible = rows.slice(0, MAX_ROWS)
      const hidden = rows.length - visible.length
      return React.createElement(
        'div',
        { style: S.overlay, 'data-dsh-drafts': '' },
        React.createElement(
          'div',
          { style: S.head },
          React.createElement(
            'span',
            { style: S.count },
            translate(t, 'bar.count', { count: String(rows.length) }),
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              style: S.action,
              'aria-expanded': expanded,
              onClick: () => setExpanded(!expanded),
            },
            expanded ? translate(t, 'bar.collapse') : translate(t, 'bar.expand'),
          ),
        ),
        expanded
          ? React.createElement(
              'div',
              { style: S.rows },
              visible.map((row) =>
                React.createElement(DraftRow, {
                  key: row.sessionId,
                  row,
                  t,
                  getWorkspace: deps.getWorkspace,
                  getStorage: safeLocalStorage,
                  onDeleted,
                }),
              ),
              hidden > 0
                ? React.createElement(
                    'div',
                    { style: S.where },
                    translate(t, 'row.more', { count: String(hidden) }),
                  )
                : null,
            )
          : null,
      )
    }

    // ---------- plugin ----------

    /** Browser services this plugin needs: slot registration and localized text. */
    const inject = ['slots', 'locale']

    /**
     * Register the drafts bar in the shell overlay (the only seat: session-scoped composer
     * docks are not rendered in the blank-session hero phase).
     * @param ctx - browser plugin context carrying slots and locale.
     */
    function apply(ctx) {
      try {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'drafts: dictionaries')
        const fallbackT = typeof ctx.locale.bind === 'function' ? ctx.locale.bind(NS) : (key) => key
        const deps = {
          getSessions: () => ctx.get('sessions'),
          getWorkspace: () => ctx.get('uiWorkspace'),
        }
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: ID, order: 100, locale: NS }, (props) =>
            React.createElement(
              DraftsOverlay,
              Object.assign({}, props, { deps, t: props.t ?? fallbackT }),
            ),
          ),
        )
      } catch (error) {
        // A UI plugin must never take the shell down: log and stay out of the way.
        try {
          console.warn('drafts: could not register the overlay', error)
        } catch {}
      }
    }

    exports.inject = inject
    exports.apply = apply
    // Exported so `node --test` can cover the pure parts without a browser.
    exports.parseDraftText = parseDraftText
    exports.collectDraftRows = collectDraftRows
    exports.clearDraft = clearDraft
    exports.basename = basename
    return exports
  },
})
