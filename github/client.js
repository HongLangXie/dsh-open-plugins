/**
 * Client half of the github plugin: the "GitHub" page in Settings (paste a
 * read-only PAT, pick the default account, test it, delete one).
 *
 * Shape: a lazy CJS factory registered on `window.__ModuleLoader__.load`; when
 * the file is evaluated it only registers the factory.
 * No import/export statements; React comes from the host base (not bundled, not
 * installed); no JSX. Only `require('react')` is allowed: the client half only
 * draws into slots, and any other module cannot be resolved in the browser and
 * would take the whole app down (plugin spec, "client half may only require
 * platform seeds"). That is why **all** UI code lives in this one file instead
 * of `src/` - splitting it would need a relative require, a path nobody has
 * verified.
 *
 * How the client calls the host: `ctx.remote.$mount(contribution)` publishes the
 * descriptors -> `ctx.inject(['remote.github'])` waits for the namespace -> calls
 * answer `{ok,value}|{ok,error}` envelopes, so unwrap first. Both descriptor
 * lists must match one for one (`test/panel-contract.test.mjs` compares fields).
 *
 * Token rule: the box always starts empty and its `value` only comes from local
 * state; `status` reports nothing but "set / not set", because the host has no
 * value to hand back. The box is cleared right after a save.
 */

;(function registerGithubClient(global) {
  const loader = global?.__ModuleLoader__
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-plugin-github',
    factory: (require) => {
      const exports = {}
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

      // Provided by the host base; not bundled, not installed.
      const React = require('react')

      // Remote namespace: the host half must reflect.provide the same name.
      const NS = 'github'
      const PKG = 'dsh-plugin-github'
      const SECTION = 'settings.section'

      const T = {
        title: 'GitHub（PAT 多账户）',
        status: (count, def, readOnly) => count + ' 个账户 · 默认 ' + def + ' · 只读' + (readOnly ? '开' : '关'),
        loading: '读取中…',
        tokenHint: 'GitHub 没有「账号密码登录」：这一页要的就是一个只读 PAT（classic 的 ghp_… 或 fine-grained 的 github_pat_…）。',
        tokenSet: '已配', tokenUnset: '未配',
        tokenPlaceholder: '粘贴一次：只写进凭据服务，界面不回显',
        alias: '账户别名', aliasPlaceholder: '例如 work / personal / acme-corp',
        token: 'PAT 令牌', apiBase: 'API 根', apiBasePlaceholder: 'https://api.github.com',
        login: '登录名', loginPlaceholder: '可选；测试时会把真实登录名读回来',
        makeDefault: '设为默认账户',
        saveAndTest: '保存并测试', saving: '保存中…',
        test: '测试', testing: '测试中…', setDefault: '设为默认',
        delete: '删除', deleteConfirm: '再点确认',
        addTitle: '新增 / 更新账户',
        testResult: '测试结果',
        readOnly: '只读模式',
        readOnlyOn: '开（写工具会被拒绝）', readOnlyOff: '关（写工具仍需每次 confirm）',
        readOnlyOffBtn: '关闭只读', readOnlyOffConfirm: '再点确认关闭', readOnlyOnBtn: '切回只读',
        readOnlyHint: '默认只读。关掉之后才能用 github_create_issue / github_comment，且每次写调用仍要各自的 confirm: true。',
        empty: '还没有账户：在下面贴一个只读 PAT。',
        reload: '重新读取',
        footer: '令牌只进 DSH 凭据服务，不回显、不写日志。最小权限：Metadata 必读 + Contents / Issues / Pull requests / Actions 全 Read。',
        offline: '宿主半边还没提供 remote.github 服务，当前是只读降级模式：',
        offlineHint: '补齐办法：宿主半边用 ctx.typert.register + ctx.reflect.provide(\'github\', service) 暴露同名服务，'
          + 'invocations 与本文件的 REMOTE 描述符一一对应。',
        readFailed: '读取设置失败：',
        deleteArmed: (alias) => '再点一次确认删除 ' + alias + '（会连同它的 PAT 一起清掉）',
        readOnlyArmed: '关掉只读等于打开写权限；写操作每次仍要各自的 confirm: true。再点一次确认关闭。',
      }

      /**
       * The codec the client submits must be **strict**, and its shape is fixed
       * word for word by the host `typert` type:
       *   { mode:'strict', typeSymbol, create: () => { parse(value) } }
       * Forgetting `create` makes `$mount` fail and drops the page into
       * read-only degraded mode ("strict codec has no create() factory").
       * This is a pass-through stand-in: plain JSON goes over the wire.
       */
      function strictCodec(typeSymbol) {
        return Object.freeze({
          mode: 'strict',
          typeSymbol,
          create: function () {
            return Object.freeze({ parse: function (value) { return value } })
          },
        })
      }

      const TYPE_SYMBOL = PKG + '#json'

      // Parameter names are the named args on the wire (wire = name), one for one
      // with the host invocations.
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

      /**
       * The host half must implement these six methods (the contract test
       * compares them field by field):
       * status / saveAccount / removeAccount / testAccount / toggleDefault / setReadOnly.
       */
      const REMOTE = Object.freeze({
        package: PKG,
        descriptors: Object.freeze([
          descriptor('status', []),
          descriptor('saveAccount', ['alias', 'token', 'apiBase', 'login', 'makeDefault']),
          descriptor('removeAccount', ['alias']),
          descriptor('testAccount', ['alias']),
          descriptor('toggleDefault', ['alias']),
          descriptor('setReadOnly', ['readOnly', 'confirm']),
        ]),
      })

      const METHOD_NAMES = ['status', 'saveAccount', 'removeAccount', 'testAccount', 'toggleDefault', 'setReadOnly']

      const messageOf = (error) => (error ? String(error.message ?? error) : '未知错误')

      function unwrap(result) {
        if (!result || !result.ok) {
          const err = result && result.error
          throw new Error(err ? (err.code || '?') + '：' + (err.message || '') : '宿主返回了空响应')
        }
        return result.value
      }

      /**
       * Methods whose invocation declares no parameters must be called with
       * **no argument at all**: the gateway compares the JS argument count with
       * the descriptor (`github/status expected 0 argument(s), got 1`). Passing
       * `undefined` still counts as one argument and the call is rejected
       * before the host method runs - the page then stays on its empty initial
       * table while save/test (one argument each) still work, which reads as
       * "保存成功，刷新后又全空了".
       */
      const NO_ARGUMENT_METHODS = new Set(REMOTE.descriptors
        .filter(function (d) { return d.parameters.length === 0 })
        .map(function (d) { return d.method }))

      /** The panel API is a thin forwarder: method names match REMOTE descriptors. */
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
        const api = { available: () => holder.service !== null, note: () => holder.note }
        // Re-render hook: the namespace may arrive after this page mounted; without
        // it the page would stay in its read-only degraded render forever, which
        // looks exactly like a dead button.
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

      // ---------- UI (plain React.createElement, no JSX) ----------
      const S = {
        wrap: { padding: '4px 2px', fontSize: 13, lineHeight: 1.55 },
        title: { fontSize: 13, fontWeight: 600, margin: '0 0 8px', opacity: 0.9 },
        status: { fontSize: 13, margin: '0 0 8px', opacity: 0.9 },
        subtitle: { fontWeight: 600, margin: '12px 0 6px', fontSize: 12.5 },
        row: { marginBottom: 8, display: 'flex', alignItems: 'center', gap: 8 },
        label: { width: 110, flex: '0 0 110px', opacity: 0.75 },
        state: { opacity: 0.85, fontSize: 12.5 },
        input: {
          flex: 1, minWidth: 0, padding: '5px 8px', fontSize: 13, background: 'transparent', color: 'inherit',
          border: '1px solid rgba(128,128,128,0.35)', borderRadius: 6, outline: 'none',
        },
        hint: { opacity: 0.6, fontSize: 12, margin: '2px 0 10px' },
        table: {
          border: '1px solid rgba(128,128,128,0.3)', borderRadius: 6, overflow: 'hidden', marginBottom: 10,
        },
        trHead: {
          display: 'flex', gap: 8, padding: '6px 9px', fontSize: 12, opacity: 0.7,
          borderBottom: '1px solid rgba(128,128,128,0.3)',
        },
        tr: {
          display: 'flex', gap: 8, padding: '6px 9px', alignItems: 'center',
          borderTop: '1px solid rgba(128,128,128,0.14)',
        },
        th: { fontWeight: 600 },
        td: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        colAlias: { flex: '0 0 96px' },
        colLogin: { flex: '1 1 60px', minWidth: 0 },
        colToken: { flex: '0 0 40px' },
        colDefault: { flex: '0 0 34px' },
        colOps: { flex: '0 0 196px', display: 'flex', gap: 6, justifyContent: 'flex-end' },
        empty: { padding: '10px 9px', opacity: 0.65, fontSize: 12.5, borderTop: '1px solid rgba(128,128,128,0.14)' },
        btn: {
          padding: '6px 14px', fontSize: 13, borderRadius: 6, cursor: 'pointer',
          border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit',
        },
        btnSmall: {
          padding: '2px 9px', fontSize: 12, borderRadius: 5, cursor: 'pointer',
          border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit',
        },
        btnPrimary: { borderColor: 'rgba(90,140,255,0.7)' },
        btnDanger: { borderColor: 'rgba(230,90,90,0.65)', color: '#e88585' },
        btnRow: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', margin: '4px 0 8px' },
        linkish: { marginLeft: 8, fontSize: 11, opacity: 0.6, cursor: 'pointer', textDecoration: 'underline' },
        note: {
          marginTop: 8, padding: '6px 9px', borderRadius: 6, fontSize: 12.5, whiteSpace: 'pre-wrap',
          border: '1px solid rgba(128,128,128,0.3)', wordBreak: 'break-all',
        },
        mono: { fontFamily: 'ui-monospace, monospace', wordBreak: 'break-all' },
        tokenOk: { color: '#8fcf9f' },
        tokenWarn: { color: '#e0a35d' },
        err: { borderColor: 'rgba(230,90,90,0.6)', color: '#e88585' },
        ok: { borderColor: 'rgba(90,180,120,0.5)', color: '#8fcf9f' },
        checkRow: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
        checkText: { fontSize: 13, opacity: 0.9 },
      }

      const box = (kind) => (kind === 'err' ? Object.assign({}, S.note, S.err)
        : kind === 'ok' ? Object.assign({}, S.note, S.ok) : S.note)

      function emptyForm() {
        return { alias: '', token: '', apiBase: '', login: '', makeDefault: false }
      }

      /** "N 个账户 · 默认 xxx · 只读开/关" */
      function statusLine(view) {
        if (!view) return T.loading
        const accounts = Array.isArray(view.accounts) ? view.accounts : []
        return T.status(accounts.length, view.defaultAccount || '（无）', view.readOnly !== false)
      }

      /** A test result (success or failure value) -> one readable line. */
      function describeTest(value) {
        if (!value) return ''
        if (value.ok) {
          const rate = value.rate || {}
          const parts = ['登录成功：' + (value.login || '(未返回 login)')]
          if (value.name) parts.push(String(value.name))
          parts.push('公开仓库 ' + (value.publicRepos === null || value.publicRepos === undefined ? '未知' : value.publicRepos) + ' 个')
          parts.push('额度 ' + (rate.remaining === null || rate.remaining === undefined ? '未知' : rate.remaining)
            + '/' + (rate.limit === null || rate.limit === undefined ? '?' : rate.limit)
            + '（重置 ' + (rate.resetAt || '未知') + '）')
          if (value.elapsedMs !== undefined) parts.push(value.elapsedMs + 'ms')
          return parts.join(' · ')
        }
        return [value.message || '测试失败', value.hint ? '— ' + value.hint : ''].filter(Boolean).join(' ')
      }

      function GithubSection(props) {
        const panel = props.panel
        const [view, setView] = React.useState(null)
        const [form, setForm] = React.useState(emptyForm())
        const [busy, setBusy] = React.useState(null)
        const [note, setNote] = React.useState(null)
        const [result, setResult] = React.useState(null)
        const [armedDelete, setArmedDelete] = React.useState(null)
        const [armedReadOnly, setArmedReadOnly] = React.useState(false)
        const [degraded, setDegraded] = React.useState(null)
        const [reloadKey, setReloadKey] = React.useState(0)

        React.useEffect(function () {
          return panel.subscribe(function () {
            // Reload the page data: "host half not ready" is stale the moment the
            // namespace arrives, and until then the table has nothing to show.
            if (panel.available()) setReloadKey(function (key) { return key + 1 })
          })
        }, [])

        React.useEffect(function () {
          let closed = false
          setDegraded(null)
          Promise.resolve().then(function () { return panel.status() }).then(function (next) {
            if (!closed) setView(next)
          }).catch(function (error) {
            if (!closed) setDegraded(messageOf(error))
          })
          return function () { closed = true }
        }, [reloadKey])

        const patch = (field) => (value) => {
          setForm(function (current) { return Object.assign({}, current, { [field]: value }) })
        }
        const refresh = () => Promise.resolve().then(function () { return panel.status() }).then(function (next) {
          setView(next)
          return next
        })
        /** Every button goes through here: an exception must never be thrown
         *  into a React event handler (that blanks the whole page). */
        const run = (which, label, invoke) => {
          setBusy(which)
          setNote(null)
          return Promise.resolve().then(invoke).then(function (value) {
            const text = (value && value.message) || label + '完成'
            setNote({ kind: 'ok', text })
            // The host already answered with the fresh view; only read it again
            // when the answer did not carry one (keeps this to one round trip).
            if (value && value.view) { setView(value.view); return value }
            return refresh().catch(function (error) {
              setNote({ kind: 'ok', text: text + '（界面刷新失败：' + messageOf(error) + '；可点「重新读取」）' })
              return value
            })
          }).catch(function (error) {
            setNote({ kind: 'err', text: label + '失败：' + messageOf(error) })
          }).finally(function () { setBusy(null) })
        }

        /** Low-level: test one alias, put the detail in the result box. */
        function testAlias(alias) {
          setResult({ alias: alias, value: null })
          return Promise.resolve().then(function () {
            return panel.testAccount({ alias: alias })
          }).then(function (value) {
            setResult({ alias: alias, value: value || { ok: false, message: '宿主返回了空结果' } })
            return value
          }).catch(function (error) {
            setResult({ alias: alias, value: { ok: false, message: messageOf(error) } })
          })
        }

        function runTest(alias) {
          setBusy('test:' + alias)
          setNote(null)
          return testAlias(alias).finally(function () { setBusy(null) })
        }

        /** Save the typed account, then test it right away: "saved" without a
         *  test is only a wish. The token box is cleared on success. */
        function saveAndTest() {
          setBusy('save')
          setNote(null)
          setResult(null)
          setArmedDelete(null)
          const alias = String(form.alias || '').trim()
          return Promise.resolve().then(function () {
            return panel.saveAccount({
              alias: alias,
              token: form.token,
              apiBase: String(form.apiBase || '').trim(),
              login: String(form.login || '').trim(),
              makeDefault: form.makeDefault === true,
            })
          }).then(function (value) {
            // Clear on success only: keeping the plaintext around is pointless,
            // and on failure the user needs it to retry.
            setForm(function (current) { return Object.assign({}, current, { token: '' }) })
            if (value && value.view) setView(value.view)
            setNote({ kind: 'ok', text: (value && value.message) || ('已保存账户 ' + alias) })
            return testAlias(alias)
          }).catch(function (error) {
            setNote({ kind: 'err', text: '保存失败：' + messageOf(error) })
          }).finally(function () { setBusy(null) })
        }

        function setDefault(alias) {
          return run('default:' + alias, '设为默认', function () { return panel.toggleDefault({ alias: alias }) })
        }

        /** Delete needs two clicks: the first one only turns the button red. */
        function deleteAccount(alias) {
          if (armedDelete !== alias) {
            setArmedDelete(alias)
            setNote({ kind: 'err', text: T.deleteArmed(alias) })
            return Promise.resolve()
          }
          setArmedDelete(null)
          return run('delete:' + alias, '删除账户', function () { return panel.removeAccount({ alias: alias }) })
        }

        /** Turning read-only off opens the write gate, so it needs a second click. */
        function toggleReadOnly() {
          if (!view) return Promise.resolve()
          if (view.readOnly === false) {
            setArmedReadOnly(false)
            return run('readonly', '切回只读', function () { return panel.setReadOnly({ readOnly: true }) })
          }
          if (!armedReadOnly) {
            setArmedReadOnly(true)
            setNote({ kind: 'err', text: T.readOnlyArmed })
            return Promise.resolve()
          }
          setArmedReadOnly(false)
          return run('readonly', '关闭只读', function () { return panel.setReadOnly({ readOnly: false, confirm: true }) })
        }

        const el = React.createElement
        const locked = busy !== null
        const accounts = Array.isArray(view && view.accounts) ? view.accounts : []
        const readOnlyNow = !view || view.readOnly !== false
        const kids = []
        const hint = (key, text) => el('div', { key: key, style: S.hint }, text)
        const button = (key, label, onClick, primary) => el('button', {
          key: key, style: primary ? Object.assign({}, S.btn, S.btnPrimary) : S.btn, disabled: locked, onClick: onClick,
        }, label)
        const small = (key, label, onClick, danger) => el('button', {
          key: key, style: danger ? Object.assign({}, S.btnSmall, S.btnDanger) : S.btnSmall,
          disabled: locked, onClick: onClick,
        }, label)
        const field = (key, label, extra) => el('div', { key: key, style: S.row },
          el('span', { key: 'l', style: S.label }, label),
          el('input', Object.assign({ key: 'i', style: S.input, type: 'text', disabled: locked }, extra)))

        kids.push(el('div', { key: 'title', style: S.title }, T.title))
        if (degraded) {
          // Two different failures, two different sentences: the host half missing
          // is not the same as "the host answered with an error".
          kids.push(el('div', { key: 'degraded', style: box('err') },
            panel.available() ? T.readFailed + degraded : T.offline + degraded + '\n' + T.offlineHint))
        }
        // Failures sit right under the title: at the bottom of the form they read
        // as "the button did nothing".
        if (note) kids.push(el('div', { key: 'note', style: box(note.kind) }, note.text))
        kids.push(el('div', { key: 'status', style: S.status }, statusLine(view)))

        kids.push(el('div', { key: 'readonly', style: S.row },
          el('span', { key: 'l', style: S.label }, T.readOnly),
          el('span', { key: 's', style: S.state }, readOnlyNow ? T.readOnlyOn : T.readOnlyOff),
          button('readonly-toggle',
            readOnlyNow ? (armedReadOnly ? T.readOnlyOffConfirm : T.readOnlyOffBtn) : T.readOnlyOnBtn,
            toggleReadOnly)))
        kids.push(hint('hint-readonly', T.readOnlyHint))

        const accountRow = (account) => el('div', { key: account.alias, style: S.tr },
          el('span', { key: 'a', style: Object.assign({}, S.colAlias, S.td, S.mono) }, account.alias),
          el('span', { key: 'l', style: Object.assign({}, S.colLogin, S.td) }, account.login || '（未填）'),
          el('span', {
            key: 't',
            style: Object.assign({}, S.colToken, S.td, account.hasToken ? S.tokenOk : S.tokenWarn),
          }, account.hasToken ? T.tokenSet : T.tokenUnset),
          el('span', { key: 'd', style: Object.assign({}, S.colDefault, S.td) }, account.isDefault ? '★' : ''),
          el('span', { key: 'o', style: S.colOps },
            small('test', busy === 'test:' + account.alias ? T.testing : T.test, function () { runTest(account.alias) }),
            small('default', T.setDefault, function () { setDefault(account.alias) }),
            // First click only arms it: the label and the red border are the
            // confirmation, the second click is the deletion.
            small('delete', armedDelete === account.alias ? T.deleteConfirm : T.delete,
              function () { deleteAccount(account.alias) }, armedDelete === account.alias)))

        kids.push(el('div', { key: 'accounts', style: S.table },
          el('div', { key: 'head', style: S.trHead },
            el('span', { key: 'a', style: Object.assign({}, S.colAlias, S.th) }, '别名'),
            el('span', { key: 'l', style: Object.assign({}, S.colLogin, S.th) }, '登录名'),
            el('span', { key: 't', style: Object.assign({}, S.colToken, S.th) }, '令牌'),
            el('span', { key: 'd', style: Object.assign({}, S.colDefault, S.th) }, '默认'),
            el('span', { key: 'o', style: Object.assign({}, S.colOps, S.th) }, '操作')),
          accounts.length ? accounts.map(accountRow) : [el('div', { key: 'empty', style: S.empty }, T.empty)]))

        if (result) {
          const value = result.value
          kids.push(el('div', { key: 'result', style: box(value && value.ok ? 'ok' : 'err') },
            el('div', { key: 'h', style: S.subtitle }, T.testResult + '：' + result.alias),
            el('div', { key: 'b', style: S.mono }, describeTest(value))))
        }

        kids.push(el('div', { key: 'add-title', style: S.subtitle }, T.addTitle))
        kids.push(hint('hint-token', T.tokenHint))
        kids.push(field('alias', T.alias, {
          value: form.alias, placeholder: T.aliasPlaceholder, 'aria-label': T.alias, autoComplete: 'off',
          onChange: (ev) => patch('alias')(ev.target.value),
        }))
        kids.push(field('token', T.token, {
          type: 'password', value: form.token, autoComplete: 'new-password',
          placeholder: T.tokenPlaceholder, 'aria-label': T.token,
          onChange: (ev) => patch('token')(ev.target.value),
        }))
        kids.push(field('apiBase', T.apiBase, {
          value: form.apiBase, placeholder: T.apiBasePlaceholder, 'aria-label': T.apiBase,
          onChange: (ev) => patch('apiBase')(ev.target.value),
        }))
        kids.push(field('login', T.login, {
          value: form.login, placeholder: T.loginPlaceholder, 'aria-label': T.login,
          onChange: (ev) => patch('login')(ev.target.value),
        }))
        kids.push(el('div', { key: 'make-default', style: S.row },
          el('span', { key: 'l', style: S.label }, ''),
          el('label', { key: 'c', style: S.checkRow },
            el('input', {
              key: 'i', type: 'checkbox', disabled: locked, checked: form.makeDefault === true,
              onChange: (ev) => patch('makeDefault')(ev.target.checked),
            }),
            el('span', { key: 't', style: S.checkText }, T.makeDefault))))
        kids.push(el('div', { key: 'buttons', style: S.btnRow },
          button('save', busy === 'save' ? T.saving : T.saveAndTest, saveAndTest, true),
          el('span', {
            key: 'reload', style: S.linkish, onClick: () => setReloadKey(function (n) { return n + 1 }),
          }, T.reload)))
        kids.push(hint('hint-footer', T.footer))
        return el('div', { key: 'wrap', style: S.wrap }, kids)
      }

      // ---------- plugin body ----------
      const inject = ['slots', 'remote']

      function apply(ctx) {
        const holder = { service: null, note: null, listeners: new Set() }
        const panel = makePanel(holder)

        // 1. Publish this plugin's Host-for-Client descriptors. $mount is async
        //    and unload may arrive first, so the race is handled here.
        ctx.effect(function () {
          let mounted = null
          let pending = true
          let unloaded = false
          void (async function () {
            try {
              mounted = await ctx.remote.$mount(REMOTE)
            } catch (error) {
              holder.note = messageOf(error)
              console.error('[github] remote.$mount failed (host half may not have registered github typert invocations yet):', error)
            }
            pending = false
            if (unloaded) void (mounted && mounted())
          })()
          return function () {
            unloaded = true
            if (!pending) void (mounted && mounted())
          }
        }, 'github: remote contribution')

        // 2. Wait for the namespace. If it never arrives the page stays in
        //    read-only degraded mode - it still renders.
        ctx.inject(['remote.' + NS], function (scope) {
          holder.service = scope.remote[NS]
          holder.note = null
          // Re-render (and reload) pages that mounted before the namespace arrived.
          for (const listener of [...holder.listeners]) listener()
        })

        // 3. Add the Settings page (the list slot requires an id; `name` must
        //    equal the injected key).
        ctx.slots.inject(SECTION, function () {
          return ctx.slots.register({
            name: SECTION,
            id: 'github',
            order: 250,
            label: function () { return 'GitHub' },
            inject: function () { return { panel: panel } },
          }, GithubSection)
        })
      }

      exports.apply = apply
      exports.inject = inject
      return exports
    },
  })
})(typeof window === 'undefined' ? globalThis : window)
