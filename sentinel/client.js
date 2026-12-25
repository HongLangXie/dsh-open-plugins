/**
 * sentinel client half: one page in Settings — the incident ledger (list + clear).
 *
 * Shape follows `client.js`, which is verified on a real machine: a lazy CJS
 * factory registered through `window.__ModuleLoader__.load`. Evaluating this file only registers
 * the factory. There are no ES module statements and no JSX — React comes from the host shell
 * and is the only platform seed this file may require.
 *
 * Two host methods are reachable from here, and no more: `status` (read-only) and `clear`
 * (the only write action on this page). `REMOTE` below must match `src/panel.js`
 * `panelInvocations()` one-to-one — if it drifts, the page still renders but every button
 * silently does nothing.
 *
 * Confirmation strength follows danger: reading the ledger is free, clearing it asks twice.
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-sentinel',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // Provided by the host shell; plugins neither bundle it nor declare a dependency on it.
    const React = require('react')

    const NS = 'sentinel'
    const PKG = 'dsh-plugin-sentinel'
    const SECTION = 'settings.section'

    /** Rows per page, and how many one click of "show more" adds. */
    const PAGE = 20

    // ---------- text ----------
    const T = {
      nav: '运行看护',
      title: '运行看护（sentinel）',
      intro: '看护插件只做四件事：发现、记录、上报、留证。这一页把账本（事故清单）显示出来。除了「清空账本」，这里没有任何会改动会话的动作——不 steer、不重试、不写对话。',
      refresh: '刷新',
      reading: '正在读账本…',
      showMore: '显示更多',
      empty: '账本里还没有事故（本次进程也没有记到）。',
      truncated: '还有 ',
      truncated2: ' 条更早的事故没显示',
      allShown: '已显示全部 ',
      allShown2: ' 条。',
      nothing: '没有更多了。',
      watching: '正在看 ',
      watching2: ' 个会话',
      recorded: '本次进程已记 ',
      recorded2: ' 条',
      ledger: '账本共 ',
      ledger2: ' 条',
      unfinished: '其中高严重度（= 真的没跑完）：',
      lastEvent: '最近一次事件：',
      never: '还没有事件经过',
      file: '账本文件：',
      keepNote: '账本内存与磁盘都只留最近 ',
      keepNote2: ' 条（环形上限），这一页一次最多显示 ',
      keepNote3: ' 条。',
      severityHigh: '高',
      severityMedium: '中',
      session: '会话 ',
      turn: ' · 回合 ',
      clearTitle: '清空账本',
      clear: '清空账本',
      clearArmed: '再点一次就清空',
      cancel: '取消',
      clearHint: '清空是这一页唯一的写操作。它清掉的是账本文件（内存与磁盘一起），走的是工具 `sentinel_clear` 的**同一条后端逻辑**：不碰任何会话、不 steer、不重试。',
      clearing: '正在清空…',
      unavailable: '宿主半边还没就绪：这一页现在只能看，不能动。',
      busy: '处理中…',
      turns: '?',
    }

    // ---------- styles (inline; no stylesheet system) ----------
    const S = {
      wrap: { padding: '4px 2px', font: '13px/1.6 system-ui, "Microsoft YaHei", sans-serif' },
      title: { fontSize: '15px', fontWeight: 600, margin: '2px 0 6px' },
      intro: { opacity: 0.75, margin: '0 0 10px' },
      section: { borderTop: '1px solid rgba(127,127,127,0.25)', paddingTop: '10px', marginTop: '12px' },
      row: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', margin: '6px 0' },
      btn: { padding: '4px 12px', borderRadius: '6px', border: '1px solid rgba(127,127,127,0.4)', background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      btnPrimary: { padding: '4px 12px', borderRadius: '6px', border: '1px solid rgba(127,127,127,0.4)', background: 'rgba(64,128,255,0.15)', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      btnDanger: { padding: '4px 12px', borderRadius: '6px', border: '1px solid rgba(220,80,80,0.6)', background: 'rgba(220,80,80,0.12)', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      muted: { opacity: 0.7 },
      list: { margin: '6px 0', maxHeight: '300px', overflowY: 'auto', border: '1px solid rgba(127,127,127,0.2)', borderRadius: '6px' },
      item: { padding: '4px 8px', borderBottom: '1px solid rgba(127,127,127,0.12)' },
      itemTop: { display: 'flex', gap: '8px', alignItems: 'baseline' },
      tag: { fontSize: '11px', padding: '0 6px', borderRadius: '4px', border: '1px solid rgba(127,127,127,0.4)' },
      tagHigh: { borderColor: 'rgba(220,80,80,0.7)', background: 'rgba(220,80,80,0.12)' },
      detail: { opacity: 0.6, fontSize: '12px' },
      ok: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(64,160,96,0.12)' },
      err: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(220,80,80,0.12)' },
      info: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(64,128,255,0.12)' },
    }

    const disabledStyle = (base) => Object.assign({}, base, { opacity: 0.5 })

    // The client-side codec must be **strict**; its shape is fixed by the host `typert` types:
    //   { mode:'strict'; typeSymbol; create: () => { parse } }
    // `create` is mandatory — leaving it out degrades the whole page to read-only with a
    // "no create() factory" error.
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

    /**
     * The interface the host half must implement (`src/panel.js` `panelInvocations()`):
     *   status(request) → { items, shown, total, truncated, limit, maxItems, unfinished, stats }
     *   clear(request)  → { cleared, message }
     * Both return the `{ ok: true, value }` / `{ ok: false, error }` envelope.
     */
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

    const REMOTE = Object.freeze({
      package: PKG,
      descriptors: Object.freeze([
        descriptor('status', ['request']),
        descriptor('clear', ['request']),
      ]),
    })

    function messageOf(error) {
      if (!error) return '未知错误'
      if (error.message) return String(error.message)
      return String(error)
    }

    function unwrap(result) {
      if (!result || !result.ok) {
        const err = result && result.error
        let detail = 'empty-response：宿主返回了空响应'
        if (err) detail = (err.code || '?') + '：' + (err.message || '')
        throw new Error(detail)
      }
      if (result.value === undefined) throw new Error('empty-response：宿主返回了空响应')
      return result.value
    }

    /** ISO string → `YYYY-MM-DD HH:mm`; only humans read this. */
    function shortTime(iso) {
      if (!iso) return '—'
      return String(iso).slice(0, 16).replace('T', ' ')
    }

    function shortId(id) {
      const text = String(id === null || id === undefined ? '-' : id)
      return text.length > 12 ? text.slice(0, 8) + '…' : text
    }

    // ---------- panel: components only talk to this layer ----------
    function makePanel(holder) {
      function service() {
        if (!holder.service) throw new Error(T.unavailable)
        return holder.service
      }
      return {
        available: function () { return Boolean(holder.service) },
        note: function () { return holder.note },
        /**
         * Re-render hook: the namespace may arrive after this page first mounted.
         * Without it the page stays in its read-only render forever, which looks
         * exactly like a dead button.
         */
        subscribe: function (listener) {
          holder.listeners.add(listener)
          return function () { holder.listeners.delete(listener) }
        },
        status: function (request) { return Promise.resolve(service().status(request)).then(unwrap) },
        clear: function (request) { return Promise.resolve(service().clear(request)).then(unwrap) },
      }
    }

    // ---------- component ----------
    function makeSection(holder) {
      const panel = makePanel(holder)

      return function SentinelSection() {
        const [audit, setAudit] = React.useState(null)
        const [busy, setBusy] = React.useState(null)
        const [result, setResult] = React.useState(null)
        // "armed" is the second confirmation for the one write action on this page.
        const [armed, setArmed] = React.useState(false)
        const [limit, setLimit] = React.useState(PAGE)
        // Bumped when the remote namespace arrives after this page first mounted.
        const [, setServiceTick] = React.useState(0)

        function readStatus(wanted) {
          if (!panel.available()) {
            setResult({ kind: 'err', text: panel.note() || T.unavailable })
            return Promise.resolve()
          }
          const size = Number(wanted) > 0 ? Number(wanted) : limit
          setBusy('read')
          return panel.status({ limit: size }).then(function (value) {
            setAudit(value)
            setResult(null)
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        React.useEffect(function () {
          return panel.subscribe(function () {
            setServiceTick(function (tick) { return tick + 1 })
            // The "host half not ready" error is stale the moment the namespace
            // arrives; keeping it would hide the now-working controls.
            if (panel.available()) setResult(null)
          })
        }, [])

        React.useEffect(function () {
          void readStatus()
        }, [])

        /** First click arms, second click clears. Clearing goes through `sentinel_clear`'s logic. */
        function runClear() {
          if (!panel.available()) {
            setResult({ kind: 'err', text: panel.note() || T.unavailable })
            return Promise.resolve()
          }
          if (!armed) {
            setArmed(true)
            return Promise.resolve()
          }
          setBusy('clear')
          return panel.clear({ confirm: true }).then(function (value) {
            setArmed(false)
            setResult({ kind: value.cleared ? 'ok' : 'err', text: value.message })
            // Immediately reflect the new (empty) ledger instead of waiting for a manual refresh.
            setLimit(PAGE)
            return readStatus(PAGE)
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        function showMore() {
          const ceiling = Number(audit && audit.maxItems) > 0 ? Number(audit.maxItems) : limit + PAGE
          const next = Math.min(limit + PAGE, ceiling)
          setLimit(next)
          void readStatus(next)
        }

        const items = (audit && audit.items) || []
        const stats = (audit && audit.stats) || null
        const truncated = (audit && audit.truncated) || 0
        const total = (audit && audit.total) || 0
        const disabled = busy !== null || !panel.available()
        const children = []

        children.push(React.createElement('div', { key: 'head', style: S.title }, T.title))
        children.push(React.createElement('div', { key: 'intro', style: S.intro }, T.intro))
        // One loud banner right under the title: unavailable / reading / clearing /
        // error / ok. A failure at the bottom of a long page is indistinguishable
        // from "nothing happened", which is exactly the complaint this fixes.
        const notice = !panel.available()
          ? { kind: 'err', text: panel.note() || T.unavailable }
          : busy === 'read' ? { kind: 'info', text: T.reading }
            : busy === 'clear' ? { kind: 'info', text: T.clearing } : result
        if (notice) {
          children.push(React.createElement('div', {
            key: 'notice',
            style: notice.kind === 'ok' ? S.ok : notice.kind === 'err' ? S.err : S.info,
          }, notice.text))
        }

        // ① summary + read-only actions
        children.push(React.createElement('div', { key: 'summary', style: S.section },
          React.createElement('div', { style: S.row },
            React.createElement('button', {
              style: disabled ? disabledStyle(S.btn) : S.btn,
              disabled: disabled,
              onClick: function () { void readStatus() },
            }, busy === 'read' ? T.reading : T.refresh),
          ),
          React.createElement('div', { style: S.row },
            React.createElement('span', null, T.watching + (stats ? stats.watching : 0) + T.watching2),
            React.createElement('span', { style: S.muted }, '｜'),
            React.createElement('span', null, T.recorded + (stats ? stats.recorded : 0) + T.recorded2),
            React.createElement('span', { style: S.muted }, '｜'),
            React.createElement('span', null, T.ledger + total + T.ledger2),
            React.createElement('span', { style: S.muted }, '｜'),
            React.createElement('span', null, T.unfinished + ((audit && audit.unfinished) || 0) + T.ledger2),
          ),
          React.createElement('div', { style: S.detail },
            T.lastEvent + (stats && stats.lastEventAt ? shortTime(stats.lastEventAt) : T.never)),
          audit && audit.journalFile ? React.createElement('div', { style: S.detail }, T.file + audit.journalFile) : null,
          audit ? React.createElement('div', { style: S.detail },
            T.keepNote + audit.keep + T.keepNote2 + audit.maxItems + T.keepNote3) : null,
        ))

        // ② the ledger itself (newest first); never more than `maxItems` rows
        children.push(React.createElement('div', { key: 'items', style: S.section },
          items.length
            ? React.createElement('div', { style: S.list }, items.map(function (item, index) {
              return React.createElement('div', { key: 'i' + index, style: S.item },
                React.createElement('div', { style: S.itemTop },
                  React.createElement('span', {
                    style: item.severity === 'high' ? Object.assign({}, S.tag, S.tagHigh) : S.tag,
                  }, item.severity === 'high' ? T.severityHigh : T.severityMedium),
                  React.createElement('span', null, item.kind),
                  React.createElement('span', { style: S.detail }, shortTime(item.at)),
                ),
                React.createElement('div', { style: S.detail },
                  T.session + shortId(item.sessionId) + T.turn + (item.turn === null ? T.turns : item.turn) +
                  (item.detail ? ' —— ' + item.detail : '')),
              )
            }))
            : React.createElement('div', { style: S.muted }, audit ? T.empty : T.busy),
          truncated > 0
            ? React.createElement('div', { style: S.row },
              React.createElement('span', { style: S.detail }, T.truncated + truncated + T.truncated2),
              React.createElement('button', {
                style: disabled ? disabledStyle(S.btn) : S.btn,
                disabled: disabled,
                onClick: function () { showMore() },
              }, T.showMore),
            )
            : React.createElement('div', { style: S.detail },
              audit ? (total > 0 ? T.allShown + total + T.allShown2 : T.nothing) : ''),
        ))

        // ③ the single write action: clear (asks twice)
        children.push(React.createElement('div', { key: 'clear', style: S.section },
          React.createElement('div', { style: S.title }, T.clearTitle),
          React.createElement('div', { style: S.row },
            React.createElement('button', {
              style: disabled ? disabledStyle(S.btn) : (armed ? S.btnDanger : S.btn),
              disabled: disabled,
              onClick: function () { void runClear() },
            }, busy === 'clear' ? T.clearing : (armed ? T.clearArmed : T.clear)),
            armed
              ? React.createElement('button', {
                style: S.btn,
                disabled: disabled,
                onClick: function () { setArmed(false) },
              }, T.cancel)
              : null,
          ),
          React.createElement('div', { style: S.detail }, T.clearHint),
        ))

        return React.createElement('div', { style: S.wrap }, children)
      }
    }

    // ---------- plugin body ----------
    const inject = ['slots', 'remote']

    function apply(ctx) {
      const holder = { service: null, note: null, listeners: new Set() }
      const Section = makeSection(holder)

      // ① Submit this plugin's Host-for-Client descriptors. $mount is async and unmount may
      //    arrive first, so the race is handled here (same as residue / git-backup).
      ctx.effect(function () {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async function () {
          try {
            mounted = await ctx.remote.$mount(REMOTE)
          } catch (error) {
            holder.note = messageOf(error)
            console.error('[sentinel] remote.$mount 失败（宿主半边可能还没注册 sentinel 的 typert invocations）：', error)
          }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return function () {
          unloaded = true
          if (!pending) void (mounted && mounted())
        }
      }, 'sentinel: remote contribution')

      // ② Wait for the namespace. Without it the page still renders, only read-only.
      ctx.inject(['remote.' + NS], function (scope) {
        holder.service = scope.remote[NS]
        holder.note = null
        // Re-render pages that mounted before the namespace arrived.
        for (const listener of [...holder.listeners]) listener()
      })

      // ③ Add one page to Settings. A list slot needs `id`, and `name` must equal the injected key.
      ctx.slots.inject(SECTION, function () {
        return ctx.slots.register({
          name: SECTION,
          id: 'sentinel',
          order: 270,
          label: function () { return T.nav },
          inject: function () { return { panel: null } },
        }, Section)
      })
    }

    exports.apply = apply
    exports.inject = inject
    return exports
  },
})
