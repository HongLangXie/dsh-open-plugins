/**
 * 设置 → 启动加载：每个插件一个开关，决定它是否随 DSH 一起启动。
 *
 * 开关走宿主 `api/boot-toggles/set` → `pluginManager.setBundleEnabled`，
 * 和插件管理器里那个开关是同一条路径：开了现在就挂上、下次也一起启动；
 * 关了现在就卸掉、下次也不加载。
 *
 * 路由走宿主的 `/api` 通道（connection.fetch），客户端用相对路径
 * `api/boot-toggles/...`（页面 `<base href="./">`），不要写死绝对路径。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-boot-toggles',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = 'api/boot-toggles'

    const T = {
      text: 'var(--dsw-alias-label-primary, #eee)',
      dim: 'var(--dsw-alias-label-secondary, #9aa0a6)',
      border: 'var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
      layer: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,.05))',
      // 开关的「开」用成功色（绿），「关」用 idle 灰；不要用 brand-primary——
      // 它在日间是近黑、夜间是近白，夜间会变成白底白钮（2026-12-21 真机）。
      on: 'var(--dsw-alias-state-success-primary, #22c55e)',
      off: 'var(--dsw-alias-state-idle-primary, #9aa0a6)',
      knob: '#fff',
      error: 'var(--dsw-alias-state-error-primary, #ff6b6b)',
      radius: 'var(--dsw-radius-md, 8px)',
      font: 'var(--dsw-font-family, inherit)',
    }

    async function fetchState() {
      const res = await fetch(`${API}/state`, { cache: 'no-store', credentials: 'same-origin' })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      return body.bundles || []
    }

    async function setBundle(name, enabled) {
      const res = await fetch(`${API}/set`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ name, enabled }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`)
      return body
    }

    function Switch({ checked, disabled, busy, onChange }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked,
          disabled: disabled || busy,
          onClick: () => onChange(!checked),
          style: {
            flex: '0 0 auto',
            width: 38,
            height: 22,
            padding: 0,
            borderRadius: 11,
            border: `1px solid ${checked ? T.on : T.border}`,
            background: checked ? T.on : T.off,
            cursor: disabled || busy ? 'not-allowed' : 'pointer',
            opacity: disabled ? 0.35 : busy ? 0.6 : 1,
            position: 'relative',
            transition: 'background .12s ease, border-color .12s ease',
          },
        },
        h('span', {
          style: {
            position: 'absolute',
            top: 2,
            left: checked ? 18 : 2,
            width: 16,
            height: 16,
            borderRadius: 8,
            background: T.knob,
            boxShadow: '0 1px 2px rgba(0,0,0,.28)',
            transition: 'left .12s ease',
          },
        }),
      )
    }

    function Row({ row, busy, onToggle }) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '10px 12px',
            background: T.layer,
            border: `1px solid ${T.border}`,
            borderRadius: T.radius,
          },
        },
        h(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 13, fontWeight: 600 } }, row.short),
            row.version ? h('span', { style: { fontSize: 11, color: T.dim } }, row.version) : null,
            row.locked ? h('span', { style: { fontSize: 11, color: T.dim } }, '宿主托管') : null,
            !row.enabled ? h('span', { style: { fontSize: 11, color: T.dim } }, '不随启动加载') : null,
          ),
          row.description
            ? h(
                'div',
                {
                  style: {
                    fontSize: 11,
                    color: T.dim,
                    marginTop: 3,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                  title: row.description,
                },
                row.description,
              )
            : null,
        ),
        h(Switch, { checked: row.enabled, disabled: row.locked, busy, onChange: (next) => onToggle(row.name, next) }),
      )
    }

    function BootSection() {
      const [rows, setRows] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [busyName, setBusyName] = React.useState('')
      const [error, setError] = React.useState('')
      const [note, setNote] = React.useState('')

      const refresh = React.useCallback(async () => {
        setLoading(true)
        try {
          setRows(await fetchState())
          setError('')
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        refresh()
      }, [refresh])

      const toggle = async (name, next) => {
        setBusyName(name)
        setNote('')
        setError('')
        try {
          const result = await setBundle(name, next)
          if (result.application === 'failed') throw new Error('设置失败')
          if (result.application === 'cancelled') {
            setNote(`${name}：操作已取消`)
            return
          }
          if (result.application === 'restart-required') {
            setNote(`${name}：已写入清单，需要重启才彻底生效`)
          } else if (result.application === 'overridden') {
            setNote(`${name}：已写入清单，但当前运行态被覆盖，可能需要重启`)
          } else {
            setNote(`${name}：${next ? '已随启动加载' : '已关闭，不再随启动加载'}`)
          }
          await refresh()
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setBusyName('')
        }
      }

      const enabledCount = (rows ?? []).filter((row) => row.enabled).length
      const summary =
        rows === null
          ? loading
            ? '正在读取插件清单…'
            : '插件清单读取失败'
          : `打开开关的插件会随 DSH 一起启动（当前 ${enabledCount} / ${rows.length}）。改动当场生效，个别情况会提示需要重启。`

      return h(
        'div',
        { style: { font: T.font, color: T.text, display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { style: { fontSize: 12, color: T.dim } }, summary),
        error
          ? h(
              'div',
              {
                style: {
                  fontSize: 12,
                  color: T.error,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                },
              },
              h('span', null, error),
              !loading
                ? h(
                    'button',
                    {
                      type: 'button',
                      onClick: refresh,
                      style: {
                        fontSize: 11,
                        color: T.text,
                        background: 'transparent',
                        border: `1px solid ${T.border}`,
                        borderRadius: T.radius,
                        padding: '2px 8px',
                        cursor: 'pointer',
                      },
                    },
                    '重试',
                  )
                : null,
            )
          : null,
        rows === null
          ? loading
            ? h('div', { style: { fontSize: 12, color: T.dim } }, '读取中…')
            : null
          : rows.length === 0
            ? h('div', { style: { fontSize: 12, color: T.dim } }, '没有可列出的插件')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                rows.map((row) => h(Row, { key: row.name, row, busy: busyName === row.name, onToggle: toggle })),
              ),
        note ? h('div', { style: { fontSize: 11, color: T.dim } }, note) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'boot-toggles',
              order: 300,
              label: () => '启动加载',
              registrant: 'dsh-plugin-boot-toggles',
            },
            () => h(BootSection),
          ),
        )
      },
    }
  },
})
