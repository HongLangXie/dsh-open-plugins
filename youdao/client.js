/**
 * Client half of the youdao plugin: the "有道云笔记" page in Settings.
 *
 * What the page does (this is the whole point of it):
 *   1. show the login state in one line - 已登录 / 未登录 / 桥没连上;
 *   2. take an account name + password once (name -> settings.json, password ->
 *      the credentials service; the box itself always starts empty);
 *   3. 「打开登录窗口」 opens a dedicated Edge window with the browser-control
 *      extension and, if the password is stored, types it into the login form;
 *   4. 「检测登录」 asks the browser whether that window is logged in;
 *   5. after that, every youdao tool works - the session lives in that browser
 *      profile, so the login is a one-time thing.
 *
 * Shape: a lazy CJS factory registered on `window.__ModuleLoader__.load`; when
 * the file is evaluated it only registers the factory. No import/export
 * statements; React comes from the host base (not bundled, not installed); no
 * JSX. Only `require('react')` is allowed: the client half only draws into
 * slots, and any other module cannot be resolved in the browser and would take
 * the whole app down (plugin spec, "client half may only require platform
 * seeds"). That is why **all** UI code lives in this one file instead of `src/`.
 *
 * How the client calls the host: `ctx.remote.$mount(contribution)` publishes the
 * descriptors -> `ctx.inject(['remote.youdao'])` waits for the namespace -> calls
 * answer `{ok,value}|{ok,error}` envelopes, so unwrap first. Both descriptor
 * lists must match one for field (`test/panel-contract.test.mjs` compares them).
 *
 * Password rule: the box starts empty and clears right after a save; `status`
 * only ever reports "set / not set", because the host has no value to hand back.
 * Nothing on this page can read a stored password out of the browser.
 */

;(function registerYoudaoClient(global) {
  const loader = global?.__ModuleLoader__
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-plugin-youdao',
    factory: (require) => {
      const exports = {}
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

      // Provided by the host base; not bundled, not installed.
      const React = require('react')

      // Remote namespace: the host half must reflect.provide the same name.
      const NS = 'youdao'
      const PKG = 'dsh-plugin-youdao'
      const SECTION = 'settings.section'

      const T = {
        title: '有道云笔记',
        refresh: '刷新',
        loggedIn: '已登录',
        loggedOut: '未登录',
        checking: '读取中…',
        account: '账号',
        accountPlaceholder: '邮箱 / 手机号；存本地设置，不是秘密',
        password: '密码',
        passwordPlaceholder: '存起来下次自动填；界面不回显，留空表示不改',
        passwordSet: '已保存',
        passwordUnset: '未保存',
        save: '保存账号',
        saving: '保存中…',
        clear: '清除账号',
        clearing: '清除中…',
        open: '打开登录窗口',
        opening: '打开中…',
        check: '我已通过验证，检测一下',
        checkingBtn: '检测中…',
        fix: '连不上？看排障提示',
        footer: '验证码/扫码需要你本人完成；插件不会绕过它。会话存在一个专用浏览器 profile 里，下次不用再登录。',
        credHint: '密码只进宿主凭据服务（youdao/account），不写进设置文件、不进日志、不回显；'
          + '它唯一的用途是在那个登录窗口里替你填表，账号权限仍然只来自浏览器会话。',
        offline: '宿主半边还没提供 remote.youdao 服务，当前是只读降级模式：',
        readFailed: '读取设置失败：',
        offlineHint: '补齐办法：宿主半边用 ctx.typert.register + ctx.reflect.provide(\'youdao\', service) 暴露同名服务，'
          + 'invocations 与本文件的 REMOTE 描述符一一对应。',
        lastChecked: '上次检测',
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
       *   status / saveAccount({username,password}) / clearAccount /
       *   openLogin / checkLogin / restartBridgeHint.
       */
      const REMOTE = Object.freeze({
        package: PKG,
        descriptors: Object.freeze([
          descriptor('status', []),
          descriptor('saveAccount', ['username', 'password']),
          descriptor('clearAccount', []),
          descriptor('openLogin', []),
          descriptor('checkLogin', []),
          descriptor('restartBridgeHint', []),
        ]),
      })

      const METHODS = REMOTE.descriptors.map(function (item) { return item.method })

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
       * the descriptor (`youdao/status expected 0 argument(s), got 1`). Passing
       * `undefined` still counts as one argument and the call is rejected
       * before the host method runs - the page then keeps its empty initial
       * state while `saveAccount` (two parameters) still works.
       */
      const NO_ARGUMENT_METHODS = new Set(REMOTE.descriptors
        .filter(function (item) { return item.parameters.length === 0 })
        .map(function (item) { return item.method }))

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
        for (const method of METHODS) {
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
        row: { marginBottom: 8, display: 'flex', alignItems: 'center', gap: 8 },
        label: { width: 110, flex: '0 0 110px', opacity: 0.75 },
        input: {
          flex: 1, minWidth: 0, padding: '5px 8px', fontSize: 13, background: 'transparent', color: 'inherit',
          border: '1px solid rgba(128,128,128,0.35)', borderRadius: 6, outline: 'none',
        },
        state: { opacity: 0.8, fontSize: 12.5, minWidth: 52 },
        hint: { opacity: 0.6, fontSize: 12, margin: '2px 0 10px' },
        btnRow: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
        btn: {
          padding: '6px 14px', fontSize: 13, borderRadius: 6, cursor: 'pointer',
          border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit',
        },
        btnPrimary: { borderColor: 'rgba(90,140,255,0.7)' },
        linkish: { marginLeft: 8, fontSize: 11, opacity: 0.6, cursor: 'pointer', textDecoration: 'underline' },
        note: {
          marginTop: 8, padding: '6px 9px', borderRadius: 6, fontSize: 12.5, whiteSpace: 'pre-wrap',
          border: '1px solid rgba(128,128,128,0.3)', wordBreak: 'break-all',
        },
        err: { borderColor: 'rgba(230,90,90,0.6)', color: '#e88585' },
        ok: { borderColor: 'rgba(90,180,120,0.5)', color: '#8fcf9f' },
        statusRow: { display: 'flex', alignItems: 'center', gap: 6, margin: '0 0 10px', fontSize: 12.5 },
        dot: { width: 8, height: 8, borderRadius: 4, flex: '0 0 8px', display: 'inline-block' },
        footer: { opacity: 0.55, fontSize: 11.5, marginTop: 10, lineHeight: 1.5 },
      }

      const box = (kind) => (kind === 'err' ? Object.assign({}, S.note, S.err)
        : kind === 'ok' ? Object.assign({}, S.note, S.ok) : S.note)

      const GREEN = '#8fcf9f'
      const RED = '#e88585'
      const AMBER = '#e8b565'
      const GREY = 'rgba(140,140,140,0.85)'

      /** Host `status` value -> the one line at the top of the page. */
      function statusLine(view) {
        if (!view) return { color: GREY, text: T.checking }
        const bridge = view.bridge || {}
        const login = view.login || {}
        const account = view.account || {}
        const port = bridge.port ?? '?'
        if (bridge.reachable !== true) {
          return { color: RED, text: '桥没连上（端口 ' + port + '）——点「打开登录窗口」会尝试自动拉起带扩展的 Edge' }
        }
        if (bridge.extensionConnected !== true) {
          return { color: AMBER, text: '桥 ' + port + ' 连上了，但浏览器扩展没接上' }
        }
        if (login.loggedIn === true) {
          const name = login.username || account.username
          return { color: GREEN, text: T.loggedIn + (name ? ' · 账号 ' + name : '') + ' · 桥 ' + port }
        }
        const saved = account.username ? '（账号 ' + account.username + ' 已保存）' : ''
        return { color: GREY, text: T.loggedOut + saved + ' · 桥 ' + port }
      }

      function whenOf(value) {
        if (!value) return ''
        const date = new Date(value)
        if (Number.isNaN(date.getTime())) return ''
        const pad = (number) => String(number).padStart(2, '0')
        return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
          + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
      }

      function YoudaoSection(props) {
        const panel = props.panel
        const [view, setView] = React.useState(null)
        const [username, setUsername] = React.useState('')
        const [password, setPassword] = React.useState('')
        const [busy, setBusy] = React.useState(null)
        const [note, setNote] = React.useState(null)
        const [hint, setHint] = React.useState('')
        const [degraded, setDegraded] = React.useState(null)
        const [reloadKey, setReloadKey] = React.useState(0)

        React.useEffect(function () {
          return panel.subscribe(function () {
            if (panel.available()) setReloadKey((key) => key + 1)
          })
        }, [])

        React.useEffect(function () {
          let closed = false
          setDegraded(null)
          Promise.resolve().then(function () { return panel.status() }).then(function (next) {
            if (closed) return
            setView(next)
            setUsername((next && next.account && next.account.username) || '')
          }).catch(function (error) {
            if (!closed) setDegraded(messageOf(error))
          })
          return function () { closed = true }
        }, [reloadKey])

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
            setNote({ kind: 'ok', text: (value && value.message) || label + '完成' })
            // A failed reload must not turn a successful action into a failure.
            return refresh().catch(function (error) {
              setNote({ kind: 'ok', text: ((value && value.message) || label + '完成') + '（界面刷新失败：' + messageOf(error) + '；可点「刷新」）' })
            })
          }).catch(function (error) {
            setNote({ kind: 'err', text: label + '失败：' + messageOf(error) })
          }).finally(function () { setBusy(null) })
        }

        function save() {
          return run('save', '保存账号', function () {
            return panel.saveAccount({ username: username, password: password }).then(function (value) {
              // Clear immediately: keeping plaintext around makes people think it
              // is "the stored value".
              setPassword('')
              return value ?? { message: '已保存' }
            })
          })
        }

        function openLogin() {
          setBusy('open')
          setNote(null)
          return Promise.resolve().then(function () { return panel.openLogin() }).then(function (value) {
            const result = value || { message: '宿主返回了空结果' }
            if (result.hint) setHint(result.hint)
            // `ok:false` is a normal answer ("window opened, bridge not attached
            // yet") and must be shown as such, not as a thrown failure.
            setNote({
              kind: result.ok === true ? 'ok' : 'err',
              text: (result.ok === true ? '' : '窗口还没就绪：') + (result.message || '窗口已打开，请完成验证'),
            })
            return refresh().catch(function () { return null })
          }).catch(function (error) {
            setNote({ kind: 'err', text: '打开登录窗口失败：' + messageOf(error) })
          }).finally(function () { setBusy(null) })
        }

        function checkLogin() {
          setBusy('check')
          setNote(null)
          return Promise.resolve().then(function () { return panel.checkLogin() }).then(function (value) {
            const result = value || {}
            if (result.loggedIn === true) {
              setNote({
                kind: 'ok',
                text: '已登录' + (result.username ? ' · 账号 ' + result.username : '')
                  + (result.rootId ? '（根目录 ' + result.rootId + '）' : '') + '。现在有道云工具可以直接用了。',
              })
            } else {
              setNote({ kind: 'err', text: '还没登录：' + (result.error || '在那个窗口里登录完成后再点一次') })
            }
            return refresh().catch(function () { return null })
          }).catch(function (error) {
            setNote({ kind: 'err', text: '检测失败：' + messageOf(error) })
          }).finally(function () { setBusy(null) })
        }

        function showHint() {
          return Promise.resolve().then(function () { return panel.restartBridgeHint() }).then(function (value) {
            setHint((value && value.message) || '')
          }).catch(function (error) {
            setNote({ kind: 'err', text: '取排障提示失败：' + messageOf(error) })
          })
        }

        const el = React.createElement
        const locked = busy !== null
        const line = statusLine(view)
        const account = (view && view.account) || {}
        const passwordText = account.hasPassword ? T.passwordSet : T.passwordUnset
        const kids = []
        const row = (key, label, ...rest) => el('div', { key, style: S.row }, el('span', { key: 'l', style: S.label }, label), ...rest)
        const hintLine = (key, text) => el('div', { key, style: S.hint }, text)
        const button = (key, label, onClick, primary) => el('button', {
          key, style: primary ? Object.assign({}, S.btn, S.btnPrimary) : S.btn, disabled: locked, onClick,
        }, label)

        kids.push(el('div', { key: 'title', style: S.title }, T.title))
        if (degraded) {
          kids.push(el('div', { key: 'degraded', style: box('err') },
            panel.available() ? T.readFailed + degraded : T.offline + degraded + '\n' + T.offlineHint))
        }

        // 1. 登录状态
        kids.push(el('div', { key: 'status', style: S.statusRow },
          el('span', { key: 'dot', style: Object.assign({}, S.dot, { background: line.color }) }),
          el('span', { key: 'text', style: { flex: 1, minWidth: 0 } }, line.text),
          el('span', {
            key: 'reload', style: S.linkish,
            onClick: () => { setReloadKey((n) => n + 1); void refresh().catch(function () {}) },
          }, T.refresh)))
        if (view && view.login && view.login.checkedAt) {
          kids.push(hintLine('checked', T.lastChecked + '：' + whenOf(view.login.checkedAt)))
        }
        if (hint) kids.push(el('div', { key: 'hint', style: box('err') }, hint))

        // 2. 账号 / 密码
        kids.push(row('account', T.account, el('input', {
          key: 'i', style: S.input, type: 'text', disabled: locked, value: username,
          autoComplete: 'off', placeholder: T.accountPlaceholder,
          onChange: (ev) => setUsername(ev.target.value),
        })))
        kids.push(row('password', T.password,
          el('span', { key: 'state', style: S.state }, passwordText),
          el('input', {
            key: 'i', style: S.input, type: 'password', disabled: locked, value: password,
            autoComplete: 'new-password', placeholder: T.passwordPlaceholder,
            onChange: (ev) => setPassword(ev.target.value),
          })))
        kids.push(hintLine('cred', T.credHint))

        // 3. 主按钮 / 次按钮
        kids.push(el('div', { key: 'actions', style: S.btnRow },
          button('open', busy === 'open' ? T.opening : T.open, openLogin, true),
          button('check', busy === 'check' ? T.checkingBtn : T.check, checkLogin, true),
          button('save', busy === 'save' ? T.saving : T.save, save)))
        kids.push(el('div', { key: 'actions2', style: Object.assign({}, S.btnRow, { marginTop: 8 }) },
          button('clear', busy === 'clear' ? T.clearing : T.clear, () => run('clear', '清除账号', () => panel.clearAccount())),
          el('span', { key: 'fix', style: S.linkish, onClick: showHint }, T.fix)))

        if (note) kids.push(el('div', { key: 'note', style: box(note.kind) }, note.text))

        // 4. 底部说明
        kids.push(el('div', { key: 'footer', style: S.footer }, T.footer))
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
              console.error('[youdao] remote.$mount failed (host half may not have registered youdao typert invocations yet):', error)
            }
            pending = false
            if (unloaded) void (mounted && mounted())
          })()
          return function () {
            unloaded = true
            if (!pending) void (mounted && mounted())
          }
        }, 'youdao: remote contribution')

        // 2. Wait for the namespace. If it never arrives the page stays in
        //    read-only degraded mode - it still renders.
        ctx.inject(['remote.' + NS], function (scope) {
          holder.service = scope.remote[NS]
          holder.note = null
          for (const listener of [...holder.listeners]) listener()
        })

        // 3. Add the Settings page (the list slot requires an id; `name` must
        //    equal the injected key).
        ctx.slots.inject(SECTION, function () {
          return ctx.slots.register({
            name: SECTION,
            id: 'youdao',
            order: 245,
            label: function () { return '有道云笔记' },
            inject: function () { return { panel: panel } },
          }, YoudaoSection)
        })
      }

      exports.apply = apply
      exports.inject = inject
      return exports
    },
  })
})(typeof window === 'undefined' ? globalThis : window)
