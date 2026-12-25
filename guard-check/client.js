/**
 * guard-check 客户端半边：设置页里两张卡——「频率/归档」与「更新与填补」——外加上次结果。
 *
 * 形状照 `plugins/sentinel/client.js`（真机验过）：惰性 CJS 工厂，注册时只把工厂交给
 * `window.__ModuleLoader__`；没有 ES import、没有 JSX，React 由宿主外壳提供，是唯一允许的 require。
 *
 * 只有两个宿主方法：`status`（只读）与 `save`（唯一的写动作，两组字段共用这一条通道）。
 * 下面的 `REMOTE` 必须与 `src/panel.js` 的 `panelInvocations()` 一一对应——漂了就是
 * "页面在、保存没反应"。新增字段只扩这两份载荷与 `EDITABLE_FIELDS`，不新造通道。
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-guard-check',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')

    const NS = 'guardCheck'
    const PKG = 'dsh-plugin-guard-check'
    const SECTION = 'settings.section'

    const T = {
      nav: '第三方自检',
      title: '第三方插件自检（guard-check）',
      intro:
        '到点自动起一个独立会话，跑 tools/plugin-guard.mjs 的检查（版本·文件·指纹·外呼域名 + 入口/状态探针），' +
        '把结论留在会话里，跑完自动归档。命令行检查由插件自己执行，不花模型 token。',
      mode: '频率',
      off: '关闭',
      boot: '每次开机',
      daily: '每天',
      weekly: '每周',
      hour: '几点（0-23）',
      weekday: '星期几',
      weekdayNames: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
      archive: '跑完自动归档会话',
      save: '保存',
      saving: '正在保存…',
      saved: '已保存',
      reload: '重新读取',
      reading: '正在读取…',
      lastRun: '上次运行：',
      never: '还没跑过',
      paused: '已暂停',
      failures: '连续失败 ',
      nextRun: '现在该跑吗：',
      due: '该跑',
      notDue: '不跑',
      unavailable: '宿主半边还没就绪：这一页现在只能看，不能改。',
      file: '设置文件：',
      note: '归档是「从工作区分组里隐藏」（宿主原生 archiveSession），不是删除；会话文件仍在磁盘上，可取消归档。',
      // —— 「更新与填补」分组 ——
      groupUpdate: '更新与填补',
      updateIntro:
        '有新版先下载并预审，预审不过不装；包损坏且作者长期没发布时，可以起一个会话取源码自建填补。',
      autoUpdate: '有新版就自动更新',
      updateScope: '自动升级范围',
      scopePatch: '只补丁',
      scopeMinor: '补丁 + 次版本',
      scopeAny: '含大版本',
      staleDays: '多久没发布算无人维护（天）',
      autoReplace: '损坏且无人维护时自建填补',
      maxUpdates: '每轮最多更新（个）',
      maxReplacements: '每轮最多起自建会话（个）',
      retryAfterDays: '失败后多少天内不再碰（天）',
      // —— 版本不一致插件管理（2026-12-22）——
      groupMismatch: '版本不一致插件管理',
      mismatchIntro:
        '只列「版本不符合当前 DSH 运行时」的已装插件；作者发了新版或版本符合后自动移出列表（对应豁免也会被自动撤销）。每条都可以手动启用或关闭：启用走宿主原生精确版本豁免（崩了由 crash-guard 只隔离它），关闭会同时撤销它的豁免。',
      mismatchEmpty: '没有版本不符合当前 DSH 的已装插件。',
      mismatchRead: '刷新列表',
      mismatchEnable: '启用',
      mismatchDisable: '关闭',
      mismatchMissing: '缺导出/包，启用也会失败',
      mismatchQuarantined: '崩溃后被隔离',
      mismatchWorking: '处理中…',
      mismatchNoRuntime: '读不到当前 DSH 版本',
      // —— DSH 更新前预检（0.10.0）：点击 Web 侧更新指示按钮时先弹这一张 ——
      pfTitle: 'DSH 更新前预检',
      pfChecking: '正在检查已启用插件与新版本的兼容性…',
      pfSub: '当前 DSH {from} → 目标版本 {to}',
      pfOnHead: '已启用 · 可能被版本门槛挡住（{n}）',
      pfOffHead: '已关闭 · 同样不满足新版本，更新后仍保持关闭（{n}）',
      pfNone: '已启用插件里没有发现会被版本门槛挡住的项目。',
      pfNote: '只检查版本门槛：插件 manifest 的 engines.dsh 与 @deepseek-ai/dsh* peer（与宿主同一套 semver 规则，预发布标签同样参与）；不保证运行时 API 兼容。',
      pfError: '预检没有完成：',
      pfCancel: '暂不更新',
      pfProceed: '仍然更新',
      pfFoot: '「暂不更新」什么都不改；「仍然更新」才继续 DSH 自己的更新流程。',
    }

    /**
     * 「更新与填补」这组字段的合同默认值与区间：与 `src/panel.js` 的
     * `UPDATE_DEFAULTS` / `UPDATE_RANGES` 一致。宿主总会补齐这些字段；
     * 这里再用同一份兜底，是为了老宿主/未归一化时页面也不崩。
     */
    const U = {
      autoUpdate: true,
      updateScope: 'any',
      staleDays: 7,
      autoReplace: true,
      maxUpdates: 3,
      maxReplacements: 1,
      retryAfterDays: 7,
    }
    const SCOPES = ['patch', 'minor', 'any']

    const S = {
      wrap: { padding: '4px 2px', font: '13px/1.6 system-ui, "Microsoft YaHei", sans-serif' },
      title: { fontSize: '15px', fontWeight: 600, margin: '2px 0 6px' },
      intro: { opacity: 0.75, margin: '0 0 10px' },
      section: { borderTop: '1px solid rgba(127,127,127,0.25)', paddingTop: '10px', marginTop: '12px' },
      sectionTitle: { fontWeight: 600, fontSize: '13.5px', margin: '0 0 6px' },
      check: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer' },
      row: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', margin: '8px 0' },
      label: { minWidth: '160px', opacity: 0.85 },
      input: {
        padding: '4px 8px',
        borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.4)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
      },
      wide: { flex: '1 1 320px', minWidth: '240px' },
      btn: {
        padding: '4px 12px',
        borderRadius: '6px',
        border: '1px solid rgba(127,127,127,0.4)',
        background: 'rgba(64,128,255,0.15)',
        color: 'inherit',
        cursor: 'pointer',
        font: 'inherit',
      },
      muted: { opacity: 0.7 },
      ok: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(64,160,96,0.12)' },
      err: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(220,80,80,0.12)' },
    }

    const disabledStyle = (base) => Object.assign({}, base, { opacity: 0.5 })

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

    const REMOTE = Object.freeze({
      package: PKG,
      descriptors: Object.freeze([descriptor('status', ['request']), descriptor('save', ['request']), descriptor('mismatch', ['request']), descriptor('mismatch_set', ['request']), descriptor('preflight', ['request'])]),
    })

    /** 原生 select 弹层跟 `color-scheme` 走，不认我们的 background/color：用探针量主题。 */
    function detectScheme() {
      try {
        if (typeof document === 'undefined' || !document.body || typeof getComputedStyle !== 'function') return ''
        const probe = document.createElement('span')
        probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--dsw-alias-label-primary)'
        document.body.appendChild(probe)
        const rgb = (getComputedStyle(probe).color || '').match(/\d+(\.\d+)?/g)
        document.body.removeChild(probe)
        if (!rgb || rgb.length < 3) return ''
        const parts = rgb.slice(0, 3).map(Number)
        return (0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]) > 140 ? 'dark' : 'light'
      } catch (error) {
        return ''
      }
    }

    /** 数字字段：非数字退回 fallback，其余四舍五入并夹到 [min,max]（与宿主区间同一套）。 */
    function clampInt(value, fallback, min, max) {
      const n = Number(value)
      if (!Number.isFinite(n)) return fallback
      return Math.min(max, Math.max(min, Math.round(n)))
    }

    /** 布尔字段：只认真布尔与 'true'/'false'，其余退回 fallback。 */
    function boolOr(value, fallback) {
      if (value === true || value === false) return value
      if (value === 'true') return true
      if (value === 'false') return false
      return fallback
    }

    function messageOf(error) {
      if (!error) return '未知错误'
      return error.message ? String(error.message) : String(error)
    }

    /**
     * 解信封。**必须容忍多种形状**：网关可能把宿主返回的 `{ok,value}` 再包一层，也可能
     * 以 JSON 字符串送达。只剥一层就会拿到 `{ok,value}` 本体，页面上一读 `value.settings`
     * 就炸成 "Cannot read properties of undefined (reading 'mode')"（2026-11-03 真机踩过）。
     */
    function unwrap(result) {
      let current = result
      for (let depth = 0; depth < 4; depth += 1) {
        if (typeof current === 'string') {
          try {
            current = JSON.parse(current)
          } catch {
            throw new Error('bad-payload：宿主返回的不是 JSON：' + current.slice(0, 120))
          }
          continue
        }
        if (current && current.ok === false) {
          const err = current.error
          throw new Error(err ? (err.code || '?') + '：' + (err.message || '') : '宿主返回了失败信封')
        }
        if (current && current.ok === true && Object.prototype.hasOwnProperty.call(current, 'value')) {
          current = current.value
          continue
        }
        break
      }
      if (current === undefined || current === null) throw new Error('empty-response：宿主返回了空响应')
      return current
    }

    function makePanel(holder) {
      function service() {
        if (!holder.service) throw new Error(T.unavailable)
        return holder.service
      }
      return {
        available: function () { return Boolean(holder.service) },
        subscribe: function (listener) {
          holder.listeners.add(listener)
          return function () { holder.listeners.delete(listener) }
        },
        read: function (request) { return Promise.resolve(service().status(request)).then(unwrap) },
        save: function (request) { return Promise.resolve(service().save(request)).then(unwrap) },
        mismatch: function (request) { return Promise.resolve(service().mismatch(request)).then(unwrap) },
        mismatch_set: function (request) { return Promise.resolve(service().mismatch_set(request)).then(unwrap) },
        preflight: function (request) { return Promise.resolve(service().preflight(request)).then(unwrap) },
      }
    }

    // ---------- DSH 更新前预检（0.10.0）----------
    // 宿主 Desktop 的更新流程（检查/下载/安装）全在主进程、原生对话框里完成，Web 插件没有拦截主进程的扩展点；
    // 能在「点击更新选项」这一刻先停下来的唯一入口是设置通用页渲染在侧栏的更新指示按钮（DesktopUpdateIndicator）。
    // 这里在 window 捕获阶段接住它的点击：先问宿主预检目标版本，再弹本插件的确认框；选「暂不更新」就不发 IPC，
    // 选「仍然更新」才调用 preload 暴露的同一个 dshDesktop.updates.open()。原生菜单「检查更新」与强制更新不经过这里。
    const V = 'var(--dsw-alias-', C = function (name, fallback) { return V + name + ', ' + fallback + ')' }
    const G = {
      mask: { position: 'fixed', inset: 0, zIndex: 4000, pointerEvents: 'auto', background: C('bg-mask-1', 'rgba(0,0,0,.45)'), display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px', boxSizing: 'border-box' },
      dialog: { width: '600px', maxWidth: '94vw', maxHeight: '82vh', overflow: 'auto', boxSizing: 'border-box', padding: '16px 18px', borderRadius: '12px', border: '1px solid ' + C('border-l2', 'rgba(127,127,127,.35)'), background: C('bg-layer-3', '#1f1f22'), color: C('label-primary', '#ffffff'), boxShadow: 'var(--dsw-elevation-prominent, 0 8px 24px rgba(0,0,0,.35))', font: '13px/1.6 var(--dsw-font-family, system-ui, "Microsoft YaHei", sans-serif)' },
      title: { fontSize: '15px', fontWeight: 600, margin: '0 0 2px' },
      muted: { opacity: 0.68, fontSize: '12px' },
      head: { fontSize: '13px', fontWeight: 600, margin: '12px 0 4px' },
      row: { padding: '6px 8px', margin: '4px 0', borderRadius: '8px', border: '.5px solid ' + C('border-l2', 'rgba(127,127,127,.35)'), background: C('bg-layer-2', 'rgba(127,127,127,.08)') },
      box: { padding: '8px 10px', margin: '10px 0', borderRadius: '8px', border: '.5px solid ' + C('state-success-primary', '#4f9d69') },
      errBox: { padding: '8px 10px', margin: '10px 0', borderRadius: '8px', border: '.5px solid ' + C('state-error-primary', '#e88585'), whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      actions: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '14px' },
      btn: { padding: '5px 14px', borderRadius: '6px', border: '1px solid ' + C('border-l2', 'rgba(127,127,127,.45)'), background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      // 主按钮跟宿主 Button 的 primary 同一对令牌：底 `button-primary-fill`（日间近黑、夜间近白）
      // 必须配 `label-primary-foreground`（日间白、夜间深色），不能写死 #ffffff——
      // 之前写死白字 + brand-primary，夜间就是白底白字一整块白。也可以换成蓝色 info 系列，但别单用白字压近白底。
      primary: { padding: '5px 14px', borderRadius: '6px', border: '1px solid transparent', background: C('button-primary-fill', '#1b1b1c'), color: C('label-primary-foreground', '#ffffff'), cursor: 'pointer', font: 'inherit' },
    }

    function createGateStore() {
      function initial() { return { open: false, phase: 'idle', data: null, error: '' } }
      let state = initial()
      const listeners = new Set()
      const emit = function () { for (const listener of [...listeners]) listener() }
      return {
        get: function () { return state },
        set: function (patch) { state = Object.assign({}, state, patch); emit() },
        subscribe: function (listener) { listeners.add(listener); return function () { listeners.delete(listener) } },
        close: function () { state = initial(); emit() },
      }
    }

    function desktopUpdates() {
      try {
        const d = globalThis.dshDesktop
        return d && d.protocolVersion === 1 && d.updates ? d.updates : null
      } catch (error) {
        return null
      }
    }

    /** 只认宿主 DesktopUpdateIndicator 渲染的按钮：带 aria-label / aria-disabled 的 `<hash>_indicator` 按钮。 */
    function updateButtonOf(target) {
      try {
        const btn = target && typeof target.closest === 'function' ? target.closest('button') : null
        if (!btn || !btn.hasAttribute('aria-disabled') || btn.getAttribute('aria-disabled') === 'true' || !btn.getAttribute('aria-label')) return null
        const tokens = typeof btn.className === 'string' ? btn.className.trim().split(' ') : []
        return tokens.some(function (t) { return t.length > '_indicator'.length && t.slice(-'_indicator'.length) === '_indicator' }) ? btn : null
      } catch (error) {
        return null
      }
    }

    function makeGateOverlay(holder) {
      const el = React.createElement
      let ReactDOM = null
      try { ReactDOM = require('react-dom') } catch (error) { ReactDOM = null }
      return function GuardPreflightOverlay() {
        const [state, setState] = React.useState(function () { return holder.gate.get() })
        React.useEffect(function () { return holder.gate.subscribe(function () { setState(holder.gate.get()) }) }, [])
        React.useEffect(function () {
          if (!state.open) return undefined
          function onKey(ev) { if (ev.key === 'Escape') holder.gate.close() }
          window.addEventListener('keydown', onKey, true)
          return function () { window.removeEventListener('keydown', onKey, true) }
        }, [state.open])
        if (!state.open) return null
        const data = state.data
        const rows = data && Array.isArray(data.rows) ? data.rows : []
        const on = rows.filter(function (r) { return r.enabled })
        const off = rows.filter(function (r) { return !r.enabled })
        const viewRow = function (r) {
          const detail = r.problem ? r.message : Object.keys(r.unmet || {}).map(function (k) { return k + ' 当前声明 ' + JSON.stringify(r.unmet[k]) }).join('；')
          const hint = r.problem ? '' : r.fix === 'adapt' ? '本机 link 插件：更新后 guard-check 的版本适配可自动把新版本并进它的 peer 范围' : '版本门槛不放行：要等作者新版，或更新后在「版本不一致插件管理」里手动启用'
          return el('div', { key: r.name, style: G.row },
            el('div', { style: { fontWeight: 500, wordBreak: 'break-word' } }, r.name + '@' + (r.version || '?')),
            el('div', { style: { opacity: 0.85, wordBreak: 'break-word' } }, detail),
            hint ? el('div', { style: G.muted }, hint) : null)
        }
        const body = [el('div', { style: G.title, key: 't' }, T.pfTitle)]
        if (data && data.targetVersion) body.push(el('div', { style: G.muted, key: 's' }, T.pfSub.replace('{from}', data.currentVersion || '?').replace('{to}', data.targetVersion)))
        if (state.phase === 'checking') {
          body.push(el('div', { style: { margin: '14px 0' }, key: 'c' }, T.pfChecking))
        } else if (state.phase === 'error') {
          body.push(el('div', { style: G.errBox, key: 'e' }, T.pfError + (state.error || '')))
        } else if (state.phase === 'ready') {
          if (on.length) {
            body.push(el('div', { style: G.head, key: 'oh' }, T.pfOnHead.replace('{n}', String(on.length))))
            for (const r of on) body.push(viewRow(r))
          } else {
            body.push(el('div', { style: G.box, key: 'none' }, T.pfNone))
          }
          if (off.length) {
            body.push(el('div', { style: G.head, key: 'fh' }, T.pfOffHead.replace('{n}', String(off.length))))
            for (const r of off) body.push(viewRow(r))
          }
          body.push(el('div', { style: Object.assign({}, G.muted, { marginTop: '10px' }), key: 'n' }, T.pfNote))
        }
        if (state.phase !== 'checking') body.push(el('div', { style: Object.assign({}, G.muted, { marginTop: '8px' }), key: 'foot' }, T.pfFoot))
        body.push(el('div', { style: G.actions, key: 'a' },
          el('button', { type: 'button', style: G.btn, autoFocus: true, 'data-guard-action': 'cancel', onClick: function () { holder.gate.close() } }, T.pfCancel),
          el('button', { type: 'button', style: state.phase === 'checking' ? Object.assign({}, G.primary, { opacity: 0.5 }) : G.primary, disabled: state.phase === 'checking', 'data-guard-action': 'proceed', onClick: function () { holder.proceed() } }, T.pfProceed)))
        const card = el('div', { style: G.mask, role: 'presentation', onClick: function (ev) { if (ev.target === ev.currentTarget) holder.gate.close() } },
          el('div', { style: G.dialog, role: 'dialog', 'aria-modal': 'true', 'aria-label': T.pfTitle }, body))
        return ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body ? ReactDOM.createPortal(card, document.body) : card
      }
    }

    function makeSection(holder) {
      const panel = makePanel(holder)

      return function GuardCheckSection() {
        const [view, setView] = React.useState(null)
        const [form, setForm] = React.useState(null)
        const [busy, setBusy] = React.useState('')
        const [note, setNote] = React.useState(null)
        const [mismatch, setMismatch] = React.useState({ loading: true, runtime: '', items: [], error: null })
        const [mismatchBusy, setMismatchBusy] = React.useState('')
        const [, setServiceTick] = React.useState(0)
        // 夜间模式下原生下拉会是「白底白字」：弹层只认 color-scheme，
        // 所以既给 select 设 colorScheme，也给每个 option 补主题底色与文字色。
        const [scheme] = React.useState(detectScheme)
        const selStyle = Object.assign({}, S.input, scheme ? { colorScheme: scheme } : null)
        const optStyle = scheme === 'dark'
          ? { background: 'var(--dsw-alias-bg-overlay, #1f1f22)', color: 'var(--dsw-alias-label-primary, #eee)' }
          : null

        React.useEffect(function () {
          return panel.subscribe(function () { setServiceTick(function (n) { return n + 1 }) })
        }, [])

        function load() {
          if (!panel.available()) {
            setNote({ kind: 'info', text: T.unavailable })
            return
          }
          setBusy('read')
          Promise.resolve()
            .then(function () { return panel.read({}) })
            .then(function (value) {
              // 形状不对时把收到的原样显示出来，而不是在 `value.settings.x` 上崩掉——
              // 崩掉的报错（"reading 'mode'"）对排查没有任何信息量。
              if (!value || !value.settings || typeof value.settings.mode !== 'string') {
                let shown = ''
                try {
                  shown = JSON.stringify(value).slice(0, 300)
                } catch {
                  shown = String(value)
                }
                setNote({ kind: 'err', text: 'payload-unexpected：宿主返回的形状不对 → ' + shown })
                return
              }
              setView(value)
              setForm({
                mode: value.settings.mode,
                hour: value.settings.hour,
                weekday: value.settings.weekday,
                archive: value.settings.archive,
                // 「更新与填补」：宿主（src/panel.js 的 updateFields）总会补齐；
                // 缺字段时按合同默认值兜底，页面不会因为 undefined 崩掉。
                autoUpdate: boolOr(value.settings.autoUpdate, U.autoUpdate),
                updateScope: SCOPES.indexOf(value.settings.updateScope) >= 0
                  ? value.settings.updateScope
                  : U.updateScope,
                staleDays: clampInt(value.settings.staleDays, U.staleDays, 1, 90),
                autoReplace: boolOr(value.settings.autoReplace, U.autoReplace),
                maxUpdates: clampInt(value.settings.maxUpdates, U.maxUpdates, 1, 10),
                maxReplacements: clampInt(value.settings.maxReplacements, U.maxReplacements, 1, 3),
                retryAfterDays: clampInt(value.settings.retryAfterDays, U.retryAfterDays, 1, 30),
              })
              setNote(null)
            })
            .catch(function (error) { setNote({ kind: 'err', text: messageOf(error) }) })
            .then(function () { setBusy('') })
        }

        React.useEffect(load, [holder.service])

        function loadMismatch() {
          if (!panel.available()) { setMismatch({ loading: false, runtime: '', items: [], error: T.unavailable }); return }
          setMismatch(function (cur) { return Object.assign({}, cur, { loading: true, error: null }) })
          Promise.resolve()
            .then(function () { return panel.mismatch({}) })
            .then(function (value) {
              if (!value || typeof value.runtimeVersion !== 'string' || !Array.isArray(value.items)) {
                setMismatch({ loading: false, runtime: '', items: [], error: 'payload-unexpected' })
                return
              }
              setMismatch({ loading: false, runtime: value.runtimeVersion, items: value.items, error: null })
            })
            .catch(function (error) { setMismatch(function (cur) { return Object.assign({}, cur, { loading: false, error: messageOf(error) }) }) })
        }

        React.useEffect(loadMismatch, [holder.service])

        function setMismatchItem(name, enabled) {
          if (mismatchBusy) return
          setMismatchBusy(name)
          setNote(null)
          Promise.resolve()
            .then(function () { return panel.mismatch_set({ name: name, enabled: enabled === true }) })
            .then(function (value) {
              setNote({ kind: 'ok', text: (enabled ? '已启用 ' : '已关闭 ') + name + (value && value.exempted ? '（已走精确版本豁免）' : '') })
              loadMismatch()
            })
            .catch(function (error) { setNote({ kind: 'err', text: messageOf(error) }) })
            .then(function () { setMismatchBusy('') })
        }

        function update(field, value) {
          setForm(function (current) { return Object.assign({}, current, { [field]: value }) })
        }

        function save() {
          if (!form) return
          setBusy('save')
          Promise.resolve()
            .then(function () { return panel.save(form) })
            .then(function () {
              setNote({ kind: 'ok', text: T.saved })
              load()
            })
            .catch(function (error) { setNote({ kind: 'err', text: messageOf(error) }) })
            .then(function () { setBusy('') })
        }

        const children = []
        children.push(React.createElement('div', { style: S.title }, T.title))
        children.push(React.createElement('div', { style: S.intro }, T.intro))

        if (note) {
          children.push(React.createElement('div', { style: note.kind === 'err' ? S.err : S.ok, key: 'note' }, note.text))
        }

        if (!form && !note) {
          children.push(React.createElement('div', { style: S.muted }, T.reading))
          return React.createElement('div', { style: S.wrap }, children)
        }

        if (form) {
          const disabled = busy !== '' || !panel.available()
          const mode = form.mode
          const modeSelect = React.createElement(
            'select',
            {
              style: selStyle,
              value: mode,
              disabled: disabled,
              onChange: function (event) { update('mode', event.target.value) },
            },
            React.createElement('option', { value: 'off', style: optStyle }, T.off),
            React.createElement('option', { value: 'boot', style: optStyle }, T.boot),
            React.createElement('option', { value: 'daily', style: optStyle }, T.daily),
            React.createElement('option', { value: 'weekly', style: optStyle }, T.weekly),
          )

          const numberInput = function (field, min, max) {
            return React.createElement('input', {
              type: 'number',
              min: min,
              max: max,
              step: 1,
              style: Object.assign({}, S.input, { width: '90px' }),
              value: String(form[field]),
              disabled: disabled,
              onChange: function (event) {
                const raw = event.target.value
                // 清空输入框时先不动表单（否则会写入 NaN / 0），等下一次输入
                if (raw === '') return
                // 与宿主同一套区间：改的时候就夹，不让越界值有机会被发出去
                update(field, clampInt(raw, form[field], min, max))
              },
            })
          }

          const checkRow = function (field, label) {
            return React.createElement('div', { style: S.row, key: field },
              React.createElement('label', { style: S.check },
                React.createElement('input', {
                  type: 'checkbox',
                  checked: form[field] === true,
                  disabled: disabled,
                  onChange: function (event) { update(field, event.target.checked) },
                }),
                React.createElement('span', null, label)))
          }

          const numberRow = function (field, label, min, max) {
            return React.createElement('div', { style: S.row, key: field },
              React.createElement('span', { style: S.label }, label),
              numberInput(field, min, max),
              React.createElement('span', { style: S.muted }, min + '~' + max))
          }

          const scopeSelect = React.createElement('select', {
            style: selStyle,
            value: form.updateScope,
            disabled: disabled,
            onChange: function (event) { update('updateScope', event.target.value) },
          },
            React.createElement('option', { value: 'patch', style: optStyle }, T.scopePatch),
            React.createElement('option', { value: 'minor', style: optStyle }, T.scopeMinor),
            React.createElement('option', { value: 'any', style: optStyle }, T.scopeAny),
          )

          children.push(React.createElement('div', { style: S.section, key: 'freq' },
            React.createElement('div', { style: S.row },
              React.createElement('span', { style: S.label }, T.mode),
              modeSelect,
              mode === 'daily' || mode === 'weekly'
                ? React.createElement('span', { style: S.row },
                  React.createElement('span', { style: S.muted }, T.hour),
                  numberInput('hour', 0, 23))
                : null,
              mode === 'weekly'
                ? React.createElement('span', { style: S.row },
                  React.createElement('span', { style: S.muted }, T.weekday),
                  React.createElement('select', {
                    style: selStyle,
                    value: String(form.weekday),
                    disabled: disabled,
                    onChange: function (event) { update('weekday', Number(event.target.value)) },
                  }, T.weekdayNames.map(function (name, index) {
                    return React.createElement('option', { value: String(index), key: name, style: optStyle }, name)
                  })))
                : null,
            ),
            React.createElement('div', { style: S.row },
              React.createElement('label', { style: S.label },
                React.createElement('input', {
                  type: 'checkbox',
                  checked: form.archive === true,
                  disabled: disabled,
                  onChange: function (event) { update('archive', event.target.checked) },
                }),
                ' ' + T.archive,
              ),
            ),
            React.createElement('div', { style: S.row },
              React.createElement('button', {
                style: disabled ? disabledStyle(S.btn) : S.btn,
                disabled: disabled,
                onClick: save,
              }, busy === 'save' ? T.saving : T.save),
              React.createElement('button', {
                style: S.input,
                disabled: disabled,
                onClick: load,
              }, T.reload),
            ),
          ))

          // 「更新与填补」：只加一个分组，上面的频率卡片原样不动；保存仍走同一个 save 通道。
          children.push(React.createElement('div', { style: S.section, key: 'update' },
            React.createElement('div', { style: S.sectionTitle }, T.groupUpdate),
            React.createElement('div', { style: S.intro }, T.updateIntro),
            checkRow('autoUpdate', T.autoUpdate),
            React.createElement('div', { style: S.row, key: 'scope' },
              React.createElement('span', { style: S.label }, T.updateScope),
              scopeSelect),
            numberRow('staleDays', T.staleDays, 1, 90),
            checkRow('autoReplace', T.autoReplace),
            numberRow('maxUpdates', T.maxUpdates, 1, 10),
            numberRow('maxReplacements', T.maxReplacements, 1, 3),
            numberRow('retryAfterDays', T.retryAfterDays, 1, 30),
            React.createElement('div', { style: S.row, key: 'updateActions' },
              React.createElement('button', {
                style: disabled ? disabledStyle(S.btn) : S.btn,
                disabled: disabled,
                onClick: save,
              }, busy === 'save' ? T.saving : T.save),
              React.createElement('button', {
                style: S.input,
                disabled: disabled,
                onClick: load,
              }, T.reload),
            ),
          ))

          children.push(React.createElement('div', { style: S.section, key: 'state' },
            React.createElement('div', null, T.lastRun, view && view.state.lastRunAt ? view.state.lastRunAt : T.never),
            view && view.state.paused
              ? React.createElement('div', { style: S.err }, T.paused + '：' + (view.state.pausedReason || ''))
              : null,
            view && view.state.consecutiveFailures > 0
              ? React.createElement('div', { style: S.muted }, T.failures + view.state.consecutiveFailures + ' 次')
              : null,
            React.createElement('div', null,
              T.nextRun,
              view && view.plan.due ? T.due : T.notDue,
              view && view.plan.reason ? '（' + view.plan.reason + '）' : ''),
            view ? React.createElement('div', { style: S.muted }, T.file + view.settingsFile) : null,
            React.createElement('div', { style: S.muted }, T.note),
          ))
        }

        // 版本不一致插件管理（2026-12-22）：放在 form 之外——没有设置页半身时也能看列表。
        const mRows = []
        mRows.push(React.createElement('div', { style: S.sectionTitle, key: 'mt' }, T.groupMismatch))
        mRows.push(React.createElement('div', { style: S.intro, key: 'mi' }, T.mismatchIntro))
        if (mismatch.error) {
          mRows.push(React.createElement('div', { style: S.err, key: 'me' }, mismatch.error))
        } else if (mismatch.loading) {
          mRows.push(React.createElement('div', { style: S.muted, key: 'ml' }, T.reading))
        } else if (!mismatch.items.length) {
          mRows.push(React.createElement('div', { style: S.muted, key: 'mn' }, T.mismatchEmpty))
        } else {
          mRows.push(React.createElement('div', { style: S.muted, key: 'mv' }, '当前 DSH ' + mismatch.runtime + ' · ' + mismatch.items.length + ' 个版本不符合'))
          for (const item of mismatch.items) {
            const working = mismatchBusy === item.name
            mRows.push(React.createElement('div', { style: S.row, key: 'm-' + item.name },
              React.createElement('span', { style: { minWidth: '220px' } }, item.name + ' @ ' + (item.version || '?') + (item.quarantined ? ' ⚠ ' + T.mismatchQuarantined : '')),
              React.createElement('span', { style: S.muted }, (item.enabled ? '当前：启用' : '当前：关闭') + (item.exempted ? '（豁免生效）' : '') + ' · ' + item.probe),
              item.canEnable === false
                ? React.createElement('span', { style: S.err, key: 'x' }, T.mismatchMissing)
                : React.createElement('button', {
                  style: Object.assign({}, S.btn, item.enabled ? { opacity: 0.85 } : {}),
                  disabled: Boolean(mismatchBusy),
                  onClick: function () { setMismatchItem(item.name, !item.enabled) },
                }, working ? T.mismatchWorking : (item.enabled ? T.mismatchDisable : T.mismatchEnable))))
          }
        }
        mRows.push(React.createElement('div', { style: S.row, key: 'mr' },
          React.createElement('button', { style: S.input, disabled: mismatch.loading, onClick: loadMismatch }, T.mismatchRead)))
        children.push(React.createElement('div', { style: S.section, key: 'mismatch' }, mRows))

        return React.createElement('div', { style: S.wrap }, children)
      }
    }

    const inject = ['slots', 'remote']

    function apply(ctx) {
      const holder = { service: null, listeners: new Set(), gate: createGateStore(), proceed: null }
      const Section = makeSection(holder)
      const GateOverlay = makeGateOverlay(holder)
      const panelApi = makePanel(holder)

      async function runPreflight() {
        holder.gate.set({ open: true, phase: 'checking', data: null, error: '' })
        try {
          const updates = desktopUpdates()
          if (!updates) throw new Error(T.unavailable)
          const status = await updates.status()
          if (status && status.configurationError) { holder.gate.close(); return }
          let channel = 'stable'
          try {
            const channels = updates.channels && typeof updates.channels.get === 'function' ? await updates.channels.get() : null
            if (channels && typeof channels.channel === 'string') channel = channels.channel
          } catch (error) { channel = 'stable' }
          const value = await panelApi.preflight(Object.assign({ targetVersion: status && typeof status.version === 'string' ? status.version : '' }, { channel: channel }))
          holder.gate.set({ open: true, phase: 'ready', data: value, error: '' })
        } catch (error) {
          holder.gate.set({ open: true, phase: 'error', data: null, error: messageOf(error) })
        }
      }
      holder.proceed = function () {
        const updates = desktopUpdates()
        holder.gate.close()
        if (!updates || typeof updates.open !== 'function') return
        Promise.resolve().then(function () { return updates.open() }).catch(function (error) {
          holder.gate.set({ open: true, phase: 'error', data: null, error: messageOf(error) })
        })
      }

      ctx.slots.inject('shell.overlay', function () {
        return ctx.slots.register({ name: 'shell.overlay', id: 'guard-preflight-gate' }, GateOverlay)
      })

      ctx.effect(function () {
        if (typeof window === 'undefined' || !desktopUpdates()) return undefined
        function onClick(ev) {
          if (ev.defaultPrevented || ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return
          if (!updateButtonOf(ev.target)) return
          ev.preventDefault()
          ev.stopImmediatePropagation()
          ev.stopPropagation()
          void runPreflight()
        }
        window.addEventListener('click', onClick, true)
        return function () { window.removeEventListener('click', onClick, true) }
      }, 'guard-check: desktop update preflight gate')

      ctx.effect(function () {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async function () {
          try {
            mounted = await ctx.remote.$mount(REMOTE)
          } catch (error) {
            console.error('[guard-check] remote.$mount 失败（宿主半边可能还没注册 guardCheck 的 typert invocations）：', error)
          }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return function () {
          unloaded = true
          if (!pending) void (mounted && mounted())
        }
      }, 'guard-check: remote contribution')

      ctx.inject(['remote.' + NS], function (scope) {
        holder.service = scope.remote[NS]
        for (const listener of [...holder.listeners]) listener()
      })

      ctx.slots.inject(SECTION, function () {
        return ctx.slots.register({
          name: SECTION,
          id: 'guard-check',
          order: 280,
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
