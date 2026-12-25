/**
 * dsh-plugin-delegate — 客户端半边：会话头部的「多子任务」三档按钮 + 快捷键。
 *
 * 2026-11-16 的需求：
 * 子智能体的数量不固定，按档次分为关闭、加速、加急三档……
 * 交互上类似便捷插入关键词，使用者的体感就是按键选档次。
 *
 * 所以这里是**三档**，不是开关：
 *
 *   off（关闭，默认） → speed（加速） → rush（加急） → off …
 *
 * 两个入口：
 *   1. 会话头部右上的按钮，点一下**进一档**（循环）；槽位是 `scope: "session"`，props 自带
 *      `sessionId`，所以每个会话各显示各的档次——改一个不会改到别的会话。
 *   2. 键盘：`Ctrl+Alt+M` 循环，`Ctrl+Alt+1/2/3` 直选关闭/加速/加急。
 *      取"主视图里的会话"的办法与 restart-button 相同：`sessions.list.getSnapshot().byId` 里
 *      `retainedBy.mainView > 0` 的那条；取不到就退回"最近挂载的头部按钮"，再取不到就**不响应**
 *      （宁可不动，也不改错会话）。
 *
 * 状态真相在宿主（`<DSH_HOME>/delegate/sessions.json`），这里只经 `api/delegate.mode`
 * 读回与写回；客户端不缓存"真相"，只缓存一次请求的结果用于渲染。
 *
 * 为什么不用宿主的 `ctx.shortcuts` 注册表：它在 `@deepseek-ai/dsh-client-shortcuts` 里确实存在，
 * 但本项目没有任何插件在**动态客户端半边**（`window.__ModuleLoader__` 这种形态）里用过它，
 * 注册契约里的 `defaults` 需要同时给六个平台键，写错会让整个客户端半边装配失败——
 * 那意味着按钮也不出现。这里用 `Ctrl+Alt+…` 的裸监听：这类组合不与打字冲突，
 * 且按宿主自己的绑定规则（`isWebBindingAllowed`：primary + alt 两键合法）将来可以原样搬进注册表。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-delegate',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')

    const PKG = 'dsh-plugin-delegate'
    const ROUTE = 'api/delegate.mode'
    const STYLE_ID = `${PKG}/mode.css`

    /** 三档的顺序即循环顺序。内部值仍是 off（存储/API 不变，省一次数据迁移），显示名是「默认」。 */
    const LEVELS = ['off', 'speed', 'rush']
    const LABEL = '多子任务'
    const TEXT = { off: `${LABEL} · 默认`, speed: `${LABEL} · 加速`, rush: `${LABEL} · 加急` }
    const NEXT_HINT = {
      off: 'Ctrl+Alt+M 或点击 → 加速',
      speed: 'Ctrl+Alt+M 或点击 → 加急',
      rush: 'Ctrl+Alt+M 或点击 → 默认',
    }
    const TITLE = {
      off: `${LABEL}：默认（绿色 · 不强调派不派子智能体，模型自己判断；只影响当前会话）· ${NEXT_HINT.off} · Ctrl+Alt+1/2/3 直选`,
      speed: `${LABEL}：加速（黄色 · 判为该拆时派 ≥2、一般 2–3 片，只影响当前会话）· ${NEXT_HINT.speed} · Ctrl+Alt+1/2/3 直选`,
      rush: `${LABEL}：加急（红色 · 判据更早触发、派 ≥3、一般 3–6 片，只影响当前会话）· ${NEXT_HINT.rush} · Ctrl+Alt+1/2/3 直选`,
    }

    //#region styles
    /**
     * 三档三种颜色（使用者指定）：**关闭 = 绿、加速 = 黄、加急 = 红**。
     * 颜色一律走宿主主题 token（`requiresLightAndDark: true`，深浅两套都有定义），
     * 所以日夜两种模式下都不需要额外覆盖；写死的是取不到 token 时的兜底色。
     */
    const css = [
      '.dshDelegateMode{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;',
      'border:1px solid currentColor;border-radius:6px;',
      'background:transparent;font-size:12px;line-height:1;',
      'font-family:inherit;white-space:nowrap;flex:none;cursor:pointer;transition:opacity .12s}',
      '.dshDelegateMode[data-level=off]{color:var(--dsw-alias-state-success-primary,#3fb950)}',
      '.dshDelegateMode[data-level=speed]{color:var(--dsw-alias-state-warn-primary,#e8a33d)}',
      '.dshDelegateMode[data-level=rush]{color:var(--dsw-alias-state-error-primary,#e5484d)}',
      '.dshDelegateMode[data-level=none]{color:var(--dsw-alias-label-secondary,#a0a0a0)}',
      '.dshDelegateMode:hover:not([data-busy=true]){opacity:.78}',
      '.dshDelegateMode:focus-visible{outline:2px solid currentColor;outline-offset:2px}',
      '.dshDelegateMode[data-busy=true]{opacity:.55;cursor:default}',
      '.dshDelegateMode[data-error=true]{border-style:dashed}',
      '.dshDelegateModeDot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}',
      '.dshDelegateMode[data-level=rush] .dshDelegateModeDot{box-shadow:0 0 0 3px rgba(229,72,77,.18)}',
    ].join('')
    if (typeof document !== 'undefined' && document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`) === null) {
      const tag = document.createElement('style')
      tag.dataset.plugin = PKG
      tag.dataset.pluginCss = STYLE_ID
      tag.textContent = css
      document.head.appendChild(tag)
    }
    //#endregion

    //#region store
    /**
     * 一次 HTTP 往返的小缓存。真相在宿主，这里只记住"最近一次读到的档次"给按钮渲染。
     * @param {{ fetcher?: (url: string, init?: object) => Promise<Response> }} [options]
     */
    function createModeStore({ fetcher } = {}) {
      const call = fetcher ?? ((url, init) => fetch(url, init))
      /** @type {Map<string, string>} */
      const known = new Map()
      /** @type {Map<string, Promise<string>>} */
      const pending = new Map()
      const listeners = new Set()
      let lastVisible

      const normalize = (value) => (value === 'speed' || value === 'rush' ? value : 'off')

      const notify = () => {
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch (error) {
            console.error('[delegate] listener failed', error)
          }
        }
      }

      const parse = async (response) => {
        const body = await response.json().catch(() => undefined)
        if (!response.ok || !body || body.ok !== true) {
          throw new Error(body?.error ?? `HTTP ${response.status}`)
        }
        return body
      }

      async function read(sessionId, { force = false } = {}) {
        if (typeof sessionId !== 'string' || sessionId === '') return 'off'
        if (!force && known.has(sessionId)) return known.get(sessionId)
        const running = pending.get(sessionId)
        if (running !== undefined) return running
        const job = (async () => {
          const response = await call(`${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, {
            cache: 'no-store',
            credentials: 'same-origin',
          })
          const body = await parse(response)
          const level = normalize(body.level)
          known.set(sessionId, level)
          notify()
          return level
        })()
        pending.set(sessionId, job)
        try {
          return await job
        } finally {
          pending.delete(sessionId)
        }
      }

      async function write(sessionId, level) {
        if (typeof sessionId !== 'string' || sessionId === '') throw new Error('没有可切换的会话')
        const next = normalize(level)
        const response = await call(ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ sessionId, level: next }),
        })
        const body = await parse(response)
        known.set(sessionId, normalize(body.level))
        notify()
        return known.get(sessionId)
      }

      /** 进一档：关闭 → 加速 → 加急 → 关闭。 */
      async function cycle(sessionId) {
        const before = await read(sessionId)
        const index = LEVELS.indexOf(before)
        return write(sessionId, LEVELS[(index + 1) % LEVELS.length])
      }

      function subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }

      /** 头部按钮挂载时记下"最近可见的会话"：快捷键的兜底目标。 */
      function noteVisible(sessionId) {
        if (typeof sessionId === 'string' && sessionId !== '') lastVisible = sessionId
      }

      return {
        get: (sessionId) => known.get(sessionId) ?? 'off',
        read,
        write,
        cycle,
        subscribe,
        noteVisible,
        lastVisible: () => lastVisible,
      }
    }
    //#endregion

    //#region component
    /** 把错误压成几个字（`404` / `401` / `Failed to fetch`），直接显示在按钮上，不用去翻控制台。 */
    function shortError(error) {
      const text = String(error?.message ?? error ?? '错误')
      const status = /\b(4\d\d|5\d\d)\b/.exec(text)
      if (status) return status[1]
      if (/Failed to fetch|NetworkError|ECONN/i.test(text)) return '连不上'
      return text.slice(0, 10)
    }

    function ModeButton({ sessionId, store }) {
      const [level, setLevel] = React.useState(() => store.get(sessionId))
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState('')

      React.useEffect(() => {
        let alive = true
        store.noteVisible(sessionId)
        setFailed('')
        if (typeof sessionId !== 'string' || sessionId === '') {
          setLevel('off')
          return () => { alive = false }
        }
        setLevel(store.get(sessionId))
        store.read(sessionId).then(
          (value) => { if (alive) setLevel(value) },
          (error) => { if (alive) setFailed(shortError(error)) },
        )
        const off = store.subscribe(() => {
          if (alive) setLevel(store.get(sessionId))
        })
        return () => { alive = false; off() }
      }, [sessionId, store])

      const noSession = typeof sessionId !== 'string' || sessionId === ''
      const disabled = busy || noSession
      const title = noSession && !busy
        ? '还没有打开会话（这个按钮每个会话各显示各的档位）'
        : (failed ? `${TITLE[level]}\n上次切换失败：${failed}` : TITLE[level])

      const onClick = () => {
        if (disabled) return
        setBusy(true)
        setFailed('')
        store.cycle(sessionId).then(
          (value) => setLevel(value),
          (error) => {
            setFailed(shortError(error))
            console.error('[delegate] 切换多子任务档次失败', error)
          },
        ).finally(() => setBusy(false))
      }

      const label = noSession ? `${LABEL} · 无会话` : (failed ? `${TEXT[level]} · ⚠${failed}` : TEXT[level])

      return React.createElement(
        'button',
        {
          type: 'button',
          className: 'dshDelegateMode',
          'data-level': noSession ? 'none' : level,
          'data-busy': busy ? 'true' : 'false',
          'data-error': failed ? 'true' : 'false',
          title,
          'aria-label': label,
          disabled,
          onClick,
        },
        React.createElement('span', { className: 'dshDelegateModeDot' }),
        label,
      )
    }
    //#endregion

    //#region helpers
    /** 主视图里的会话 id（与 restart-button 同一判据）；取不到返回 undefined。 */
    function mainViewSessionId(ctx) {
      try {
        const sessions = ctx.get('sessions')
        const rows = Object.values(sessions?.list?.getSnapshot()?.byId ?? {})
        const main = rows.find((row) => (row?.retainedBy?.mainView ?? 0) > 0)?.id
        if (typeof main === 'string' && main !== '') return main
      } catch {
        // 拿不到就让调用方走兜底。
      }
      return undefined
    }

    /** `Ctrl+Alt+M` → 进一档；`Ctrl+Alt+1/2/3` → 直选。 */
    function shortcutOf(event) {
      if (!event || event.defaultPrevented || event.isComposing) return undefined
      if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) return undefined
      const code = String(event.code ?? '')
      if (code === 'KeyM') return 'cycle'
      if (code === 'Digit1') return 'off'
      if (code === 'Digit2') return 'speed'
      if (code === 'Digit3') return 'rush'
      return undefined
    }
    //#endregion

    const inject = ['slots']

    /**
     * 按钮只挂**一处**：输入框工具行左侧。
     *
     * 它是"常驻"的——空白新会话（Hero 相位，还没发第一句话）也在，已有会话也在，
     * 所以"新任务开始前先定档"和"跑着的时候改档"都能点。
     * （曾经同时挂在会话标题栏，两个一样的小按钮太多，按使用者要求删掉了上面那个。）
     */
    const SLOT = { key: 'conversation.input.left', id: 'delegate-mode-input', order: 40, where: '输入框工具行' }

    /**
     * @param {object} ctx 客户端插件上下文（slots 等）
     */
    function apply(ctx) {
      const store = createModeStore()

      ctx.effect(() => ctx.slots.inject(SLOT.key, () => ctx.slots.register({
        name: SLOT.key,
        id: SLOT.id,
        order: SLOT.order,
        label: () => LABEL,
        registrant: PKG,
      }, (props) => React.createElement(ModeButton, { sessionId: props?.sessionId, store }))), `delegate: ${SLOT.where}`)

      ctx.effect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
        const onKeyDown = (event) => {
          const action = shortcutOf(event)
          if (action === undefined) return
          const sessionId = mainViewSessionId(ctx) ?? store.lastVisible()
          if (sessionId === undefined) return
          event.preventDefault()
          event.stopPropagation()
          const job = action === 'cycle' ? store.cycle(sessionId) : store.write(sessionId, action)
          job.catch((error) => {
            console.error('[delegate] 快捷键切换档次失败', error)
          })
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, 'delegate: Ctrl+Alt+M / Ctrl+Alt+1/2/3')
    }

    exports.apply = apply
    exports.inject = inject
    exports.createModeStore = createModeStore
    return exports
  },
})
