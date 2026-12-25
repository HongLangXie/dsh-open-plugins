/**
 * 通知的客户端半边：侧栏「通知」入口（未读红点）+ 通知页（历史/未读/清除/保留期/提示音/跳转会话/新建会话）
 * + 右下角弹窗（shell.overlay）+ 提示音（Web Audio）。
 *
 * 形态：惰性 CJS 工厂，登记到 window.__ModuleLoader__.load；只 require 平台种子（react / react-dom）。
 * 数据与规则都在宿主半边（/api/notify/*），这里只负责画界面与调用。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-notify',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useState, useEffect, useSyncExternalStore } = React

    const NS = 'notify'
    const PANEL = 'notify'
    const OWNER = 'dsh-plugin-notify'
    const api = (p) => new URL(`api/notify/${p}`, document.baseURI).href

    const STR = {
      zh: {
        panel: '通知', title: '通知', all: '全部', unread: '未读', markAll: '全部已读', clear: '清除历史',
        confirmClear: '确认清除？', cancel: '取消', settings: '设置', test: '测试通知', empty: '还没有通知。',
        emptyUnread: '没有未读通知。', jump: '跳转到会话', newSession: '新建会话处理', markRead: '标为已读',
        markUnread: '标为未读', view: '查看', later: '暂不处理', source: '来源', time: '时间', session: '会话',
        retention: '历史保留天数', retentionHint: '0 = 永久保留；超过天数的通知会自动清理。', sound: '提示音',
        volume: '音量', customPath: '自定义音频路径', customPathHint: '支持 mp3 / wav / ogg / m4a，本机绝对路径。',
        popup: '弹窗提醒', flash: '任务栏闪烁', soundEnabled: '提示音开关', save: '保存', saved: '已保存 ✓',
        preview: '试听', none: '静音', dingdong: '叮咚', crisp: '清脆', soft: '柔和', triple: '三连音', custom: '自定义',
        unreadCount: '未读 {n} 条', totalCount: '共 {n} 条', keepDays: '保留最近 {n} 天', keepForever: '永久保留',
        noSession: '这条通知没有关联会话，可在当前工作区新建会话处理。', jumpFailed: '打不开这个会话（可能已归档或删除）。',
        newFailed: '新建会话失败：{message}', settingsSaved: '设置已保存。', loadFailed: '加载失败：{message}',
        testTitle: '测试通知', testText: '这是一条测试通知，用来验证红点、弹窗、任务栏闪烁与提示音。', testSource: '通知测试',
        popupMore: '还有 {n} 条未读', justNow: '刚刚', minutesAgo: '{n} 分钟前', hoursAgo: '{n} 小时前', daysAgo: '{n} 天前',
      },
      en: {
        panel: 'Notifications', title: 'Notifications', all: 'All', unread: 'Unread', markAll: 'Mark all read',
        clear: 'Clear history', confirmClear: 'Confirm clear?', cancel: 'Cancel', settings: 'Settings', test: 'Test notification',
        empty: 'No notifications yet.', emptyUnread: 'No unread notifications.', jump: 'Open session',
        newSession: 'New session to handle', markRead: 'Mark read', markUnread: 'Mark unread', view: 'View', later: 'Later',
        source: 'Source', time: 'Time', session: 'Session', retention: 'Keep history (days)',
        retentionHint: '0 = keep forever; older notifications are pruned automatically.', sound: 'Sound', volume: 'Volume',
        customPath: 'Custom audio path', customPathHint: 'mp3 / wav / ogg / m4a, absolute local path.', popup: 'Popup',
        flash: 'Taskbar flash', soundEnabled: 'Sound', save: 'Save', saved: 'Saved ✓', preview: 'Preview', none: 'Mute',
        dingdong: 'Ding-dong', crisp: 'Crisp', soft: 'Soft', triple: 'Triple', custom: 'Custom',
        unreadCount: '{n} unread', totalCount: '{n} total', keepDays: 'Keep last {n} days', keepForever: 'Keep forever',
        noSession: 'This notification has no session; a new session can be created in the current workspace.',
        jumpFailed: 'Cannot open this session (it may be archived or deleted).', newFailed: 'Could not create a session: {message}',
        settingsSaved: 'Settings saved.', loadFailed: 'Load failed: {message}', testTitle: 'Test notification',
        testText: 'A test notification to verify the badge, popup, taskbar flash and sound.', testSource: 'Notify test',
        popupMore: '{n} more unread', justNow: 'just now', minutesAgo: '{n} min ago', hoursAgo: '{n} h ago', daysAgo: '{n} d ago',
      },
    }
    const interpolate = (text, vars) => String(text).replace(/\{(\w+)\}/g, (_, key) => (vars && vars[key] !== undefined ? String(vars[key]) : `{${key}}`))
    const fallbackT = (key, vars) => interpolate(STR.zh[key] ?? key, vars)

    const CSS = `
.dsh-notify-page{display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-size:14px;line-height:1.6}
.dsh-notify-scroll{flex:1;min-height:0;overflow:auto}
.dsh-notify-content{max-width:960px;margin:0 auto;padding:0 clamp(24px,4vw,48px) 48px}
.dsh-notify-heading{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px;padding-top:28px;margin-bottom:4px}
.dsh-notify-heading h1{flex:0 1 auto;min-width:0;margin:0;font-size:20px;line-height:28px;font-weight:500}
.dsh-notify-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsh-notify-status{display:flex;flex-wrap:wrap;align-items:center;gap:0 16px;margin:2px 0 16px;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:21px}
.dsh-notify-tabs{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:20px}
.dsh-notify-tab{padding:4px 12px;border-radius:999px;border:1px solid rgba(127,127,127,0.35);background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:13px}
.dsh-notify-tab:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-notify-tab-active{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-label-tertiary)}
.dsh-notify-list{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.dsh-notify-item{border-radius:12px;padding:8px 10px}
.dsh-notify-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-notify-item-open{background:var(--dsw-alias-bg-layer-1)}
.dsh-notify-line{display:flex;gap:12px;align-items:flex-start}
.dsh-notify-icon{position:relative;flex:none;width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:rgba(64,128,255,0.14);color:var(--dsw-alias-state-business-primary, #4d8dff)}
.dsh-notify-main{flex:1;min-width:0}
.dsh-notify-head{display:block;width:100%;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dsh-notify-titleLine{display:flex;align-items:flex-start;gap:8px;min-width:0;padding-top:4px}
.dsh-notify-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-business-primary, #4d8dff);margin-top:8px}
.dsh-notify-title{flex:1;min-width:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;line-height:23px;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary);font-weight:400}
.dsh-notify-unread .dsh-notify-title{font-weight:500;color:var(--dsw-alias-label-primary)}
.dsh-notify-open .dsh-notify-title{-webkit-line-clamp:unset}
.dsh-notify-when{flex:none;display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:23px;color:var(--dsw-alias-label-caption, var(--dsw-alias-label-tertiary))}
.dsh-notify-sub{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:13px;line-height:21px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dsh-notify-body{display:flex;flex-direction:column;gap:10px;margin-top:10px}
.dsh-notify-text{white-space:pre-wrap;overflow-wrap:anywhere;line-height:22px}
.dsh-notify-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}
.dsh-notify-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.dsh-notify-btn{padding:4px 12px;border-radius:6px;border:1px solid rgba(127,127,127,0.35);background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:13px}
.dsh-notify-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsh-notify-btn:disabled{opacity:0.45;cursor:default}
.dsh-notify-btn-primary{border-color:rgba(64,128,255,0.65);background:rgba(64,128,255,0.16);color:inherit}
.dsh-notify-btn-danger{border-color:rgba(220,80,80,0.65);color:var(--dsw-alias-state-error-primary, #e5484d)}
.dsh-notify-empty{padding:48px 20px;text-align:center;color:var(--dsw-alias-label-tertiary)}
.dsh-notify-error{color:var(--dsw-alias-state-error-primary, #e5484d);font-size:13px;margin:6px 0}
.dsh-notify-settings{border:1px solid rgba(127,127,127,0.25);border-radius:12px;padding:14px 16px;margin-bottom:18px;background:var(--dsw-alias-bg-layer-1)}
.dsh-notify-settings h2{margin:0 0 10px;font-size:15px;font-weight:600}
.dsh-notify-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin:8px 0}
.dsh-notify-row label{min-width:120px;color:var(--dsw-alias-label-secondary);font-size:13px}
.dsh-notify-input{flex:1 1 200px;min-width:120px;padding:4px 8px;border-radius:6px;border:1px solid rgba(127,127,127,0.45);background:transparent;color:inherit;font:inherit;font-size:13px}
.dsh-notify-hint{flex:1 1 100%;margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px}
.dsh-notify-seg{display:flex;flex-wrap:wrap;gap:6px}
.dsh-notify-seg button{padding:3px 10px;border-radius:999px;border:1px solid rgba(127,127,127,0.35);background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px}
.dsh-notify-seg button.dsh-notify-seg-on{border-color:rgba(64,128,255,0.65);background:rgba(64,128,255,0.16)}
.dsh-notify-check{display:inline-flex;align-items:center;gap:6px;font-size:13px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.dsh-notify-side{position:relative;display:inline-flex}
.dsh-notify-badge{position:absolute;top:-5px;right:-8px;min-width:14px;height:14px;padding:0 3px;box-sizing:border-box;border-radius:7px;background:var(--dsw-alias-state-error-primary, #e5484d);color:#fff;font-size:9px;font-weight:600;line-height:14px;text-align:center;pointer-events:none}
.dsh-notify-popup{position:fixed;right:16px;bottom:16px;z-index:1100;width:360px;max-width:calc(100vw - 32px);box-sizing:border-box;display:flex;gap:12px;padding:12px 14px;border-radius:12px;background:var(--dsw-alias-bg-layer-1, #1f1f22);color:var(--dsw-alias-label-primary);border:1px solid rgba(127,127,127,0.28);box-shadow:0 8px 28px rgba(0,0,0,0.28);animation:dshNotifyIn .18s ease-out}
@keyframes dshNotifyIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.dsh-notify-popup-icon{position:relative;flex:none;width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:rgba(64,128,255,0.16);color:var(--dsw-alias-state-business-primary, #4d8dff)}
.dsh-notify-popup-main{flex:1;min-width:0}
.dsh-notify-popup-title{font-weight:600;font-size:14px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsh-notify-popup-text{font-size:13px;line-height:19px;color:var(--dsw-alias-label-secondary);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;margin-top:2px}
.dsh-notify-popup-meta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);margin-top:4px}
.dsh-notify-popup-actions{display:flex;justify-content:flex-end;align-items:center;gap:8px;margin-top:8px}
.dsh-notify-popup-view{padding:4px 12px;border-radius:6px;border:1px solid rgba(64,128,255,0.65);background:rgba(64,128,255,0.16);color:inherit;cursor:pointer;font:inherit;font-size:13px}
.dsh-notify-popup-later{padding:4px 8px;border:0;background:transparent;color:var(--dsw-alias-link, var(--dsw-alias-state-business-primary, #4d8dff));cursor:pointer;font:inherit;font-size:13px}
@media (width<=640px){.dsh-notify-content{padding-inline:12px}.dsh-notify-heading{padding-top:16px}}
`

    const shared = { loaded: false, items: [], unread: 0, total: 0, latest: null, settings: {}, popup: null, attention: false, error: null }
    const listeners = new Set()
    const emit = () => { for (const listener of listeners) listener() }
    const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener) }
    const useShared = (select) => useSyncExternalStore(subscribe, () => select(shared))

    async function call(path, value) {
      const init = value === undefined
        ? { credentials: 'same-origin', headers: { accept: 'application/json' } }
        : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(value) }
      const response = await fetch(api(path), init)
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
      return body
    }

    async function refresh() {
      try {
        const state = await call('state')
        shared.items = Array.isArray(state.items) ? state.items : []
        shared.unread = Number(state.unread) || 0
        shared.total = Number(state.total) || 0
        shared.latest = state.latest ?? null
        shared.settings = state.settings && typeof state.settings === 'object' ? state.settings : {}
        shared.loaded = true
        shared.error = null
        emit()
      } catch (error) {
        shared.error = error.message
        emit()
      }
    }

    let audioCtx = null
    function getAudioCtx() {
      const AC = window.AudioContext || window.webkitAudioContext
      if (!AC) return null
      if (audioCtx === null) audioCtx = new AC()
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {})
      return audioCtx
    }
    function tone(ctx, freq, start, dur, gainValue, type) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = type || 'sine'
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0, start)
      gain.gain.linearRampToValueAtTime(gainValue, start + 0.012)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + dur)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(start)
      osc.stop(start + dur + 0.02)
    }
    function playSound(settings) {
      const name = settings.sound || 'dingdong'
      if (name === 'none') return
      const volume = Math.max(0, Math.min(1, Number(settings.volume ?? 0.7)))
      if (name === 'custom') {
        try {
          const audio = new Audio(api('sound'))
          audio.volume = volume
          audio.play().catch(() => {})
        } catch { /* 忽略 */ }
        return
      }
      const ctx = getAudioCtx()
      if (ctx === null) return
      const t0 = ctx.currentTime + 0.02
      const v = 0.25 * volume
      if (name === 'dingdong') { tone(ctx, 880, t0, 0.18, v); tone(ctx, 660, t0 + 0.16, 0.28, v) }
      else if (name === 'crisp') { tone(ctx, 1320, t0, 0.09, v, 'triangle'); tone(ctx, 1320, t0 + 0.12, 0.09, v, 'triangle') }
      else if (name === 'soft') { tone(ctx, 520, t0, 0.45, v * 0.8); tone(ctx, 780, t0 + 0.05, 0.4, v * 0.5) }
      else if (name === 'triple') { tone(ctx, 660, t0, 0.12, v); tone(ctx, 880, t0 + 0.12, 0.12, v); tone(ctx, 1100, t0 + 0.24, 0.2, v) }
    }

    function stopAttention() {
      const had = shared.popup !== null || shared.attention
      shared.popup = null
      shared.attention = false
      if (had) emit()
      call('dismiss', {}).catch(() => {})
    }

    function openPage(ctx) {
      try { ctx.get('layout')?.selectPanel(PANEL) } catch { /* 忽略 */ }
    }

    function timeAgo(iso, t) {
      const ms = Date.parse(iso)
      if (Number.isNaN(ms)) return ''
      const diff = Math.max(0, Date.now() - ms)
      const min = Math.floor(diff / 60000)
      if (min < 1) return t('justNow')
      if (min < 60) return t('minutesAgo', { n: min })
      const hours = Math.floor(min / 60)
      if (hours < 24) return t('hoursAgo', { n: hours })
      return t('daysAgo', { n: Math.floor(hours / 24) })
    }

    function BellIcon({ size }) {
      const s = size || 16
      return h('svg', { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9' }),
        h('path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }))
    }

    function SidebarIcon({ size }) {
      const unread = useShared((s) => s.unread)
      return h('span', { className: 'dsh-notify-side' },
        h(BellIcon, { size: size || 16 }),
        unread > 0 && h('span', { className: 'dsh-notify-badge' }, unread > 99 ? '99+' : String(unread)))
    }

    let overlayCtx = null

    function NotifyOverlay({ t }) {
      const popup = useShared((s) => s.popup)
      const unread = useShared((s) => s.unread)
      if (popup === null) return null
      const tr = t || fallbackT
      const item = popup
      const view = () => {
        call('read', { ids: [item.id], read: true }).then(() => refresh(), () => {})
        openPage(overlayCtx)
        stopAttention()
      }
      return ReactDOM.createPortal(
        h('div', { className: 'dsh-notify-popup', 'data-dsh-notify-popup': '', role: 'alert', 'aria-live': 'assertive' },
          h('div', { className: 'dsh-notify-popup-icon' },
            h(BellIcon, { size: 18 }),
            unread > 0 && h('span', { className: 'dsh-notify-badge' }, unread > 99 ? '99+' : String(unread))),
          h('div', { className: 'dsh-notify-popup-main' },
            h('div', { className: 'dsh-notify-popup-title' }, item.title || item.text || ''),
            item.text && item.text !== item.title && h('div', { className: 'dsh-notify-popup-text' }, item.text),
            h('div', { className: 'dsh-notify-popup-meta' }, [item.source || tr('panel'), timeAgo(item.time, tr)].filter(Boolean).join(' · ')),
            h('div', { className: 'dsh-notify-popup-actions' },
              h('button', { type: 'button', className: 'dsh-notify-popup-view', onClick: view }, tr('view')),
              h('button', { type: 'button', className: 'dsh-notify-popup-later', onClick: stopAttention }, tr('later')))),
        ),
        document.body,
      )
    }

    function ItemRow({ item, open, onToggle, onMark, onJump, onNew, t }) {
      const unread = !item.read
      return h('li', { className: ['dsh-notify-item', unread ? 'dsh-notify-unread' : '', open ? 'dsh-notify-item-open dsh-notify-open' : ''].filter(Boolean).join(' '), 'data-notify-id': item.id },
        h('div', { className: 'dsh-notify-line' },
          h('div', { className: 'dsh-notify-icon' }, h(BellIcon, { size: 16 })),
          h('div', { className: 'dsh-notify-main' },
            h('button', { type: 'button', className: 'dsh-notify-head', 'aria-expanded': open, onClick: () => onToggle(item) },
              h('span', { className: 'dsh-notify-titleLine' },
                unread && h('span', { className: 'dsh-notify-dot' }),
                h('span', { className: 'dsh-notify-title' }, item.title || item.text || ''),
                h('span', { className: 'dsh-notify-when' }, timeAgo(item.time, t))),
              !open && item.text && item.text !== item.title && h('span', { className: 'dsh-notify-sub' }, item.text)),
            open && h('div', { className: 'dsh-notify-body' },
              item.text && h('div', { className: 'dsh-notify-text' }, item.text),
              h('div', { className: 'dsh-notify-meta' }, [item.source ? `${t('source')}：${item.source}` : '', item.sessionId ? `${t('session')}：${item.sessionId}` : ''].filter(Boolean).join(' · ')),
              h('div', { className: 'dsh-notify-actions' },
                item.sessionId && h('button', { type: 'button', className: 'dsh-notify-btn dsh-notify-btn-primary', onClick: () => onJump(item) }, t('jump')),
                h('button', { type: 'button', className: 'dsh-notify-btn', onClick: () => onNew(item) }, t('newSession')),
                h('button', { type: 'button', className: 'dsh-notify-btn', onClick: () => onMark(item, !item.read) }, t(item.read ? 'markUnread' : 'markRead')))))))
    }

    function SettingsPanel({ settings, onSave, onPreview, t }) {
      const [draft, setDraft] = useState(() => ({ ...settings }))
      const [saved, setSaved] = useState(false)
      const savedKey = JSON.stringify(settings)
      useEffect(() => { setDraft({ ...settings }); setSaved(false) }, [savedKey])
      const set = (patch) => { setDraft((prev) => ({ ...prev, ...patch })); setSaved(false) }
      const save = async () => {
        try {
          await onSave({
            retentionDays: Number(draft.retentionDays), sound: draft.sound, volume: Number(draft.volume),
            soundEnabled: draft.soundEnabled !== false, popupEnabled: draft.popupEnabled !== false,
            flashEnabled: draft.flashEnabled !== false, customSoundPath: draft.customSoundPath || '',
          })
          setSaved(true)
        } catch { /* 页面会显示错误 */ }
      }
      const sounds = [['none', 'none'], ['dingdong', 'dingdong'], ['crisp', 'crisp'], ['soft', 'soft'], ['triple', 'triple'], ['custom', 'custom']]
      return h('div', { className: 'dsh-notify-settings' },
        h('h2', null, t('settings')),
        h('div', { className: 'dsh-notify-row' },
          h('label', null, t('retention')),
          h('input', { className: 'dsh-notify-input', type: 'number', min: 0, max: 3650, value: draft.retentionDays ?? 30, onChange: (e) => set({ retentionDays: e.target.value }) }),
          h('p', { className: 'dsh-notify-hint' }, t('retentionHint'))),
        h('div', { className: 'dsh-notify-row' },
          h('label', null, t('sound')),
          h('div', { className: 'dsh-notify-seg' }, sounds.map(([id, key]) => h('button', { key: id, type: 'button', className: draft.sound === id ? 'dsh-notify-seg-on' : '', onClick: () => set({ sound: id }) }, t(key)))),
          h('button', { type: 'button', className: 'dsh-notify-btn', onClick: () => onPreview({ ...draft }) }, t('preview'))),
        h('div', { className: 'dsh-notify-row' },
          h('label', null, t('volume')),
          h('input', { className: 'dsh-notify-input', type: 'range', min: 0, max: 100, value: Math.round(Number(draft.volume ?? 0.7) * 100), onChange: (e) => set({ volume: Number(e.target.value) / 100 }) })),
        draft.sound === 'custom' && h('div', { className: 'dsh-notify-row' },
          h('label', null, t('customPath')),
          h('input', { className: 'dsh-notify-input', type: 'text', value: draft.customSoundPath || '', placeholder: 'D:\\sounds\\notify.mp3', onChange: (e) => set({ customSoundPath: e.target.value }) }),
          h('p', { className: 'dsh-notify-hint' }, t('customPathHint'))),
        h('div', { className: 'dsh-notify-row' },
          h('label', { className: 'dsh-notify-check' }, h('input', { type: 'checkbox', checked: draft.popupEnabled !== false, onChange: (e) => set({ popupEnabled: e.target.checked }) }), t('popup')),
          h('label', { className: 'dsh-notify-check' }, h('input', { type: 'checkbox', checked: draft.flashEnabled !== false, onChange: (e) => set({ flashEnabled: e.target.checked }) }), t('flash')),
          h('label', { className: 'dsh-notify-check' }, h('input', { type: 'checkbox', checked: draft.soundEnabled !== false, onChange: (e) => set({ soundEnabled: e.target.checked }) }), t('soundEnabled'))),
        h('div', { className: 'dsh-notify-row' },
          h('button', { type: 'button', className: 'dsh-notify-btn dsh-notify-btn-primary', onClick: save }, t('save')),
          saved && h('span', { className: 'dsh-notify-meta' }, t('saved'))),
      )
    }

    function NotifyView({ t, ctx }) {
      const items = useShared((s) => s.items)
      const unread = useShared((s) => s.unread)
      const total = useShared((s) => s.total)
      const settings = useShared((s) => s.settings)
      const error = useShared((s) => s.error)
      const [view, setView] = useState('all')
      const [openId, setOpenId] = useState(null)
      const [showSettings, setShowSettings] = useState(false)
      const [confirmClear, setConfirmClear] = useState(false)
      const [localError, setLocalError] = useState(null)

      useEffect(() => { refresh() }, [])

      const mark = (item, read) => {
        call('read', { ids: [item.id], read }).then(() => refresh(), (reason) => setLocalError(reason.message))
      }
      const toggle = (item) => {
        const next = openId === item.id ? null : item.id
        setOpenId(next)
        if (next !== null && !item.read) mark(item, true)
      }
      const markAll = () => { call('read', { all: true }).then(() => refresh(), (reason) => setLocalError(reason.message)) }
      const clear = () => {
        if (!confirmClear) { setConfirmClear(true); return }
        setConfirmClear(false)
        call('clear', { confirm: true }).then(() => refresh(), (reason) => setLocalError(reason.message))
      }
      const saveSettings = async (patch) => {
        try { await call('settings', patch); await refresh(); setLocalError(null) } catch (reason) { setLocalError(reason.message); throw reason }
      }
      const test = () => {
        call('send', { title: t('testTitle'), text: t('testText'), source: t('testSource') }).then(() => refresh(), (reason) => setLocalError(reason.message))
      }
      const jump = (item) => {
        try {
          const workspace = ctx.get('uiWorkspace')
          if (!workspace || typeof workspace.openSession !== 'function') throw new Error('uiWorkspace 不可用')
          workspace.openSession(item.sessionId)
        } catch { setLocalError(t('jumpFailed')) }
      }
      const newSession = (item) => {
        try {
          const workspace = ctx.get('uiWorkspace')
          if (!workspace || typeof workspace.startSession !== 'function') throw new Error('uiWorkspace 不可用')
          const ws = ctx.get('workspaces')?.list?.getSnapshot?.()
          const list = Array.isArray(ws?.items) ? ws.items : []
          const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
          let workspaceId
          if (item.workspacePath) { const hit = list.find((w) => norm(w.path) === norm(item.workspacePath)); if (hit) workspaceId = hit.workspaceId }
          if (workspaceId === undefined && item.sessionId) { const hit = list.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(item.sessionId)); if (hit) workspaceId = hit.workspaceId }
          if (workspaceId === undefined) {
            const byId = ctx.get('sessions')?.list?.getSnapshot?.()?.byId ?? {}
            let best, bestTime = -Infinity
            for (const w of list) {
              let latest = -Infinity
              for (const id of w.sessionIds ?? []) latest = Math.max(latest, byId?.[id]?.updatedAt ?? -Infinity)
              if (latest === -Infinity) latest = Date.parse(w.createdAt) || 0
              if (best === undefined || latest > bestTime) { best = w.workspaceId; bestTime = latest }
            }
            workspaceId = best
          }
          const lines = [`> ${item.title || item.text || ''}`, `> [通知 from ${item.source || t('panel')}]`]
          for (const line of String(item.text || '').split('\n')) if (line.trim() !== '') lines.push(`> ${line}`)
          workspace.startSession(workspaceId, { prompt: lines.join('\n'), whenDraftExists: 'replace' })
        } catch (reason) { setLocalError(t('newFailed', { message: reason?.message ?? String(reason) })) }
      }

      const shown = view === 'unread' ? items.filter((item) => !item.read) : items
      const keep = Number(settings.retentionDays ?? 30) > 0 ? t('keepDays', { n: settings.retentionDays }) : t('keepForever')
      return h('div', { className: 'dsh-notify-page' },
        h('div', { className: 'dsh-notify-scroll' },
          h('div', { className: 'dsh-notify-content' },
            h('div', { className: 'dsh-notify-heading' },
              h('h1', null, t('title')),
              h('div', { className: 'dsh-notify-tools' },
                h('button', { type: 'button', className: 'dsh-notify-btn', disabled: unread === 0, onClick: markAll }, t('markAll')),
                confirmClear
                  ? h(React.Fragment, null,
                    h('button', { type: 'button', className: 'dsh-notify-btn dsh-notify-btn-danger', onClick: clear }, t('confirmClear')),
                    h('button', { type: 'button', className: 'dsh-notify-btn', onClick: () => setConfirmClear(false) }, t('cancel')))
                  : h('button', { type: 'button', className: 'dsh-notify-btn', disabled: total === 0, onClick: clear }, t('clear')),
                h('button', { type: 'button', className: 'dsh-notify-btn', onClick: () => setShowSettings((v) => !v) }, t('settings')),
                h('button', { type: 'button', className: 'dsh-notify-btn', onClick: test }, t('test')))),
            h('div', { className: 'dsh-notify-status' },
              h('span', null, t('unreadCount', { n: unread })),
              h('span', null, t('totalCount', { n: total })),
              h('span', null, keep)),
            (error || localError) && h('div', { className: 'dsh-notify-error' }, error ? t('loadFailed', { message: error }) : localError),
            showSettings && h(SettingsPanel, { settings, onSave: saveSettings, onPreview: (draft) => playSound(draft), t }),
            h('div', { className: 'dsh-notify-tabs' },
              h('button', { type: 'button', className: `dsh-notify-tab${view === 'all' ? ' dsh-notify-tab-active' : ''}`, onClick: () => setView('all') }, `${t('all')} ${total}`),
              h('button', { type: 'button', className: `dsh-notify-tab${view === 'unread' ? ' dsh-notify-tab-active' : ''}`, onClick: () => setView('unread') }, `${t('unread')} ${unread}`)),
            shown.length === 0
              ? h('div', { className: 'dsh-notify-empty' }, view === 'unread' ? t('emptyUnread') : t('empty'))
              : h('ul', { className: 'dsh-notify-list' }, shown.map((item) => h(ItemRow, {
                key: item.id, item, open: openId === item.id, onToggle: toggle, onMark: mark, onJump: jump, onNew: newSession, t,
              }))),
          )),
      )
    }

    function NotifyPage({ translate, t, ctx }) {
      const tr = translate || t || fallbackT
      return h(NotifyView, { t: tr, ctx })
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        overlayCtx = ctx
        const t = ctx.locale.bind(NS)
        ctx.effect(() => {
          const d1 = ctx.locale.register(NS, 'zh', STR.zh)
          const d2 = ctx.locale.register(NS, 'en', STR.en)
          return () => { d1(); d2() }
        }, 'notify: locale')
        ctx.effect(() => {
          if (typeof document === 'undefined' || document.getElementById('dsh-notify-style')) return () => {}
          const tag = document.createElement('style')
          tag.id = 'dsh-notify-style'
          tag.textContent = CSS
          document.head.appendChild(tag)
          return () => tag.remove()
        }, 'notify: styles')
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL, locale: NS, inject: () => ({ translate: t }),
        }, (props) => h(NotifyPage, { translate: props?.translate ?? t, ctx })))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL, order: 11, locale: NS, label: () => t('panel'),
        }, SidebarIcon))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: PANEL, order: 1000, locale: NS, registrant: OWNER,
        }, (props) => h(NotifyOverlay, { t: props?.t ?? t })))

        let source = null
        const open = () => {
          if (source !== null || typeof EventSource !== 'function') return
          source = new EventSource(api('events'), { withCredentials: true })
          source.onmessage = (event) => {
            let data
            try { data = JSON.parse(event.data) } catch { return }
            if (data?.type === 'new' && data.item) {
              shared.attention = true
              const settings = shared.settings
              refresh()
              if (settings.popupEnabled !== false) { shared.popup = data.item; emit() }
              if (settings.soundEnabled !== false) playSound(settings)
            } else if (data?.type === 'change') {
              refresh()
            }
          }
          source.onopen = () => { refresh() }
          source.onerror = () => { /* EventSource 自动重连 */ }
        }
        const close = () => { try { source?.close() } catch { /* 忽略 */ } ; source = null }
        const onVisible = () => {
          if (document.visibilityState === 'visible') { open(); refresh(); stopAttention() } else close()
        }
        const onPointerDown = (event) => {
          if (shared.popup === null && !shared.attention) return
          const target = event.target
          if (target && typeof target.closest === 'function' && target.closest('[data-dsh-notify-popup]')) return
          stopAttention()
        }
        const onFocus = () => { if (shared.popup !== null || shared.attention) stopAttention() }
        ctx.effect(() => {
          document.addEventListener('visibilitychange', onVisible)
          document.addEventListener('pointerdown', onPointerDown, true)
          window.addEventListener('focus', onFocus)
          onVisible()
          return () => {
            document.removeEventListener('visibilitychange', onVisible)
            document.removeEventListener('pointerdown', onPointerDown, true)
            window.removeEventListener('focus', onFocus)
            close()
          }
        }, 'notify: events')
      },
    }
  },
})
