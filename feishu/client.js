/**
 * Client half of the feishu plugin: the 「飞书」 tab — folder tree, rendered Markdown (blocks parse on the host),
 * local cache, reading themes, two-way sync with the local mirror. CJS factory on __ModuleLoader__, only
 * `require("react")`; `unwrap()` strips the gateway envelope and the descriptor list must match the host 1:1.
 */
;(function registerFeishuClient(global) {
  const loader = global && global.__ModuleLoader__
  if (!loader || typeof loader.load !== 'function') return
  loader.load({
    id: 'dsh-plugin-feishu', factory: function (require) {
      const exports = {}
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
      const React = require('react')
      const el = React.createElement

      const NS = 'feishu'
      const PKG = 'dsh-plugin-feishu'
      /** Slot key of the main-interface tab row; the disposer belongs to the caller's fiber. */ const VIEW = 'conversation.view'
      /** Settings page slot: the numbers live here so nobody needs a session to change them. */ const SECTION = 'settings.section'
      const TAB_ID = 'feishu'
      /** Right of 「对话」(0) / 「轨迹」(10) / 「Git」(20) / 「语雀」(30). */ const TAB_ORDER = 40
      /** Authorization: poll every 2s, stop after 180s (one line, never a hang). */ const AUTH_POLL_MS = 2000
      const AUTH_TIMEOUT_MS = 180000
      /** One page of search hits is plenty for a picker. */ const zh = {
        'view.tab': '飞书', 'view.loading': '加载中…', 'view.refresh': '刷新', 'connect.title': '连接飞书', 'connect.go': '去授权', 'connect.opening': '打开中…', 'connect.hint1': '点下面的「去授权」，会在新标签打开飞书的授权页；还没登录就先登录。', 'connect.hint2': '在飞书里同意授权后回到这一页，状态会自动刷新。', 'connect.waiting': '已打开授权页：正在等待飞书返回结果（每 2 秒查一次）。', 'connect.timeout': '三分钟还没等到授权完成：在飞书里完成授权后，回到这一页点一次「刷新」。', 'connect.footer': '授权只在飞书官方页面进行：本插件不接触你的账号密码。', 'connect.expiredTitle': '飞书授权已过期', 'connect.expiredHint': '飞书授权已失效（refresh_token 过期或被撤销），需要重新授权一次；授权后会自动恢复。', 'connect.reauth': '重新授权', 'connect.link': '浏览器没有自动打开？点这里打开授权页', 'status.line': '{login} · {folder} · {count} 篇', 'status.noLogin': '未登录', 'status.noFolder': '未指定文件夹', 'list.mine': '我的笔记', 'list.searchTab': '搜索结果', 'list.searchPlaceholder': '搜索笔记', 'list.search': '搜索', 'list.hidden': '（隐藏 {n} 个非笔记文档，AI 可处理）', 'list.empty': '这个笔记本还没有笔记', 'list.noHit': '没有匹配的笔记', 'list.needQuery': '输入关键词后回车搜索', 'list.source': '数据来源：飞书云文档 · 笔记视图', 'doc.titlePlaceholder': '文档标题', 'doc.bodyPlaceholder': '正文（Markdown）', 'doc.save': '保存', 'doc.never': '未读取', 'doc.new': '新建', 'doc.delete': '删除', 'doc.deleteArmed': '再点一次删除', 'doc.saved': '已追加到该文档', 'doc.created': '已新建文档', 'doc.deleted': '已移入回收站', 'doc.armed': '再点一次「删除」就会移入回收站（不可撤销）', 'doc.needTitle': '新建需要先填标题', 'doc.needBody': '新建的文档至少要有一点正文', 'doc.meta': '{count} 字 · 更新于 {updated}', 'doc.original': '原文 ↗', 'doc.noLink': '暂无原文链接', 'nav.root': '根目录', 'nav.up': '返回上级', 'nav.folder': '文件夹', 'doc.read': '阅读', 'doc.source': '源码', 'doc.empty': '（这篇文档没有正文）', 'doc.theme': '主题', 'doc.updated': '已更新（覆盖原正文）', 'doc.updatedBackup': '已更新（旧版留了一份快照）', 'doc.draftRestored': '已载入本地未保存的修改（点保存才写入飞书）', 'doc.mode': '模式', 'doc.live': '实时', 'doc.sidebar': '收起侧栏', 'cache.hit': '缓存 {age}前', 'cache.fresh': '刚从飞书取回', 'cache.ttl': '{ttl} 分钟后过期', 'cache.refresh': '强制刷新', 'cache.clear': '清缓存', 'cache.cleared': '已清 {n} 条缓存（{kb} KB）', 'cache.off': '未缓存', 'cache.minute': '{n} 分钟', 'cache.just': '不到 1 分钟', }
      function interpolate(template, params) {
        const source = typeof template === 'string' ? template : ''
        if (!params) return source
        return source.replace(/\{(\w+)\}/g, function (whole, key) {
          const value = params[key]
          return value === undefined || value === null ? whole : String(value)
        })
      }
      function makeT(bind) {
        return function (key, params) {
          const template = typeof bind === 'function' ? bind(key) : undefined
          return interpolate(template === undefined || template === null ? zh[key] || key : template, params)
        }
      }
      const fallbackT = makeT(null)
      const TYPE_SYMBOL = PKG + '#json'
      /** Strict codec carrying `create()`; without it `$mount` fails and every button is dead. */ const strictCodec = function (typeSymbol) { return Object.freeze({ mode: 'strict', typeSymbol: typeSymbol, create: function () { return Object.freeze({ parse: function (value) { return value } }) } }) }
      const descriptor = function (method, parameters) {
        return Object.freeze({
          id: PKG + '#' + NS + '/' + method, service: NS, namespace: NS, method: method, invocation: Object.freeze({ kind: 'direct' }),
          parameters: Object.freeze(parameters.map(function (name) { return Object.freeze({ name: name, wire: name, source: 'json', codec: strictCodec(TYPE_SYMBOL) }) })),
          result: strictCodec(TYPE_SYMBOL), })
      }
      /** The host half declares these nine, in this order, with these parameter names. */
      const REMOTE = Object.freeze({
        package: PKG, descriptors: Object.freeze([
          descriptor('status', []), descriptor('authUrl', []), descriptor('authPoll', []), descriptor('search', ['q', 'count']), descriptor('list', ['folderToken', 'pageToken']), descriptor('getDoc', ['id', 'type', 'refresh']), descriptor('saveDoc', ['id', 'title', 'body', 'folderToken']), descriptor('deleteDoc', ['id', 'type']), descriptor('clearCache', ['scope']), // 「实时」模式：编辑一个块后请宿主重新解析（不落库）。
          descriptor('preview', ['text']), descriptor('getSettings', []), descriptor('updateSettings', ['patch']),
          descriptor('createFolder', ['name', 'folderToken']), descriptor('renameDoc', ['id', 'name', 'docType']),
          descriptor('moveDoc', ['id', 'folderToken', 'docType']), descriptor('localSearch', ['q', 'limit']), descriptor('deleteFolder', ['id']), descriptor('renameFolder', ['id', 'name', 'parentToken']), descriptor('syncLocal', []), descriptor('getImages', ['id']), ]), })
      const METHOD_NAMES = REMOTE.descriptors.map(function (item) { return item.method })
      const messageOf = function (error) { return error ? String(error.message == null ? error : error.message) : '未知错误' }
      /** Strip the gateway's one envelope layer: `{ok:true,value}` -> value. */
      function unwrap(result) {
        if (result && result.ok) return result.value
        const err = result && result.error
        throw new Error(err ? (err.code || '?') + '：' + (err.message || '') : '宿主返回了空响应')
      }
      /** A zero-parameter method must be called with no argument at all (`status()`). */
      const NO_ARGUMENT_METHODS = new Set(REMOTE.descriptors.filter(function (item) { return item.parameters.length === 0 }).map(function (item) { return item.method }))
      function makePanel(holder) {
        const call = function (fn) {
          return Promise.resolve().then(function () {
            const service = holder.service
            if (!service) throw new Error(holder.note ? '宿主半边不可用：' + holder.note : '宿主半边尚未提供 remote.' + NS + ' 服务')
            return fn(service)
          }).then(unwrap)
        }
        const api = { available: function () { return holder.service !== null } }
        /** Re-render hook: the namespace may arrive after this tab mounted. */
        api.subscribe = function (listener) { holder.listeners.add(listener); return function () { holder.listeners.delete(listener) } }
        for (const method of METHOD_NAMES) {
          api[method] = function (...args) { return call(function (service) { return NO_ARGUMENT_METHODS.has(method) ? service[method]() : service[method](...args) }) }
        }
        return api
      }
      const S = {
        root: { flex: '1 1 0', minHeight: 0, boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 16px', overflow: 'hidden', color: 'var(--dsw-alias-label-primary, inherit)', fontSize: 13, lineHeight: 1.55 }, dim: { opacity: 0.6, fontSize: 12.5 }, errorRow: { padding: '6px 9px', borderRadius: 6, fontSize: 12.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--dsw-alias-state-error-primary, #e5484d)', border: '1px solid var(--dsw-alias-state-error-primary, rgba(229,72,77,.6))' }, rowEnd: { display: 'flex', alignItems: 'center', gap: 8 }, card: { margin: 'auto', width: '100%', maxWidth: 460, boxSizing: 'border-box', padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 10, border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))', borderRadius: 12, background: 'var(--dsw-alias-bg-base, transparent)' }, cardTitle: { fontSize: 15, fontWeight: 600 }, cardHint: { opacity: 0.75, fontSize: 12.5 }, cardWarn: { color: 'var(--dsw-alias-state-error-primary, #e5484d)', fontSize: 12.5 }, statusRow: { display: 'flex', alignItems: 'center', gap: 10, minHeight: 24, flex: 'none' }, statusText: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.85 }, split: { display: 'flex', gap: 14, flex: '1 1 auto', minHeight: 0, alignItems: 'stretch' }, side: { flex: '0 0 300px', width: 300, minWidth: 300, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 8 }, segRow: { display: 'flex', gap: 6, flex: 'none', flexWrap: 'wrap' }, seg: { padding: '4px 10px', fontSize: 12.5, borderRadius: 999, cursor: 'pointer', color: 'inherit', background: 'transparent', font: 'inherit', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))' }, searchRow: { display: 'flex', gap: 6, alignItems: 'center', flex: 'none' }, input: { flex: '1 1 auto', minWidth: 0, padding: '6px 9px', fontSize: 13, color: 'inherit', background: 'transparent', borderRadius: 6, outline: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))' }, list: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.3))', background: 'var(--dsw-alias-bg-base, transparent)' }, listEmpty: { padding: '10px 9px', opacity: 0.6, fontSize: 12.5 }, item: { padding: '7px 9px', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 2, borderBottom: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.14))' }, itemTitle: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13 }, itemMeta: { opacity: 0.55, fontSize: 11.5 }, main: { flex: '1 1 auto', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 8 }, titleInput: { flex: '1 1 auto', minWidth: 0, boxSizing: 'border-box', padding: '7px 9px', fontSize: 15, fontWeight: 600, color: 'inherit', background: 'transparent', borderRadius: 6, outline: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))' }, body: { flex: '1 1 auto', minHeight: 120, boxSizing: 'border-box', width: '100%', padding: '9px 10px', fontSize: 13, lineHeight: 1.6, color: 'inherit', resize: 'none', overflowY: 'auto', background: 'transparent', borderRadius: 6, outline: 'none', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))' }, btn: { padding: '5px 12px', fontSize: 12.5, borderRadius: 6, cursor: 'pointer', color: 'inherit', background: 'transparent', font: 'inherit', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))' }, btnSmall: { padding: '4px 9px', fontSize: 12, borderRadius: 5, cursor: 'pointer', color: 'inherit', background: 'transparent', font: 'inherit', flex: 'none', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.4))' }, footer: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 'none' }, meta: { marginLeft: 'auto', opacity: 0.6, fontSize: 12 }, link: { color: 'var(--dsw-alias-state-business-primary, #4d6bfe)', fontSize: 12, textDecoration: 'none' }, }
      S.btnPrimary = Object.assign({}, S.btn, { color: 'var(--dsw-alias-state-business-primary, #4d6bfe)', borderColor: 'var(--dsw-alias-state-business-primary, rgba(77,107,254,.7))' }); S.btnDanger = Object.assign({}, S.btnSmall, { color: 'var(--dsw-alias-state-error-primary, #d92b2b)', borderColor: 'var(--dsw-alias-state-error-primary, rgba(217,43,43,.7))' })
      S.itemActive = Object.assign({}, S.item, { background: 'var(--dsw-alias-bg-elevated, rgba(127,127,127,.12))', boxShadow: 'inset 2px 0 0 var(--dsw-alias-state-business-primary, #4d6bfe)' }); S.segActive = Object.assign({}, S.seg, { color: 'var(--dsw-alias-state-business-primary, #4d6bfe)', borderColor: 'var(--dsw-alias-state-business-primary, rgba(77,107,254,.7))' })
      const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
      const FALLBACK = { bg: 'transparent', fg: 'inherit', accent: 'var(--dsw-alias-state-business-primary, #4d6bfe)', code: 'var(--dsw-alias-bg-elevated, rgba(127,127,127,.14))', border: 'var(--dsw-alias-border-l2, rgba(127,127,127,.3))', heading: 'inherit', font: 'inherit', radius: '8px' }
      const STORE = { view: null, mine: null, doc: null, tree: null, at: 0 }
      /** 上次的位置（localStorage，重启文件还在）：选中的目录、展开的目录、上次打开的笔记。 */
      const REMEMBER = {
        get(k, d) { try { const raw = global.localStorage.getItem('fk.' + k); return raw === null ? d : JSON.parse(raw) } catch { return d } },
        set(k, v) { try { global.localStorage.setItem('fk.' + k, JSON.stringify(v)) } catch { /* private mode */ } },
      }
      /** 写操作后的索引同步定时器（防抖，避免每次点都全量重建）。 */
      const SYNC = { timer: 0 }
      const THEMES = [
        { id: 'plain', name: '跟随', vars: {} }, { id: 'paper', name: '纸张', vars: { '--fk-bg': '#fbf7ee', '--fk-fg': '#2a2721', '--fk-accent': '#b0702f', '--fk-code': '#f1e8d7', '--fk-border': '#e2d7c2', '--fk-heading': '#8a5a24', '--fk-font': 'Georgia, "Songti SC", serif', '--fk-radius': '12px' } }, { id: 'dark', name: '暗色', vars: { '--fk-bg': '#17181c', '--fk-fg': '#d7dae0', '--fk-accent': '#7aa2ff', '--fk-code': '#212430', '--fk-border': '#2b2f3a', '--fk-heading': '#9db6ff', '--fk-font': 'inherit', '--fk-radius': '12px' } }, { id: 'neon', name: '霓虹', vars: { '--fk-bg': '#0d0f1a', '--fk-fg': '#c9d4ff', '--fk-accent': '#22d3ee', '--fk-code': '#131a2c', '--fk-border': '#1f2a44', '--fk-heading': '#f472b6', '--fk-font': 'ui-sans-serif, system-ui', '--fk-radius': '14px' } }, { id: 'mono', name: '墨白', vars: { '--fk-bg': '#ffffff', '--fk-fg': '#111111', '--fk-accent': '#111111', '--fk-code': '#f2f2f2', '--fk-border': '#dddddd', '--fk-heading': '#000000', '--fk-font': 'ui-serif, Georgia, serif', '--fk-radius': '2px' } }, ]
      const varOf = function (key) { return 'var(--fk-' + key + ', ' + FALLBACK[key] + ')' }
      const MODAL_BG = { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.38)', zIndex: 90, display: 'flex', alignItems: 'center', justifyContent: 'center' }
      const MODAL_CARD = { minWidth: 270, padding: 18, borderRadius: 12, background: 'var(--dsw-alias-bg-overlay, #1f1f22)', border: '1px solid var(--dsw-alias-border-l2, #444)', boxShadow: '0 12px 40px rgba(0,0,0,.45)', display: 'flex', flexDirection: 'column', gap: 10 }
      const M = {
        pane: { flex: '1 1 auto', minHeight: 120, overflowY: 'auto', padding: '8px 16px 16px', borderRadius: varOf('radius'), border: '1px solid ' + varOf('border'), background: varOf('bg'), color: varOf('fg'), fontFamily: varOf('font'), lineHeight: 1.72, transition: 'background .18s ease, color .18s ease' }, h: [null, 20, 18, 16.5, 15, 14, 13.5].map(function (size) { return { fontSize: size, fontWeight: 700, margin: '18px 0 6px', lineHeight: 1.35, color: varOf('heading') } }), p: { margin: '8px 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }, code: { fontFamily: MONO, fontSize: 12.5, padding: '1px 5px', borderRadius: 4, background: varOf('code') }, block: { fontFamily: MONO, fontSize: 12.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere', margin: '10px 0', padding: '10px 12px', borderRadius: 8, background: varOf('code'), border: '1px solid ' + varOf('border') }, list: { margin: '8px 0', paddingLeft: 24 }, li: { margin: '3px 0' }, table: { borderCollapse: 'collapse', margin: '10px 0', fontSize: 12.5 }, quote: { margin: '10px 0', padding: '4px 0 4px 12px', borderLeft: '3px solid ' + varOf('accent'), opacity: 0.9, whiteSpace: 'pre-wrap' }, cell: { border: '1px solid ' + varOf('border'), padding: '5px 10px', textAlign: 'left', verticalAlign: 'top', wordBreak: 'break-word' }, link: { color: varOf('accent'), textDecoration: 'underline' }, hr: { border: 0, borderTop: '1px solid ' + varOf('border'), margin: '16px 0' }, badge: { fontSize: 11.5, opacity: 0.7, marginLeft: 'auto' }, crumb: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: 'none', fontSize: 12.5 }, crumbBtn: { padding: 0, border: 0, background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', textDecoration: 'underline' }, chip: { padding: '3px 10px', fontSize: 11.5, borderRadius: 999, cursor: 'pointer', color: 'inherit', background: 'transparent', font: 'inherit', border: '1px solid rgba(127,127,127,.35)' }, /** One button + a small list, so the header stays two buttons wide instead of nine chips. */
        menu: { position: 'relative', display: 'inline-flex', flex: 'none' }, menuList: { position: 'absolute', top: '100%', right: 0, marginTop: 4, zIndex: 40, minWidth: 132, display: 'flex', flexDirection: 'column', padding: 4, gap: 2, borderRadius: 9, background: 'var(--dsw-alias-bg-base, #fff)', border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))', boxShadow: '0 10px 28px rgba(0,0,0,.24)' }, menuItem: { textAlign: 'left', padding: '5px 9px', fontSize: 12.5, borderRadius: 6, cursor: 'pointer', color: 'inherit', background: 'transparent', font: 'inherit', border: 0 }, menuActive: { textAlign: 'left', padding: '5px 9px', fontSize: 12.5, borderRadius: 6, cursor: 'pointer', color: 'var(--dsw-alias-state-business-primary, #4d6bfe)', background: 'var(--dsw-alias-bg-elevated, rgba(127,127,127,.14))', font: 'inherit', border: 0 }, liveBox: { margin: '6px 0', padding: '8px 10px', borderRadius: 8, border: '1px dashed ' + varOf('accent'), background: 'transparent' }, }
      /* hide the host width handles: on a panel they only resize the composer behind it */ try { if (typeof document !== 'undefined' && document.head && !document.getElementById('dsh-panel-width-handles')) document.head.appendChild(Object.assign(document.createElement('style'), { id: 'dsh-panel-width-handles', textContent: '[data-conversation-content]:has([data-dsh-panel]) [data-width-handle]{display:none!important}' })) } catch (e) { /* no DOM */ }
      /** Notebook icons: a name→emoji table keeps the sidebar scannable with no image assets. */
      const emptyDoc = function () { return { id: '', title: '', originalTitle: '', body: '', type: 'docx', updatedAt: null, url: '', blocks: [], cached: false, fetchedAt: 0, ttlMinutes: 0 } }
      const pad2 = function (value) { return (value < 10 ? '0' : '') + value }
      /** 飞书的时间戳是**秒**，本地是毫秒；统一按"小于 1e12 就是秒"归一，别再显示 1795071365。 */
      function toMillis(value) {
        const n = Number(value)
        if (!Number.isFinite(n) || n <= 0) return 0
        return n < 1e12 ? n * 1000 : n
      }
      function formatTime(value) {
        if (!value) return ''
        const date = new Date(toMillis(value))
        if (Number.isNaN(date.getTime())) return String(value)
        return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes())
      }
      /** "字数" = characters that are not whitespace; good enough for a document counter. */
      function countWords(text) { return typeof text === 'string' ? text.replace(/\s+/g, '').length : 0 }
      /** `window.open` is absent off-browser (tests); a blocked popup must not throw either. */
      function openExternal(url) { try { if (typeof window !== 'undefined' && typeof window.open === 'function') window.open(url, '_blank', 'noopener,noreferrer') } catch { /* blocked popup: the URL stays on screen */ } }
      /** Inline runs: never HTML, only React text nodes — so there is no injection surface. */
      /** 文本里的 \n → <br>（HTML 折叠换行，"一行一条记录"的笔记必须自己断开）。 */
      function renderRuns(runs, prefix) {
        return (Array.isArray(runs) ? runs : []).map(function (run, index) {
          const key = prefix + '-' + index
          const text = String(run && run.text != null ? run.text : '')
          if (!text) return null
          const parts = text.split('\n')
          const broken = parts.length > 1
          let node = broken ? parts.flatMap(function (part, at) { return at ? [el('br', { key: key + 'b' + at }), part] : [part] }) : text
          if (run.code === true) node = el('code', { key: key, style: M.code }, node)
          if (run.bold === true) node = el('strong', { key: key }, node)
          if (run.italic === true) node = el('em', { key: key }, node)
          if (run.strike === true) node = el('s', { key: key }, node)
          if (run.link) node = el('a', { key: key, href: String(run.link), target: '_blank', rel: 'noopener noreferrer', style: M.link }, node)
          return node
        })
      }
      function renderBlock(block, index) {
        const key = 'b' + index
        const type = block && block.type
        if (type === 'heading') return el('div', { key: key, style: M.h[Math.min(6, Math.max(1, Number(block.level) || 1))] }, renderRuns(block.runs, key))
        if (type === 'paragraph') return el('div', { key: key, style: M.p }, renderRuns(block.runs, key))
        if (type === 'code') return el('pre', { key: key, style: M.block }, el('code', { style: { fontFamily: MONO } }, String(block.text || '')))
        if (type === 'list') return el(block.ordered ? 'ol' : 'ul', { key: key, style: M.list }, (Array.isArray(block.items) ? block.items : []).map(function (item, position) {
          const level = Number(item && item.level) || 0
          return el('li', { key: key + '-' + position, style: level ? Object.assign({}, M.li, { marginLeft: level * 16 }) : M.li }, renderRuns(item && item.runs, key + '-' + position))
        }))
        if (type === 'quote') return el('div', { key: key, style: M.quote }, renderRuns(block.runs, key))
        if (type === 'table') {
          const cellOf = function (runs, cellKey, head) { return el(head ? 'th' : 'td', { key: cellKey, style: M.cell }, renderRuns(runs, cellKey)) }
          return el('table', { key: key, style: M.table }, el('thead', null, el('tr', null, (block.header || []).map(function (runs, column) { return cellOf(runs, 'h' + column, true) }))), el('tbody', null, (block.rows || []).map(function (row, rowIndex) {
              return el('tr', { key: 'r' + rowIndex }, (row || []).map(function (runs, column) { return cellOf(runs, 'r' + rowIndex + 'c' + column, false) }))
            })))
        }
        if (type === 'hr') return el('hr', { key: key, style: M.hr })
        return null
      }
      /** 一键下拉（label ▾ + 小列表）：主题与文档模式共用。 */
      function Menu(props) {
        const items = Array.isArray(props.items) ? props.items : []
        return el('div', { style: M.menu }, el('button', { type: 'button', style: S.btnSmall, 'aria-haspopup': 'listbox', 'aria-expanded': props.open === true, onClick: function (ev) { ev.stopPropagation(); props.onToggle() } }, props.label + ' ▾'), props.open === true ? el('div', { role: 'listbox', style: M.menuList }, items.map(function (item) {
            const active = item.id === props.value
            return el('button', { key: item.id, type: 'button', role: 'option', 'aria-selected': active, style: active ? M.menuActive : M.menuItem, onClick: function (ev) { ev.stopPropagation(); props.onPick(item.id) } }, (active ? '✓ ' : '') + item.name)
          })) : null)
      }
      function LiveView(props) {
        const blocks = Array.isArray(props.blocks) ? props.blocks : []
        if (!blocks.length)           return el('div', { style: Object.assign({}, M.pane, props.vars || {}, { opacity: 0.6 }) }, el('div', { contentEditable: true, suppressContentEditableWarning: true, style: { minHeight: 40, outline: 'none' }, onInput: function (ev) { props.onDraft(ev.currentTarget.textContent || '') }, onBlur: function () { void props.onCommit() } }, props.emptyText || ''))        
        return el('div', { style: Object.assign({}, M.pane, props.vars || {}) }, blocks.map(function (block, index) {
          const editing = index === props.editing
          const style = editing ? (block.type === 'heading' ? M.h[Math.min(6, Math.max(1, Number(block.level) || 1))] : M.p) : { cursor: 'text' }
          return el('div', {
            key: 'b' + index, ref: editing ? function (node) { if (node) node.focus() } : undefined, contentEditable: editing ? 'true' : 'false', suppressContentEditableWarning: true, spellCheck: false, style: Object.assign({ outline: 'none', borderRadius: 4, margin: '2px -4px', padding: '0 4px' }, style, editing ? { background: 'var(--dsw-alias-bg-elevated, rgba(127,127,127,.12))' } : null), onClick: editing ? undefined : function () { props.onEdit(index) }, onInput: editing ? function (ev) { props.onDraft(ev.currentTarget.textContent || '') } : undefined, onBlur: editing ? function () { void props.onCommit() } : undefined, }, editing ? String(block.raw || '') : el('div', { style: { pointerEvents: 'none' } }, renderBlock(block, index)))
        }))
      }
      function MarkdownView(props) {
        const blocks = Array.isArray(props.blocks) ? props.blocks : []
        const style = Object.assign({}, M.pane, props.vars || {})
        if (!blocks.length) return el('div', { style: Object.assign({}, style, { opacity: 0.6 }) }, props.emptyText || '')
        return el('div', { style: style, 'data-feishu-md': 'blocks' }, blocks.map(renderBlock))
      }
      /** Settings page: every number goes through the host, which fills defaults and clamps. */
      function FeishuSettings(props) {
        const panel = props.panel
        const [surface, setSurface] = React.useState(null); const [note, setNote] = React.useState(''); const [busy, setBusy] = React.useState(false)
        const load = function () { void panel.getSettings().then(setSurface).catch(function (error) { setNote(messageOf(error)) }) }
        React.useEffect(load, [])
        const values = (surface && surface.values) || {}
        const save = function () {
          setBusy(true); setNote('')
          void panel.updateSettings(values).then(function (value) { setSurface(Object.assign({}, surface, { values: value.values })); setNote('已保存，立即生效') })
            .catch(function (error) { setNote(messageOf(error)) }).finally(function () { setBusy(false) })
        }
        const rows = ((surface && surface.fields) || []).map(function (field) {
          return el('label', { key: field.key, style: S.rowEnd }, el('span', { style: Object.assign({}, S.dim, { minWidth: 160 }) }, field.label),
            el('input', { style: S.input, type: 'number', value: values[field.key] ?? '', min: field.min, max: field.max,
              onChange: function (ev) { setSurface(function (current) { return Object.assign({}, current, { values: Object.assign({}, current && current.values, { [field.key]: Number(ev.target.value) }) }) }) } }))
        })
        return el('div', { style: S.root }, el('div', { style: S.card }, el('div', { style: S.cardTitle }, '飞书'), rows,
          el('div', { style: S.rowEnd }, el('button', { type: 'button', style: S.btnPrimary, disabled: busy, onClick: save }, '保存'), note ? el('span', { style: S.dim }, note) : null)))
      }
      function FeishuTab(props) {
        const t = props.t || fallbackT
        const panel = props.panel
        const [view, setView0] = React.useState(STORE.view); const [mode, setMode] = React.useState('mine')
        const [query, setQuery] = React.useState(''); const [mine, setMine0] = React.useState(STORE.mine)
        const [doc, setDoc0] = React.useState(STORE.doc || emptyDoc)
        /** 目录树：token → { items, expanded }；子目录展开时才拉取（有道云那样原地展开）。 */
        const [tree, setTree0] = React.useState(function () { return STORE.tree || {} })
        const setTree = function (value) { STORE.tree = typeof value === 'function' ? value(STORE.tree || {}) : value; STORE.at = Date.now(); setTree0(STORE.tree) }
        const [picked, setPicked0] = React.useState(function () { return String(REMEMBER.get('picked', '') || '') })
        const setPicked = function (value) { setPicked0(value); REMEMBER.set('picked', value) }   // 最近点过的文件夹，新建笔记/笔记本时用它
        const [drag, setDrag] = React.useState(null)
        const [dropAt, setDropAt] = React.useState('')
        const [hoverKey, setHoverKey] = React.useState('')
        const [plusFor, setPlusFor] = React.useState(null)
        const [ctxMenu, setCtxMenu] = React.useState(null)
        /** 应用内输入弹窗（替代 window.prompt，它在 DSH 界面里不弹）。 */
        const [ask, setAsk] = React.useState(null)   // {title, value, hint, onOk}
        const [syncAt, setSyncAt] = React.useState(0)
        const [cursor, setCursor] = React.useState({ x: 0, y: 0 })
        const [imgs, setImgs] = React.useState({})
        const pressRef = React.useRef(null), tapRef = React.useRef(0), dropRef = React.useRef(null)
        const setView = function (value) { STORE.view = value; STORE.at = Date.now(); setView0(value) }
        const setMine = function (value) { STORE.mine = value; setMine0(value) }
        const setDoc = function (value) { STORE.doc = typeof value === 'function' ? value(STORE.doc || emptyDoc) : value; setDoc0(STORE.doc) }
        const [collapsed, setCollapsed] = React.useState(false)
        const probe = React.useRef({ lo: 0, hi: 0, win: 0, hold: 0 })
        const rootRef = React.useRef(null)
        const [busy, setBusy] = React.useState(null); const [error, setError] = React.useState(null)
        const [notice, setNotice] = React.useState(null); const [delArmed, setDelArmed] = React.useState(false)
        /** 移动模式：开启后点左侧笔记本即把当前笔记移过去。 */
        const [moveArmed, setMoveArmed] = React.useState(false)
        const [docMode, setDocMode] = React.useState(function () {
          try { return String(global.localStorage.getItem('feishu.mode') || 'read') } catch { return 'read' }
        })
        const pickMode = function (id) { setDocMode(id); try { global.localStorage.setItem('feishu.mode', id) } catch { /* private mode */ } }
        /** Which dropdown is open (`null` = none); one at a time keeps the header calm. */
        const [menu, setMenu] = React.useState(null); 
        /** Live editing: index of the block under the caret and its raw draft. */
        const [liveAt, setLiveAt] = React.useState(-1)
        const liveRef = React.useRef('')
        /** Reading theme id; kept in localStorage so the choice survives a reload. */
        const [theme, setTheme] = React.useState(function () {
          try { return String(global.localStorage.getItem('feishu.theme') || 'paper') } catch { return 'paper' }
        })
        const pickTheme = function (id) { setTheme(id); try { global.localStorage.setItem('feishu.theme', id) } catch { /* private mode */ } }
        const themeVars = (THEMES.filter(function (item) { return item.id === theme })[0] || THEMES[0]).vars
        const [auth, setAuth] = React.useState(null); const [reloadKey, setReloadKey] = React.useState(0)
        /** Guards against an older list answer landing after a newer one. */
        const seq = React.useRef(0)
        const refresh = function () { setReloadKey(function (n) { return n + 1 }) }
        // 学到"列表开/合"两种宽度；整窗尺寸变化时把区间整体平移，所以全屏/还原不会再判反。
        React.useEffect(function () { const onKey = function (ev) { if (ev && ev.key === 'Escape') { setCtxMenu(null); setPlusFor(null); setAsk(null); setDrag(null) } }; if (typeof window === 'undefined' || !window.addEventListener) return undefined; const onUp = function () { setTimeout(function () { setDrag(function (current) { return current ? null : current }) }, 80) }; window.addEventListener('keydown', onKey); window.addEventListener('pointerup', onUp); return function () { window.removeEventListener('keydown', onKey); window.removeEventListener('pointerup', onUp) } }, [])

        // 拖拽：window 监听 + ref 决策；落点用 elementFromPoint 反查行（折叠目录也能命中）
        React.useEffect(function () {
          const pick = function (ev) { const hit = document.elementFromPoint && document.elementFromPoint(ev.clientX, ev.clientY); const row = hit && hit.closest && hit.closest('[data-tok]'); return row ? { token: String(row.getAttribute('data-tok') || ''), kind: String(row.getAttribute('data-kind') || '') } : { token: '', kind: '' } }
          const bag = function (item) { return { id: String(item.id || ''), type: String(item.type || 'docx'), title: String(item.title || '') } }
          const onMove = function (ev) { const press = pressRef.current; if (!press) return; const dx = ev.clientX - press.x; const dy = ev.clientY - press.y; if (!press.dragging) { if (Math.abs(dy) <= 6 || Math.abs(dy) <= Math.abs(dx) * 1.2) return; press.dragging = true; setDrag(bag(press.item)) } setCursor({ x: ev.clientX, y: ev.clientY }); dropRef.current = pick(ev); setDropAt(dropRef.current.token || "@root") }
          const onUp = function () { const press = pressRef.current; pressRef.current = null; if (!press || !press.dragging) return; const moving = bag(press.item); const drop = dropRef.current || { token: '', kind: '' }; dropRef.current = null; setDropAt(''); if (drop.token === moving.id) { setDrag(null); return } if (drop.kind && drop.kind !== 'folder') { setDrag(null); setNotice('只能拖到目录上（目标是一条笔记）'); return } if (drop.token && subtreeHas(moving.id, drop.token)) { setDrag(null); setNotice('不能把目录拖进它自己的子目录'); return } void moveItemTo(moving, drop.token || rootToken(view)) }
          if (typeof window === 'undefined' || !window.addEventListener) return undefined
          window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp)
          return function () { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp) }
        }, [view])
        React.useEffect(function () {
          const node = rootRef.current
          if (!node || typeof ResizeObserver === 'undefined') return undefined
          const observe = function (width) {
            const state = probe.current
            if (state.hold && Date.now() - state.hold < 600) return
            const win = typeof window === 'undefined' ? 0 : window.innerWidth
            if (state.win && Math.abs(win - state.win) > 1) { state.lo += win - state.win; state.hi += win - state.win }
            state.win = win
            if (!state.lo || width < state.lo) state.lo = width
            if (width > state.hi) state.hi = width
            if (state.hi - state.lo < 60) return
            setCollapsed(width > (state.lo + state.hi) / 2)
          }
          observe(node.getBoundingClientRect().width)
          const observer = new ResizeObserver(function (entries) {
            observe(entries[0] && entries[0].contentRect ? entries[0].contentRect.width : node.getBoundingClientRect().width)
          })
          observer.observe(node)
          return function () { observer.disconnect() }
        }, [])
        React.useEffect(function () {
          if (!doc.id) return undefined
          const timer = setTimeout(function () {
            try {
              if (doc.body) { global.localStorage.setItem('feishu.draft.' + doc.id, doc.body); global.localStorage.setItem('feishu.draft.' + doc.id + '.at', String(Date.now())) }
            } catch { /* private mode */ }
          }, 400)
          return function () { clearTimeout(timer) }
        }, [doc.id, doc.body])
        React.useEffect(function () {
          return panel.subscribe(function () { if (panel.available()) refresh() })
        }, [])
        React.useEffect(function () {
          let closed = false
          if (!STORE.view) setBusy('status')
          setError(null)
          void (async function () {
            try {
              const value = await panel.status()
              if (closed) return
              setView(value)
              if (value && value.configured === true) {
              await loadMine(value)
              for (const token of (REMEMBER.get('opened', []) || []).slice(0, 10)) {
                try { const answer = await panel.list(String(token), ''); setTree(function (current) { return Object.assign({}, current, { [String(token)]: { items: (answer && answer.items) || [], expanded: true } }) }) } catch { /* 已删 */ }
              }
              const last = REMEMBER.get('doc', null)
              if (last && last.id) { try { await openDoc({ id: last.id, title: last.title || '', type: 'docx' }) } catch { /* 已删 */ } }
            }
              else setMine(null)
            } catch (failure) {
              if (closed) return
              setView(null)
              setError(messageOf(failure))
            } finally {
              if (!closed) setBusy(null)
            }
          })()
          return function () { closed = true }
        }, [reloadKey])
        /** Authorization: one `authUrl()`, then poll `authPoll()` every 2s until ok or the deadline. */
        const authUrl = auth && auth.url ? auth.url : ''
        React.useEffect(function () {
          if (!authUrl) return undefined
          let closed = false
          let timer = null
          const deadline = Date.now() + AUTH_TIMEOUT_MS
          function schedule() { timer = setTimeout(tickOnce, AUTH_POLL_MS) }
          function tickOnce() {
            if (closed) return
            if (Date.now() >= deadline) { setAuth({ url: authUrl, timeout: true }); return }
            void panel.authPoll().then(function (value) {
              if (closed) return
              if (value && value.ok === true) { setAuth(null); refresh(); return }
              if (value && value.pending === true) { schedule(); return }
              schedule()
            }).catch(function () { if (!closed) schedule() })
          }
          schedule()
          return function () { closed = true; if (timer) clearTimeout(timer) }
        }, [authUrl])
        function fail(error0) { setError(messageOf(error0)) }
        const nextSeq = function () { seq.current += 1; return seq.current }
        /** The configured folder is the tree root; `token` overrides it while navigating. */
        const rootToken = function (value) { return (value && value.target && value.target.folderToken) || '' }
        async function loadMine(value, token) {
          const mineSeq = nextSeq()
          const folderToken = token === undefined ? rootToken(value || view) : String(token || '')
          if (!STORE.mine) setBusy('list')
          setError(null)
          try {
            const answer = await panel.list(folderToken, '')
            if (seq.current !== mineSeq) return
            setMine({ folderToken: folderToken, items: (answer && answer.items) || [], hidden: Number(answer && answer.hidden) || 0, nextPageToken: (answer && answer.nextPageToken) || '' })
            setTree(function (current) { return Object.assign({}, current, { [folderToken]: { items: (answer && answer.items) || [], expanded: true } }) })
          } catch (failure) {
            if (seq.current === mineSeq) fail(failure)
          } finally {
            if (seq.current === mineSeq) setBusy(null)
          }
        }
        /** 子项缓存 + 展开/收起：目录懒加载，移动模式下点目录即目标。 */
        const setNode = function (key, items, expanded) {
          setTree(function (current) { return Object.assign({}, current, { [key]: { items: items, expanded: expanded } }) })
          const opened = REMEMBER.get('opened', [])
          REMEMBER.set('opened', (expanded ? (opened.indexOf(key) >= 0 ? opened : opened.concat([key])) : opened.filter(function (one) { return one !== key })).slice(0, 20))
        }
        async function loadChildren(token, force) {
          const key = String(token || '')
          const node = tree[key]
          if (!force && node && Array.isArray(node.items)) { setNode(key, node.items, true); return node.items }
          try {
            const answer = await panel.list(key, '')
            const items = (answer && answer.items) || []
            setNode(key, items, true)
            return items
          } catch (failure) { fail(failure); return [] }
        }
        async function toggleFolder(item) {
          const key = String(item.id || '')
          setPicked(key)
          if (moveArmed) { void moveHere(item); return }
          const node = tree[key]
          if (node && node.expanded) { setNode(key, node.items || [], false); return }
          if (node && Array.isArray(node.items)) { setNode(key, node.items, true); return }
          await loadChildren(key)
        }
        /** Every id crossing the wire is stringified: the host reads them as text. */
        /** 后台静默拉这篇的图片（失败只记一条，不影响正文）。 */
        function loadImages(id) {
          const key = String(id || '')
          if (!key || imgs[key]) return
          const put = function (patch) { setImgs(function (current) { return Object.assign({}, current, { [key]: patch }) }) }
          put({ items: [], loading: true })
          void panel.getImages(key).then(function (value) { put({ items: (value && value.items) || [], loading: false }) }).catch(function () { put({ items: [], loading: false, failed: true }) })
        }
        async function openDoc(item, force) {
          const type = String((item && item.type) || '')
          if (type === 'folder') { await enterFolder(item); return }
          setBusy('doc')
          setError(null)
          try {
            const id = String(item && item.id != null ? item.id : '')
            const value = await panel.getDoc(id, type, force === true)
            let body = (value && value.body) || ''
            let restored = false
            try {
              // 草稿只在"比云端新"时恢复：旧草稿会突然顶掉正文（表现为"内容自己变了"），一律丢掉
              const draftKey = 'feishu.draft.' + String((value && value.id) || id), draft = global.localStorage.getItem(draftKey)
              const draftAt = Number(global.localStorage.getItem(draftKey + '.at') || 0), remoteAt = toMillis((value && value.updatedAt) || 0)
              if (typeof draft === 'string' && draft !== '' && draft !== body && draftAt > remoteAt) { body = draft; restored = true }
              else if (typeof draft === 'string' && draft !== '' && draft !== body) global.localStorage.removeItem(draftKey)
            } catch { /* private mode */ }
            if (restored) setNotice(t('doc.draftRestored'))
            setDoc({
              id: String((value && value.id) || id), title: (value && value.title) || (item && item.title) || '', body: body, type: type || 'docx', updatedAt: (value && value.updatedAt) || (item && item.updatedAt) || null, url: (value && value.url) || (item && item.url) || '', blocks: (value && value.blocks) || [], cached: Boolean(value && value.cached === true), fetchedAt: Number(value && value.fetchedAt) || 0, ttlMinutes: Number(value && value.ttlMinutes) || 0, })
          } catch (failure) { fail(failure) } finally { setBusy(null) }
        }
        const hereToken = function () { return picked || rootToken(view) }
        /** 新建目录：应用内弹窗取名（window.prompt 在 DSH 界面里不弹，之前"新建"没反应就是它）。 */
        async function newFolder() {
          if (busy) return
          const parent = hereToken()
          setAsk({ title: '新建目录', value: '', hint: '目录名，例如「调试记录」', onOk: function (name) {
            if (!name) return
            setBusy('folder'); setError(null)
            void panel.createFolder(name, parent)
              .then(function (made) { setNotice('已建目录：' + made.name); void loadChildren(parent, true).then(afterWrite) })
              .catch(fail).finally(function () { setBusy(null) })
          } })
        }
        /** 在当前目录立即新建一篇笔记（带标题），建完直接打开。 */
        async function newNoteHere(dirToken) {
          setAsk({ title: '新建笔记', value: '', hint: '笔记标题', onOk: function (title) {
            const name = title || '新建笔记'
            setBusy('save'); setError(null)
            void panel.saveDoc('', name, '', dirToken || '')
              .then(function (value) { setNotice('已新建：' + name); setDoc(emptyDoc()); void loadChildren(dirToken || '', true).then(afterWrite); if (value && value.id) void openDoc({ id: value.id, title: name, type: 'docx' }) })
              .catch(fail).finally(function () { setBusy(null) })
          } })
        }
        /** 把当前笔记移到点中的那个笔记本。 */
        async function moveHere(item) {
          const target = String((item && item.id) || '')
          if (!doc.id || !target) return
          setBusy('move'); setError(null); setMoveArmed(false)
          try {
            await panel.moveDoc(doc.id, target, doc.type || 'docx')
            setNotice('已移到：' + String(item.title || '')); setDoc(emptyDoc()); refresh()
          } catch (failure) { fail(failure) } finally { setBusy(null) }
        }
        /** 右键：重命名笔记。 */
        async function renameNoteAction(row) {
          setAsk({ title: '重命名笔记', value: String(row.title || ''), onOk: function (name) {
            if (!name) return
            setBusy('rename'); setError(null)
            void panel.renameDoc(row.id, name, 'docx').then(function () { setNotice('已改名：' + name); afterWrite() }).catch(fail).finally(function () { setBusy(null) })
          } })
        }
        /** 右键：删除笔记（回收站，二次确认）。 */
        async function deleteItemAction(row) {
          if (!global.confirm || !global.confirm('删除「' + String(row.title || '') + '」？会进回收站。')) return
          setBusy('del'); setError(null)
          try {
            await panel.deleteDoc(row.id, 'docx')
            setNotice('已删除：' + String(row.title || ''))
            if (String(doc.id) === String(row.id)) setDoc(emptyDoc())
            await afterWrite()
          } catch (failure) { fail(failure) } finally { setBusy(null) }
        }
        /** 写操作后：只重拉**已展开**的节点（展开状态保留，不再 setTree({}) 把树全收起）；索引仍防抖。 */
        async function afterWrite() {
          const opened = Object.keys(tree).filter(function (k) { return tree[k] && tree[k].expanded })
          for (const key of (opened.length ? opened : [''])) {
            try { const answer = await panel.list(key, ''); const items = (answer && answer.items) || []; setTree(function (current) { return Object.assign({}, current, { [key]: { items: items, expanded: true } }) }) } catch { /* 单点失败忽略 */ }
          }
          clearTimeout(SYNC.timer)
          SYNC.timer = setTimeout(function () { void panel.syncLocal().catch(function () {}) }, 1200)
        }
        /** 目标是否在被拖目录的子树里（防止把父目录拖进自己的子目录）。 */
        function subtreeHas(rootId, token) {
          if (!tree[token]) return false
          const seen = new Set(); const stack = [token]
          while (stack.length) {
            const current = stack.pop()
            if (seen.has(current)) continue
            seen.add(current)
            if (current === rootId) return true
            for (const child of (tree[current] && tree[current].items) || []) if (String(child.type) === 'folder') stack.push(String(child.id))
          }
          return false
        }
        /** 移到目标目录：先本地搬（乐观，立刻可见），再后台调 API；失败回滚并提示。 */
        async function moveItemTo(item, targetToken) {
          const type = String(item.type || "docx") === "folder" ? "folder" : String(item.type || "docx")
          const id = String(item.id || "")
          if (!id) return
          setError(null)
          setTree(function (current) {
            const next = {}
            for (const key of Object.keys(current)) {
              const node = current[key]
              const items = (node.items || []).filter(function (one) { return String(one.id) !== id })
              next[key] = { items: items, expanded: node.expanded }
            }
            const target = targetToken || ""
            if (next[target]) next[target] = { items: [item].concat(next[target].items || []), expanded: true }
            return next
          })
                        if (value && value.id) { REMEMBER.set('doc', { id: value.id, title: value.title || '' }); loadImages(value.id) }
          setNotice("已移动：" + String(item.title || ""))
          setDrag(null); setDropAt("")
          try {
            await panel.moveDoc(id, targetToken, type)
            clearTimeout(SYNC.timer)
            SYNC.timer = setTimeout(function () { void panel.syncLocal().catch(function () {}) }, 1200)
          } catch (failure) {
            fail(failure)
            await loadChildren(targetToken, true)
            for (const key of Object.keys(tree)) await loadChildren(key, true)
          }
        }
        /** 目录操作：kind='rename' 改名（建新+搬子项+删旧）、'delete' 删除（二次确认）。 */
        async function folderOp(kind, item, parentToken) {
          setError(null)
          if (kind === 'delete') {
            if (!global.confirm || !global.confirm('删除目录「' + String(item.title || '') + '」？里面的内容会一起进回收站。')) return
            setBusy('del')
            try { await panel.deleteFolder(item.id); setNotice('已删除：' + String(item.title || '')); afterWrite() } catch (failure) { fail(failure) } finally { setBusy(null) }
            return
          }
          setAsk({ title: '目录改名', value: String(item.title || ''), onOk: function (name) {
            if (!name) return
            setBusy('rename')
            void panel.renameFolder(item.id, name, parentToken || '').then(function () { setNotice('已改名：' + name); afterWrite() }).catch(fail).finally(function () { setBusy(null) })
          } })
          return
        }
        async function saveDocAction() {
          if (busy) return
          const id = String(doc.id || ''); const title = String(doc.title || '').trim(); const body = String(doc.body || '')
          if (!id && !title) return setError(t('doc.needTitle'))
          if (!id && !body.trim()) return setError(t('doc.needBody'))
          setBusy('save'); setError(null); setNotice(null)
          try {
            // 标题改过就先重命名：以前这里只改本地，飞书上的名字其实没变。
            if (id && title && title !== String(doc.originalTitle || title)) {
              try { await panel.renameDoc(id, title, doc.type || 'docx') } catch { /* 不挡保存 */ }
            }
            const value = await panel.saveDoc(id, title, body, hereToken())
            if (value && value.created) setDoc(Object.assign(emptyDoc(), { id: String(value.id || id), title: title, body: body, url: value.url || '' }))
            try { const draftId = id || String(value && value.id || ''); global.localStorage.removeItem('feishu.draft.' + draftId); global.localStorage.removeItem('feishu.draft.' + draftId + '.at') } catch { /* private mode */ }
            setNotice(value && value.created ? t('doc.created') : (value && value.updated ? (value.backupId ? t('doc.updatedBackup') : t('doc.updated')) : t('doc.saved')))
            refresh()
          } catch (failure) { fail(failure) } finally { setBusy(null) }
        }
        function newDoc() { setDoc(emptyDoc()); setError(null); setNotice(null); setDelArmed(false); setMoveArmed(false) }
        // 删除两段确认（同 plugins/drafts）：第一下只上膛，第二下才移入回收站。type 用打开时的真实类型
        // （表格/多维表格不是 docx，传错会 404）。
        async function deleteDocAction() {
          if (busy) return
          const id = String(doc.id || '')
          if (!id) return
          if (!delArmed) { setDelArmed(true); setNotice(t('doc.armed')); return }
          setBusy('delete'); setError(null)
          try {
            await panel.deleteDoc(id, String(doc.type || 'docx'))
            setNotice(t('doc.deleted')); setDoc(emptyDoc()); refresh()
          } catch (failure) { fail(failure) } finally { setDelArmed(false); setBusy(null) }
        }
        const patchDoc = function (field, value) { setDoc(function (current) { return Object.assign({}, current, { [field]: value }) }) }
        /** 「实时」：点到的块就地编辑（草稿放 ref，打字不重渲染），Esc 取消。 */
        function startLive(index) {
          const block = doc.blocks[index]
          if (!block || typeof block.start !== 'number') return
          liveRef.current = String(block.raw || ''); setLiveAt(index)
        }
        /** Commit one block: splice it back into the body by offset, then re-parse locally. */
        async function commitLive() {
          const block = doc.blocks[liveAt]; const liveDraft = liveRef.current; setLiveAt(-1)
          if (!block || typeof block.start !== 'number') return
          const next = doc.body.slice(0, block.start) + liveDraft + doc.body.slice(block.end)
          if (next === doc.body) return
          setDoc(function (current) { return Object.assign({}, current, { body: next, cached: false }) })
          try {
            const value = await panel.preview(next)
            setDoc(function (current) { return Object.assign({}, current, { blocks: (value && value.blocks) || current.blocks }) })
          } catch { /* keep the previous blocks; the body is already updated */ }
        }
        /** Open the authorization page, then let the poll effect wait for the callback. */
        function startAuth() {
          setBusy('auth')
          setError(null)
          return panel.authUrl().then(function (value) {
            const url = value && value.url ? String(value.url) : ''
            if (!url) { setError(t('connect.timeout')); return }
            openExternal(url)
            setAuth({ url: url, timeout: false })
          }).catch(fail).finally(function () { setBusy(null) })
        }
        /** 授权失效时自动打开一次飞书授权页（弹窗被拦时卡片里还有链接和「重新授权」按钮）。 */
        const autoAuthRef = React.useRef(false); React.useEffect(function () { if (!view || view.configured === true || view.reauthRequired !== true || auth || autoAuthRef.current) return; autoAuthRef.current = true; void startAuth() }, [view, auth])
        const kids = []
        if (error) kids.push(el('div', { key: 'error', style: S.errorRow, role: 'alert' }, error))
        if (!view) {
          kids.push(el('div', { key: 'loading', style: S.dim }, busy === 'status' ? t('view.loading') : ''))
          kids.push(el('div', { key: 'retry', style: S.rowEnd }, el('button', { key: 'b', type: 'button', style: S.btnSmall, onClick: refresh }, t('view.refresh'))))
          return el('div', { key: 'root', ref: rootRef, style: S.root, 'data-dsh-panel': 'feishu' }, kids)
        }
        if (view.configured !== true) {
          const cardKids = [
            el('div', { key: 'title', style: S.cardTitle }, view.reauthRequired === true ? t('connect.expiredTitle') : t('connect.title')), el('div', { key: 'hint1', style: S.cardHint }, view.reauthRequired === true ? t('connect.expiredHint') : t('connect.hint1')), el('div', { key: 'hint2', style: S.cardHint }, t('connect.hint2')), el('div', { key: 'open', style: S.rowEnd }, el('button', { key: 'go', type: 'button', style: S.btnPrimary, disabled: busy === 'auth', onClick: startAuth }, busy === 'auth' ? t('connect.opening') : (view.reauthRequired === true ? t('connect.reauth') : t('connect.go')))), ]
          if (auth && auth.url && auth.timeout !== true) cardKids.push(el('div', { key: 'wait', style: S.cardHint }, t('connect.waiting')), el('div', { key: 'link', style: S.cardHint }, el('a', { href: auth.url, target: '_blank', rel: 'noopener noreferrer', style: S.link }, t('connect.link'))))
          if (auth && auth.timeout === true) cardKids.push(el('div', { key: 'slow', style: S.cardHint }, t('connect.timeout')))
          if (view.error) cardKids.push(el('div', { key: 'statusErr', style: S.cardWarn }, String(view.error)))
          cardKids.push(el('div', { key: 'footer', style: S.cardHint }, t('connect.footer')));
          kids.push(el('div', { key: 'card', style: S.card }, cardKids))
          return el('div', { key: 'root', ref: rootRef, style: S.root, 'data-dsh-panel': 'feishu' }, kids)
        }
        const target = view.target && typeof view.target === 'object' ? view.target : null
        const folder = target && target.name ? target.name : t('status.noFolder')
        const login = view.login || view.name || t('status.noLogin')
        const total = typeof view.docsCount === 'number' ? view.docsCount : '—'
        const locked = busy !== null
        kids.push(el('div', { key: 'status', style: S.statusRow }, el('span', { key: 's', style: S.statusText }, t('status.line', { login: login, folder: folder, count: total })), el('button', { key: 'r', type: 'button', style: S.btnSmall, disabled: locked, onClick: refresh }, t('view.refresh'))))
        const source = mine
        const items = source && Array.isArray(source.items) ? source.items : []
        /** 递归画树：▸/▾ 展开，层级缩进；顶部输入框按标题就地过滤（不再走云端搜索）。 */
        const needle = String(query || '').trim().toLowerCase()
        const hitMe = function (title) { return !needle || String(title || '').toLowerCase().includes(needle) }
        /** 行通用交互：长按 450ms 弹菜单；长按后移动则进入拖拽，松手落到目录即移动。 */
        /** 行只负责按下、右键、悬停、点击；拖拽判定交给 window 监听（见下面的 effect）。 */
        const pointerProps = function (item, parentToken, onTap) {
          const key = String(item.id || "")
          const type = String(item.type || "docx")
          const label = String(item.title || "")
          return {
            "data-tok": key, "data-kind": type,
            onPointerEnter: function () { setHoverKey(key); if (drag) setDropAt(key) },
            onPointerLeave: function () { setHoverKey("") },
            onContextMenu: function (ev) { if (ev && ev.preventDefault) ev.preventDefault(); setCtxMenu({ id: key, type: type, title: label, parentToken: parentToken, x: ev?.clientX ?? 0, y: ev?.clientY ?? 0 }) },
            onPointerDown: function (ev) {
              if (ev && ev.button !== undefined && ev.button !== 0) return
              pressRef.current = { x: ev?.clientX ?? 0, y: ev?.clientY ?? 0, item: item, dragging: false }
            },
            onClick: function () { if (Date.now() - tapRef.current > 300) onTap() },
          }
        }
        /** 固定排序：目录在前，同组按名称（中文拼音序）；飞书返回顺序会随增删变，不能直接用。 */
        const byName = function (left, right) { const lf = String(left.type || '') === 'folder' ? 0 : 1; const rf = String(right.type || '') === 'folder' ? 0 : 1; return lf !== rf ? lf - rf : String(left.title || '').localeCompare(String(right.title || ''), 'zh-Hans-CN') }
        const renderTree = function (list, depth, parentToken) {
          const out = []
          for (const item of Array.isArray(list) ? list.slice().sort(byName) : []) {
            const key = String(item.id || '')
            const isFolder = String(item.type || '') === 'folder'
            const node = tree[key]
            const kids = isFolder && node && node.expanded ? renderTree(node.items, depth + 1, key) : []
            // 目录：自己命中或子树命中才显示（过滤时自动展开命中路径）
            if (isFolder ? (!hitMe(item.title) && !kids.length) : !hitMe(item.title)) continue
            const open = isFolder && ((node && node.expanded) || (needle && kids.length))
            // 行内横排：箭头 + 名字同一行（S.item 默认是纵向列，树里要覆盖）
            const style = Object.assign({}, doc.id !== '' && key === String(doc.id) ? S.itemActive : S.item, { paddingLeft: 4 + depth * 14, paddingTop: 4, paddingBottom: 4, flexDirection: 'row', alignItems: 'center', gap: 4 })
            if (!isFolder) {
              out.push(el('div', Object.assign({ key: 'n' + key }, pointerProps(item, parentToken, function () { void openDoc(item) }), { style: style }),
                el('span', { style: { width: 14, flex: '0 0 14px', opacity: 0.4 } }, '·'), el('span', { style: S.itemTitle }, String(item.title || key))))
              continue
            }
            const rowProps = pointerProps(item, parentToken, function () { void toggleFolder(item) })
            out.push(el('div', Object.assign({ key: 'f' + key, title: String(item.title || '') }, rowProps,
              dropAt === key ? { style: Object.assign({}, style, { outline: '1px dashed var(--dsw-alias-state-business-primary, #4d6bfe)' }) } : { style: style }),
              el('span', { style: { width: 14, flex: '0 0 14px', opacity: 0.7 } }, open ? '▾' : '▸'), el('span', { style: { fontWeight: 600, flex: '1 1 auto' } }, String(item.title || key)),
              hoverKey === key && !drag ? el('span', { style: { opacity: 0.7, cursor: 'pointer', padding: '0 4px' }, title: '新建笔记 / 新建目录',
                onClick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); setPlusFor(plusFor && plusFor.id === key ? null : { id: key, parentToken: parentToken, title: String(item.title || '') }) } }, '＋') : null))
            out.push(...kids)
          }
          return out
        }
        const rows = renderTree(items, 0, '')
        if (!items.length) {
          const placeholder = busy === 'list' || busy === 'search' ? t('view.loading')
            : t('list.empty')
          rows.push(el('div', { key: 'empty', style: S.listEmpty }, placeholder))
        }
        // ＋ 的弹窗：居中，选"新建笔记 / 新建目录"
        const plusModal = plusFor ? el('div', { key: 'plusmodal', style: MODAL_BG, onClick: function () { setPlusFor(null) } },
          el('div', { style: MODAL_CARD, onClick: function (ev) { ev.stopPropagation() } },
            el('div', { style: { fontWeight: 600, fontSize: 14 } }, '在「' + plusFor.title + '」里新建'),
            el('button', { type: 'button', style: S.btnPrimary, onClick: function () { const dir = plusFor.id; setPicked(dir); setPlusFor(null); void newNoteHere(dir) } }, '新建笔记'), el('button', { type: 'button', style: S.btnSmall, onClick: function () { setPicked(plusFor.id); setPlusFor(null); void newFolder() } }, '新建目录'),
            el('button', { type: 'button', style: S.btnSmall, onClick: function () { setPlusFor(null) } }, '取消'))) : null
        const ghost = drag ? el('div', { key: 'ghost', style: { position: 'fixed', left: cursor.x + 12, top: cursor.y + 8, zIndex: 70, pointerEvents: 'none', padding: '3px 8px', borderRadius: 6, fontSize: 12, opacity: 0.9, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', background: 'var(--dsw-alias-state-business-primary, #4d6bfe)', color: '#fff' } }, '移动：' + drag.title) : null
        // 右键菜单：改名 / 新建子目录 / 删除…
        const ctxItems = ctxMenu ? [
          ['rename', ctxMenu.type === 'folder' ? '改名' : '重命名', function () { if (ctxMenu.type === 'folder') void folderOp('rename', ctxMenu, ctxMenu.parentToken); else void renameNoteAction(ctxMenu) }],
          ['newsub', '新建子目录', function () { setPicked(ctxMenu.id); void newFolder() }],
          ['del', '删除…', function () { if (ctxMenu.type === 'folder') void folderOp('delete', ctxMenu); else void deleteItemAction(ctxMenu) }],
        ] : []
        const ctx = ctxMenu ? el('div', {
          key: 'ctxwrap',
          style: { position: 'fixed', inset: 0, zIndex: 59 },
          onClick: function () { setCtxMenu(null) },
          onContextMenu: function (ev) { if (ev && ev.preventDefault) ev.preventDefault() },
        }, el('div', {
          style: { position: 'absolute', left: Math.min(ctxMenu.x, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 190), top: ctxMenu.y,
            minWidth: 150, background: 'var(--dsw-alias-bg-overlay, #1f1f22)', border: '1px solid var(--dsw-alias-border-l2, #444)', borderRadius: 8, padding: 4, boxShadow: '0 6px 20px rgba(0,0,0,.35)' },
          onClick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation() },
        }, ctxItems.map(function (row) {
          return el('div', { key: row[0], style: { padding: '6px 10px', cursor: 'pointer', fontSize: 13, borderRadius: 6 },
            onClick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); setCtxMenu(null); row[2]() } }, row[1])
        }))) : null
        const sideKids = [
          el('div', { key: 'filter', style: S.searchRow },
            el('input', { key: 'q', style: S.input, value: query, placeholder: '过滤目录/笔记…', 'aria-label': '过滤目录', onChange: function (ev) { setQuery(ev.target.value) } })),
          el('div', { key: 'list', style: S.list }, rows),
        ]
        if (view.error) sideKids.unshift(el('div', { key: 'statusErr', style: S.errorRow, role: 'alert' }, String(view.error)))
        const MODES = [{ id: 'read', name: t('doc.read') }, { id: 'source', name: t('doc.source') }, { id: 'live', name: t('doc.live') }]
        const controls = el('div', { key: 'ctl', style: S.segRow }, el(Menu, { label: (THEMES.filter(function (item) { return item.id === theme })[0] || THEMES[0]).name, open: menu === 'theme', value: theme, items: THEMES, onToggle: function () { setMenu(menu === 'theme' ? null : 'theme') }, onPick: function (id) { pickTheme(id); setMenu(null) } }), el(Menu, { label: (MODES.filter(function (item) { return item.id === docMode })[0] || MODES[0]).name, open: menu === 'mode', value: docMode, items: MODES, onToggle: function () { setMenu(menu === 'mode' ? null : 'mode') }, onPick: function (id) { pickMode(id); setMenu(null); setLiveAt(-1) } }))
        const bodyView = docMode === 'source' ? el('textarea', { key: 'body', style: S.body, value: doc.body, spellCheck: false, placeholder: t('doc.bodyPlaceholder'), 'aria-label': t('doc.bodyPlaceholder'), onChange: function (ev) { patchDoc('body', ev.target.value) } }) : docMode === 'live' ? el(LiveView, { key: 'live', blocks: doc.blocks, vars: themeVars, editing: liveAt, emptyText: t('doc.empty'), onEdit: startLive, onDraft: function (text) { liveRef.current = text }, onCommit: commitLive }) : el(MarkdownView, { key: 'md', blocks: doc.blocks, emptyText: t('doc.empty'), vars: themeVars })
        const imageState = (doc.id && imgs[doc.id]) || {}
        const imageList = imageState.items || []
        const imagesBlock = !doc.id ? null : el('div', { key: 'imgs', style: { padding: '0 10px 10px' } },
          imageState.loading ? el('div', { style: S.dim }, '图片后台加载中…') : null,
          imageState.failed ? el('div', { style: S.dim }, '图片加载失败（不影响正文）') : null,
          imageList.filter(function (one) { return one && one.dataUrl }).map(function (one, index) { return el('img', { key: 'img' + index, src: one.dataUrl, alt: '', style: { maxWidth: '100%', borderRadius: 8, marginTop: 8, display: 'block', background: '#fff', opacity: 1, filter: 'none', mixBlendMode: 'normal' } }) }))
        const mainKids = [
          el('div', { key: 'head', style: S.rowEnd }, el('input', { key: 'title', style: S.titleInput, value: doc.title, placeholder: t('doc.titlePlaceholder'), 'aria-label': t('doc.titlePlaceholder'), onChange: function (ev) { patchDoc('title', ev.target.value) } }),
          controls),
          bodyView,
          el('div', { key: 'footer', style: S.footer },
          el('button', { key: 'save', type: 'button', style: S.btnPrimary, disabled: busy === 'save' || busy === 'delete', title: doc.id ? t('doc.saved') : t('doc.created'), onClick: function () { void saveDocAction() } }, t('doc.save')), el('button', { key: 'new', type: 'button', style: S.btnSmall, disabled: busy === 'save' || busy === 'delete', onClick: newDoc }, t('doc.new')),
          doc.id ? el('button', { key: 'del', type: 'button', style: delArmed ? S.btnDanger : S.btnSmall, disabled: busy === 'save' || busy === 'delete', onClick: function () { void deleteDocAction() } }, delArmed ? t('doc.deleteArmed') : t('doc.delete')) : null,
          el('span', { key: 'meta', style: S.meta }, t('doc.meta', { count: countWords(doc.body), updated: doc.updatedAt ? formatTime(doc.updatedAt) : t('doc.never') })),
          doc.url ? el('a', { key: 'link', style: S.link, href: doc.url, target: '_blank', rel: 'noopener noreferrer' }, t('doc.original')) : null),
        ]

        if (imagesBlock) mainKids.push(imagesBlock)
        const askModal = ask ? el('div', { key: 'ask', style: MODAL_BG, onClick: function () { setAsk(null) } },
          el('div', { style: MODAL_CARD, onClick: function (ev) { ev.stopPropagation() } },
            el('div', { style: { fontWeight: 600, fontSize: 14 } }, ask.title),
            el('input', { autoFocus: true, style: S.input, value: ask.value, placeholder: ask.hint || '', onChange: function (ev) { setAsk(Object.assign({}, ask, { value: ev.target.value })) },
              onKeyDown: function (ev) { if (ev.key === 'Enter') { const fn = ask.onOk; setAsk(null); fn(String(ask.value || '').trim()) } } }),
            el('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
              el('button', { type: 'button', style: S.btnPrimary, onClick: function () { const fn = ask.onOk; setAsk(null); fn(String(ask.value || '').trim()) } }, '确定'),
              el('button', { type: 'button', style: S.btnSmall, onClick: function () { setAsk(null) } }, '取消')))) : null
        for (const layer of [askModal, plusModal, ghost, ctx]) if (layer) kids.push(layer)
        kids.push(el('div', { key: 'split', style: drag ? Object.assign({}, S.split, { userSelect: 'none' }) : S.split }, collapsed ? null : el('div', { key: 'side', style: S.side }, sideKids), el('div', { key: 'main', style: S.main }, mainKids)))
        return el('div', { key: 'root', ref: rootRef, style: S.root, 'data-dsh-panel': 'feishu' }, kids)
      }
      const inject = ['slots', 'locale', 'remote', 'layout']
      function apply(ctx) {
        const holder = { service: null, note: null, listeners: new Set() }
        const panel = makePanel(holder)
        let t = fallbackT
        try {
          if (ctx.locale && typeof ctx.locale.register === 'function') {
            ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: zh }) }, 'feishu: dictionaries')
            if (typeof ctx.locale.bind === 'function') t = makeT(ctx.locale.bind(NS))
          }
        } catch (failure) { console.warn('[feishu] locale unavailable, falling back to the built-in Chinese text', failure) }
        ctx.effect(function () {
          let mounted = null
          let pending = true
          let unloaded = false
          void (async function () {
            try { mounted = await ctx.remote.$mount(REMOTE) } catch (failure) { holder.note = messageOf(failure); console.error('[feishu] remote.$mount failed:', failure) }
            pending = false
            if (unloaded) void (mounted && mounted())
          })()
          return function () { unloaded = true; if (!pending) void (mounted && mounted()) }
        }, 'feishu: remote contribution')
        ctx.inject(['remote.' + NS], function (scope) {
          holder.service = scope.remote[NS]
          holder.note = null
          for (const listener of [...holder.listeners]) listener()
        })
        ctx.inject(['layout'], function (scope) { holder.layout = scope.layout })
        // 页签与设置页各注册一个 slot，共用同一 client 半边与宿主校验。
        ctx.slots.inject(VIEW, function () {
          return ctx.slots.register({ name: VIEW, id: TAB_ID, order: TAB_ORDER, locale: NS, label: function () { return t('view.tab') }, inject: function () { return { panel: panel, t: t, layout: function () { return holder.layout || null } } } }, FeishuTab)
        })
        // 设置页：和页签同一套风格，值通通走宿主校验。
        ctx.slots.inject(SECTION, function () {
          return ctx.slots.register({ name: SECTION, id: TAB_ID, order: 260, label: function () { return t('view.tab') }, inject: function () { return { panel: panel } } }, FeishuSettings)
        })
      }
      exports.inject = inject
      exports.apply = apply
      return exports
    }, })
})(typeof window === 'undefined' ? globalThis : window)
