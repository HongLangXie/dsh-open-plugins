/**
 * 设置 → 场景：切换场景、增删改场景、给插件分配归属（通用 / 某场景 / 未归类）。
 *
 * 路由走宿主的 /api 通道（connection.fetch），客户端用相对路径 api/scenes/...
 * 切换后只重新拉一次状态，不主动刷新/重载页面（宿主对渲染器重载有崩溃保护）；
 * 客户端插件界面的增减由宿主增量扫描机制处理，极端情况下使用者按 F5 即可。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-scenes',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = 'api/scenes'
    const T = {
      text: 'var(--dsw-alias-label-primary, #eee)',
      dim: 'var(--dsw-alias-label-secondary, #9aa0a6)',
      border: 'var(--dsw-alias-border-l2, rgba(255,255,255,.14))',
      layer: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,.05))',
      inputBg: 'var(--dsw-alias-bg-layer-1, transparent)',
      on: 'var(--dsw-alias-state-success-primary, #22c55e)',
      error: 'var(--dsw-alias-state-error-primary, #ff6b6b)',
      radius: 'var(--dsw-radius-md, 8px)',
      font: 'var(--dsw-font-family, inherit)',
    }

    async function api(path, options) {
      const res = await fetch(`${API}/${path}`, { cache: 'no-store', credentials: 'same-origin', ...options })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || body.ok === false) throw new Error(body.error || `HTTP ${res.status}`)
      return body
    }

    function Check({ checked, disabled, onChange, label, title }) {
      return h(
        'label',
        {
          title,
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12,
            color: disabled ? T.dim : T.text, cursor: disabled ? 'default' : 'pointer', whiteSpace: 'nowrap',
          },
        },
        h('input', {
          type: 'checkbox', checked: Boolean(checked), disabled: Boolean(disabled),
          onChange: (e) => onChange(e.target.checked),
          style: { accentColor: '#3b82f6', margin: 0, cursor: disabled ? 'default' : 'pointer' },
        }),
        label,
      )
    }

    function Btn({ children, onClick, disabled, primary, danger, title }) {
      return h(
        'button',
        {
          type: 'button', onClick, disabled: Boolean(disabled), title,
          style: {
            padding: '4px 10px', fontSize: 12, borderRadius: T.radius, cursor: disabled ? 'not-allowed' : 'pointer',
            border: `1px solid ${primary ? T.on : danger ? T.error : T.border}`,
            background: primary ? T.on : 'transparent', color: primary ? '#fff' : danger ? T.error : T.text,
            opacity: disabled ? 0.5 : 1, whiteSpace: 'nowrap',
          },
        },
        children,
      )
    }

    function inputStyle(width) {
      return {
        boxSizing: 'border-box', width, fontSize: 12, padding: '4px 8px', borderRadius: T.radius,
        border: `1px solid ${T.border}`, background: T.inputBg, color: T.text, font: T.font,
      }
    }

    function ScenesSection() {
      const [model, setModel] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [dirty, setDirty] = React.useState(false)
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [note, setNote] = React.useState('')

      const adopt = React.useCallback((m) => {
        setModel(m)
        setDraft({ scenes: m.scenes.map((s) => ({ ...s, plugins: [...s.plugins] })), common: [...m.common] })
        setDirty(false)
      }, [])

      const load = React.useCallback(async () => {
        setError('')
        try {
          adopt(await api('state'))
        } catch (e) {
          setError(String(e?.message ?? e))
        }
      }, [adopt])

      React.useEffect(() => { load() }, [load])

      const update = (mutator) => {
        setDraft((d) => mutator({ scenes: d.scenes.map((s) => ({ ...s, plugins: [...s.plugins] })), common: [...d.common] }))
        setDirty(true)
        setNote('')
      }

      const toggleCommon = (name) => update((d) => {
        if (d.common.includes(name)) d.common = d.common.filter((n) => n !== name)
        else {
          d.common.push(name)
          for (const s of d.scenes) s.plugins = s.plugins.filter((n) => n !== name)
        }
        return d
      })

      const toggleInScene = (sceneId, name) => update((d) => {
        d.common = d.common.filter((n) => n !== name)
        for (const s of d.scenes) {
          if (s.id === sceneId) s.plugins = s.plugins.includes(name) ? s.plugins.filter((n) => n !== name) : [...s.plugins, name]
          else s.plugins = s.plugins.filter((n) => n !== name)
        }
        return d
      })

      const renameScene = (sceneId, patch) => update((d) => {
        d.scenes = d.scenes.map((s) => (s.id === sceneId ? { ...s, ...patch } : s))
        return d
      })

      const addScene = () => update((d) => {
        let n = d.scenes.length + 1
        let id = `scene-${n}`
        while (d.scenes.some((s) => s.id === id)) { n += 1; id = `scene-${n}` }
        d.scenes.push({ id, name: `新场景 ${n}`, description: '', plugins: [] })
        return d
      })

      const deleteScene = (sceneId) => update((d) => {
        d.scenes = d.scenes.filter((s) => s.id !== sceneId)
        return d
      })

      const doSwitch = async (id) => {
        setBusy(`switch:${id}`); setError(''); setNote('')
        try {
          const res = await api('switch', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }),
          })
          const warn = res.failed?.length ? `；${res.failed.length} 个插件没有切换成功：${res.failed.map((f) => f.name).join('、')}` : ''
          const m = await api('state')
          adopt(m)
          setNote(`已切到「${m.scenes.find((s) => s.id === m.active)?.name ?? id}」${warn}`)
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setBusy('')
        }
      }

      const doSave = async () => {
        setBusy('save'); setError(''); setNote('')
        try {
          const res = await api('save', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft),
          })
          const changed = (res.enabled?.length ?? 0) + (res.disabled?.length ?? 0)
          const warn = res.failed?.length ? `；${res.failed.length} 个插件没切成功：${res.failed.map((f) => f.name).join('、')}` : ''
          adopt(res.model ?? (await api('state')))
          setNote(`已保存，本次生效 ${changed} 个插件${warn}`)
        } catch (e) {
          setError(String(e?.message ?? e))
        } finally {
          setBusy('')
        }
      }

      if (!model) {
        return h('div', { style: { font: T.font, color: T.text, fontSize: 12 } },
          error ? h('div', { style: { color: T.error } }, `${error} `, h(Btn, { onClick: load }, '重试')) : '正在读取场景配置…')
      }

      const activeScene = model.scenes.find((s) => s.id === model.active)
      const unassigned = model.bundles.filter((b) => b.kind === 'unassigned')

      return h('div', { style: { font: T.font, color: T.text, display: 'flex', flexDirection: 'column', gap: 12 } },
        h('div', { style: { fontSize: 12, color: T.dim, lineHeight: 1.7 } },
          '当前场景：',
          h('span', { style: { color: T.on, fontWeight: 600 } }, activeScene ? activeScene.name : model.active),
          '。切换后：通用插件 + 该场景的插件启用，其它场景专属插件停用；「未归类」的插件保持现状不动。',
        ),
        error ? h('div', { style: { fontSize: 12, color: T.error } }, `错误：${error}`) : null,
        note ? h('div', { style: { fontSize: 12, color: T.dim } }, note) : null,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          draft.scenes.map((scene) => {
            const isActive = scene.id === model.active
            return h('div', {
              key: scene.id,
              style: {
                display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', borderRadius: T.radius,
                border: `1px solid ${isActive ? T.on : T.border}`, background: T.layer,
              },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                isActive ? h('span', { style: { fontSize: 11, padding: '1px 6px', borderRadius: 999, background: T.on, color: '#fff' } }, '当前') : null,
                h('input', {
                  value: scene.name, onChange: (e) => renameScene(scene.id, { name: e.target.value }),
                  'aria-label': '场景名称', style: inputStyle(140), maxLength: 40,
                }),
                h('span', { style: { fontSize: 11, color: T.dim } }, `id: ${scene.id}`),
                h('span', { style: { flex: 1 } }),
                h(Btn, {
                  onClick: () => doSwitch(scene.id), disabled: Boolean(busy) || isActive,
                  primary: !isActive, title: isActive ? '已经是当前场景' : `切到「${scene.name}」`,
                }, busy === `switch:${scene.id}` ? '切换中…' : isActive ? '使用中' : '切换到该场景'),
                h(Btn, {
                  onClick: () => deleteScene(scene.id), disabled: Boolean(busy) || draft.scenes.length <= 1,
                  danger: true, title: draft.scenes.length <= 1 ? '至少要保留一个场景' : '从草稿中删除（点保存后生效）',
                }, '删除'),
              ),
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                h('span', { style: { fontSize: 11, color: T.dim, flex: '0 0 auto' } }, '说明'),
                h('input', {
                  value: scene.description ?? '', onChange: (e) => renameScene(scene.id, { description: e.target.value }),
                  'aria-label': '场景说明', placeholder: '可选', style: { ...inputStyle('100%'), flex: 1 }, maxLength: 200,
                }),
                dirty && isActive ? h('span', { style: { fontSize: 11, color: T.dim, flex: '0 0 auto' } }, '有未保存改动') : null,
              ),
            )
          }),
        ),
        h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
          h(Btn, { onClick: addScene, disabled: Boolean(busy) || draft.scenes.length >= 12 }, '＋ 新建场景'),
          h(Btn, { onClick: doSave, disabled: Boolean(busy) || !dirty, primary: true }, busy === 'save' ? '保存中…' : '保存更改'),
          h(Btn, { onClick: () => { adopt(model); setNote('') }, disabled: Boolean(busy) || !dirty }, '放弃未保存改动'),
          h('span', { style: { fontSize: 11, color: T.dim } }, '增删场景、改名、勾选归属后，都要点「保存更改」。'),
        ),
        h('div', { style: { fontSize: 12, color: T.dim, marginTop: 4 } },
          `插件归属（共 ${model.bundles.length} 个；通用 ${draft.common.length} 个，未归类 ${unassigned.length} 个）`,
        ),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          model.bundles.map((b) => {
            if (b.locked) {
              return h('div', {
                key: b.name,
                style: { display: 'flex', gap: 8, alignItems: 'center', padding: '7px 10px', borderRadius: T.radius, border: `1px solid ${T.border}`, opacity: 0.6 },
              },
                h('span', { style: { fontSize: 13, fontWeight: 600 } }, b.short),
                h('span', { style: { fontSize: 11, color: T.dim } }, b.name === 'dsh-plugin-scenes' ? '基础设施 · 场景常驻' : '宿主托管 · 始终启用'),
                h('span', { style: { flex: 1 } }),
                h('span', { style: { fontSize: 11, color: T.dim } }, b.description.slice(0, 60)),
              )
            }
            const isCommon = draft.common.includes(b.name)
            const inScenes = draft.scenes.filter((s) => s.plugins.includes(b.name)).map((s) => s.id)
            return h('div', {
              key: b.name,
              style: { display: 'flex', gap: 10, alignItems: 'center', padding: '8px 10px', borderRadius: T.radius, border: `1px solid ${T.border}`, background: T.layer, flexWrap: 'wrap' },
            },
              h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
                h('div', { style: { display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' } },
                  h('span', { style: { fontSize: 13, fontWeight: 600 } }, b.short),
                  h('span', { style: { fontSize: 11, color: T.dim } }, b.version),
                  !b.enabled ? h('span', { style: { fontSize: 11, color: T.dim } }, '当前未启用') : null,
                  isCommon || inScenes.length ? null : h('span', { style: { fontSize: 11, color: T.dim } }, '未归类 · 切换时不动'),
                ),
                b.description ? h('div', { style: { fontSize: 11, color: T.dim, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: b.description }, b.description) : null,
              ),
              h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
                h(Check, { label: '通用', checked: isCommon, onChange: () => toggleCommon(b.name), title: '所有场景都启用' }),
                draft.scenes.map((s) => h(Check, {
                  key: s.id, label: s.name || s.id, checked: inScenes.includes(s.id),
                  onChange: () => toggleInScene(s.id, b.name), title: `只在「${s.name}」启用`,
                })),
              ),
            )
          }),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'scenes', order: 290, label: () => '场景', registrant: 'dsh-plugin-scenes' },
            () => h(ScenesSection),
          ),
        )
      },
    }
  },
})
