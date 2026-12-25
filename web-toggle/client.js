/**
 * web-toggle 的客户端半边：输入框工具行左侧那个「联网」开关。
 *
 * 结构照本项目跑通的同类实现（delegate 的会话档位按钮）：
 *   · 槽位 `conversation.input.left`，会话作用域——props 自带 `sessionId`，每个会话各显示各的；
 *   · 宿主通道是 `fetch('api/web-toggle')`（相对路径，`<base href="./">`），不走 typert；
 *   · 颜色一律走主题 token，日夜两套由宿主 CSS 切换，不写死颜色。
 *
 * **三态，不许把"读不到"伪装成"开"**（2026-11-18 真机教训）：
 * 上一版在请求失败时 `return true`，结果宿主明明关着、按钮却显示"联网"，
 * 点也点不动——使用者以为开关坏了。现在读不到就显示"联网?"并把原因挂到 title 上。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-web-toggle',
  factory(require) {
    const exports = {}
    const React = require('react')
    const h = React.createElement

    const ROUTE = 'api/web-toggle'
    const SLOT = { key: 'conversation.input.left', id: 'web-toggle-input', order: 45 }

    /**
     * 每个会话的状态：`{ status: 'loading' | 'on' | 'off' | 'error', error?: string }`。
     * 只有拿到宿主明确回答才显示 on/off；失败一律 error，绝不猜。
     */
    function createStore() {
      const known = new Map()
      const pending = new Map()
      const attempts = new Map()

      function read(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') {
          return Promise.resolve({ status: 'error', error: '没有会话 id（这条按钮挂在会话作用域上）' })
        }
        if (known.has(sessionId)) return Promise.resolve(known.get(sessionId))
        const job = pending.get(sessionId)
        if (job !== undefined) return job
        const request = (async () => {
          try {
            const response = await fetch(`${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, {
              credentials: 'same-origin',
              cache: 'no-store',
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const body = await response.json()
            const value = { status: body?.on === false ? 'off' : 'on' }
            known.set(sessionId, value)
            return value
          } catch (error) {
            console.error('[web-toggle] 读取开关状态失败', error)
            return { status: 'error', error: String(error?.message ?? error) }
          } finally {
            pending.delete(sessionId)
          }
        })()
        pending.set(sessionId, request)
        return request
      }

      async function write(sessionId, on) {
        if (typeof sessionId !== 'string' || sessionId === '') throw new Error('没有可切换的会话')
        const attempt = (attempts.get(sessionId) ?? 0) + 1
        attempts.set(sessionId, attempt)
        const response = await fetch(ROUTE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, on }),
        })
        if (!response.ok) {
          let detail = ''
          try {
            const body = await response.json()
            if (typeof body?.error === 'string') detail = `: ${body.error}`
          } catch {
            /* 非 JSON 的错误体仍然留下状态码 */
          }
          throw new Error(`HTTP ${response.status}${detail}`)
        }
        const body = await response.json()
        const value = { status: body?.on === false ? 'off' : 'on' }
        // 只有最新一次请求的结果才写回缓存，避免乱序覆盖。
        if (attempts.get(sessionId) === attempt) known.set(sessionId, value)
        return value
      }

      return { read, write, cached: (sessionId) => known.get(sessionId) }
    }

    const TONE = {
      on: { dot: 'var(--dsw-alias-state-success-primary)', color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-overlay)', border: 'var(--dsw-alias-border-l1)' },
      off: { dot: 'var(--dsw-alias-state-idle-primary)', color: 'var(--dsw-alias-label-secondary)', background: 'transparent', border: 'var(--dsw-alias-border-l2)' },
      error: { dot: 'var(--dsw-alias-state-warn-primary)', color: 'var(--dsw-alias-label-secondary)', background: 'transparent', border: 'var(--dsw-alias-border-l2)' },
      loading: { dot: 'var(--dsw-alias-state-idle-primary)', color: 'var(--dsw-alias-label-secondary)', background: 'transparent', border: 'var(--dsw-alias-border-l2)' },
    }

    const LABEL = { on: '联网', off: '联网关', error: '联网?', loading: '联网…' }

    /** 按钮本体：一个三态开关，失败时**不假装**成功。 */
    function ToggleButton({ sessionId, store }) {
      const [state, setState] = React.useState(() => store.cached(sessionId) ?? { status: 'loading' })
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        void store.read(sessionId).then((value) => {
          if (alive) setState(value)
        })
        return () => {
          alive = false
        }
      }, [sessionId, store])

      const toggle = React.useCallback(async () => {
        if (busy) return
        if (state.status !== 'on' && state.status !== 'off') {
          // 状态不明时点一下 = 重新读一次，而不是猜一个方向去写。
          setBusy(true)
          try {
            setState(await store.read(sessionId))
          } finally {
            setBusy(false)
          }
          return
        }
        const next = state.status !== 'on'
        setState({ status: next ? 'on' : 'off' })   // 乐观：点击立刻有反馈
        setBusy(true)
        try {
          setState(await store.write(sessionId, next))
        } catch (error) {
          console.error('[web-toggle] 切换失败', error)
          setState({ status: 'error', error: String(error?.message ?? error) })
        } finally {
          setBusy(false)
        }
      }, [busy, sessionId, state.status, store])

      const tone = TONE[state.status] ?? TONE.loading
      const title = state.status === 'error'
        ? `联网状态未知，点击重试：${state.error ?? ''}`
        : (state.status === 'on' ? '联网搜索已开启，点击关闭' : '联网搜索已关闭，点击开启')

      return h('button', {
        type: 'button',
        onClick: toggle,
        disabled: busy,
        title,
        'aria-pressed': state.status === 'on',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 28,
          padding: '0 10px',
          borderRadius: 14,
          cursor: busy ? 'default' : 'pointer',
          fontSize: 12,
          lineHeight: 1,
          color: tone.color,
          background: tone.background,
          border: `1px solid ${tone.border}`,
          opacity: busy ? 0.6 : 1,
        },
      }, [
        h('span', { key: 'dot', 'aria-hidden': true, style: {
          width: 6, height: 6, borderRadius: 3, background: tone.dot,
        } }),
        h('span', { key: 'label' }, LABEL[state.status] ?? LABEL.loading),
      ])
    }

    const inject = ['slots']

    function apply(ctx) {
      const store = createStore()
      ctx.effect(() => ctx.slots.inject(SLOT.key, () => ctx.slots.register({
        name: SLOT.key,
        id: SLOT.id,
        order: SLOT.order,
        label: () => '联网开关',
        registrant: 'dsh-plugin-web-toggle',
      }, (props) => h(ToggleButton, { sessionId: props?.sessionId, store }))), 'web-toggle: 输入框开关')
    }

    exports.inject = inject
    exports.apply = apply
    return exports
  },
})
