/**
 * git-repos — client half: the 「Git」 tab on the conversation view strip.
 *
 * Panel: changes on the left (staged / unstaged / untracked / conflicted, with
 * per-file stage · unstage · discard and batch stage/unstage/discard), a commit
 * box, and a diff pane on the right; 「历史」 opens commits, their files and
 * per-file diffs, with a hover popover for the full message. Repo and branch
 * pickers plus pull / push sit in the toolbar.
 *
 * Every irreversible action goes through a confirmation dialog (branch switch,
 * discard single/all, push, pull) — nothing destructive happens on one click.
 *
 * CJS factory for `window.__ModuleLoader__.load`: no ESM, no JSX, `react` is the
 * only module that may be required. Writes go through the host service `gitRepos`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-git-repos',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const h = React.createElement
    const NS = 'gitRepos'
    const PKG = 'dsh-plugin-git-repos'
    const VIEW = 'conversation.view'
    const TAB_ID = 'git-repos'
    const TAB_ORDER = 20
    const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    // Background refresh: poll while the panel is visible, pause when hidden, refresh at once on focus.
    const POLL_MS = 5000, POLL_MAX_MS = 30000

    const T = {
      tab: 'Git', title: 'Git', changesTab: '更改', historyTab: '历史', refresh: '刷新',
      scanning: '处理中…', loading: '正在扫描工作区…', noRepo: '这个工作区下没有找到 git 仓库',
      noSession: '打开一个会话后可用（需要会话的工作目录）',
      staged: '已暂存', unstaged: '更改', untracked: '未跟踪', conflicts: '冲突',
      stage: '暂存', unstage: '取消暂存', discard: '丢弃', stageAll: '全部暂存', unstageAll: '全部取消', discardAll: '全部丢弃', remove: '删除', removeAll: '全部删除',
      discardTrackedBody: '这些改动会被 git 恢复到上一次提交的状态，且无法撤销。',
      discardNewBody: '新建文件没有历史版本可恢复：确认后这些文件会被直接删除，且无法撤销。',      commit: '提交', committing: '提交中…', amend: '补充到上一次提交', messagePlaceholder: '提交信息（必填，Ctrl+Enter 提交）',
      clean: '工作区干净', cleanHint: '没有需要提交的改动。', noCommits: '还没有提交', back: '返回', pickFile: '点左侧文件查看 diff',
      loadingDiff: '加载 diff…', binary: '二进制文件，不显示 diff', truncated: '（diff 太长，已截断）', emptyDiff: '没有可显示的差异',
      pull: '拉取', push: '推送', create: '创建', newBranch: '新建分支…', cancel: '取消', ok: '确认',
      copied: '已复制', copy: '复制', hoverHint: '可选中复制 · 滚轮查看更多', detached: '游离 HEAD', error: '出错了',
      switchHint: '切换分支（会改动本地代码）', noWorking: '还没有扫描到工作区',
      remote: '远程', remoteHint: '这个工作区是远程目录：git 在远端执行，改动的是远端文件', partOf: '工作区是它的子目录',
      syncTab: '同步', syncHint: '与远端（上游）对比：哪些提交还没推、哪些还没拉、哪些文件不同',
      compare: '重新对比', fetching: '正在与远端对比…', noUpstream: '这个仓库没有配置上游远端，没有可对比的内容',
      outgoing: '未推送的提交', incoming: '未拉取的提交', remoteFiles: '与远端的文件差异',
      fetchFailed: '抓取远端失败（显示的是上次已知状态）', syncEmpty: '与远端一致', remoteDiff: '与远端的差异' }

    // ---------- remote descriptors (must mirror index.js panelInvocations) ----------
    function codec(s) { return Object.freeze({ mode: 'strict', typeSymbol: s, create: function () { return Object.freeze({ parse: function (v) { return v } }) } }) }
    const SYMBOL = PKG + '#json'
    function desk(method, parameters) {
      return Object.freeze({
        id: PKG + '#' + NS + '/' + method, service: NS, namespace: NS, method: method,
        invocation: Object.freeze({ kind: 'direct' }),
        parameters: Object.freeze(parameters.map(function (name) { return Object.freeze({ name: name, wire: name, source: 'json', codec: codec(SYMBOL) }) })),
        result: codec(SYMBOL),
      })
    }
    const REMOTE = Object.freeze({
      package: PKG,
      descriptors: Object.freeze([
        desk('overview', ['sessionId']), desk('refresh', ['sessionId']),
        desk('status', ['sessionId', 'repoPath']), desk('diff', ['sessionId', 'repoPath', 'path', 'staged']),
        desk('commitDiff', ['sessionId', 'repoPath', 'hash', 'path']), desk('log', ['sessionId', 'repoPath', 'limit']),
        desk('branches', ['sessionId', 'repoPath']), desk('stage', ['sessionId', 'repoPath', 'paths']),
        desk('unstage', ['sessionId', 'repoPath', 'paths']), desk('discard', ['sessionId', 'repoPath', 'paths', 'confirm']),
        desk('commit', ['sessionId', 'repoPath', 'message', 'amend']), desk('checkout', ['sessionId', 'repoPath', 'branch']),
        desk('createBranch', ['sessionId', 'repoPath', 'name', 'checkout']), desk('push', ['sessionId', 'repoPath']),
        desk('pull', ['sessionId', 'repoPath']), desk('graph', ['sessionId', 'repoPath', 'limit']),
        desk('sync', ['sessionId', 'repoPath', 'force']), desk('upstreamDiff', ['sessionId', 'repoPath', 'path']),
      ]),
    })

    function unwrap(result) {
      let v = result
      while (v && typeof v === 'object' && v.ok === true && 'value' in v) v = v.value
      if (v === null || v === undefined) throw new Error('empty response')
      if (typeof v === 'object' && v.ok === false) {
        const e = v.error
        throw new Error(String((e && (e.code || '?')) + '：' + ((e && e.message) || '')))
      }
      return v
    }

    const num = function (v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0 }
    const str = function (v) { return typeof v === 'string' ? v : '' }

    function pickRepo(raw) {
      if (!raw || typeof raw !== 'object') return null
      const rel = str(raw.relPath)
      return {
        path: str(raw.path), relPath: rel, name: str(raw.name) || rel || '?', branch: str(raw.branch),
        detached: raw.detached === true, ahead: num(raw.ahead), behind: num(raw.behind),
        staged: num(raw.staged), unstaged: num(raw.unstaged), untracked: num(raw.untracked), conflicted: num(raw.conflicted),
        insideRepo: raw.insideRepo === true, partOf: str(raw.partOf), remote: raw.remote === true,
      }
    }

    function pickStatus(raw) {
      if (!raw || raw.ok !== true) return null
      const list = function (rows) {
        return Array.isArray(rows) ? rows.filter(function (r) { return r && typeof r.path === 'string' })
          .map(function (r) { return { path: r.path, code: str(r.code) } }) : []
      }
      return {
        branch: str(raw.branch), detached: raw.detached === true,
        upstream: raw.upstream === null || raw.upstream === undefined ? null : str(raw.upstream),
        ahead: num(raw.ahead), behind: num(raw.behind),
        staged: list(raw.staged), unstaged: list(raw.unstaged), untracked: list(raw.untracked), conflicted: list(raw.conflicted),
      }
    }

    /** Signature of a status payload: an unchanged signature must not re-render the panel. */
    function sigOf(s) {
      const rows = function (list) { return list.map(function (r) { return r.code + ':' + r.path }).join('|') }
      return [s.branch, s.detached, s.upstream, s.ahead, s.behind, rows(s.staged), rows(s.unstaged), rows(s.untracked), rows(s.conflicted)].join('~')
    }

    /** Lane palette: mid-tone on purpose — readable in both day and night themes. */
    const LANE = ['#4a90e2', '#2f9e6a', '#d08b2c', '#d9534f', '#8e6bd6', '#17a8b8', '#c2185b', '#7a8b99']
    const laneColor = function (i) { return LANE[((i % LANE.length) + LANE.length) % LANE.length] }

    /** Graph rows already carry their lane layout (computed on the host side). */
    function pickRows(raw) {
      if (!raw || raw.ok !== true || !Array.isArray(raw.rows)) return []
      const arr = function (v) { return Array.isArray(v) ? v : [] }
      return raw.rows.filter(function (r) { return r && typeof r.hash === 'string' }).map(function (r) {
        return {
          hash: r.hash, short: str(r.short) || str(r.hash).slice(0, 7), body: str(r.body),
          author: str(r.author), date: str(r.date), subject: str(r.subject),
          refs: arr(r.refs).map(str), parents: arr(r.parents), merges: arr(r.merges), verticals: arr(r.verticals),
          lane: num(r.lane), width: Math.max(1, num(r.width)),
        }
      })
    }

    function pickSync(raw) {
      if (!raw || raw.ok !== true) return null
      const commits = function (rows) {
        return Array.isArray(rows) ? rows.filter(function (r) { return r && typeof r.short === 'string' })
          .map(function (r) { return { short: str(r.short), subject: str(r.subject), author: str(r.author), date: str(r.date) } }) : []
      }
      return {
        upstream: raw.upstream === null || raw.upstream === undefined ? null : str(raw.upstream),
        ahead: num(raw.ahead), behind: num(raw.behind),
        outgoing: commits(raw.outgoing), incoming: commits(raw.incoming),
        files: Array.isArray(raw.files) ? raw.files.filter(function (f) { return f && typeof f.path === 'string' })
          .map(function (f) { return { path: f.path, status: str(f.status) || 'M' } }) : [],
        fetched: raw.fetched === true, fetchError: str(raw.fetchError), at: str(raw.at),
      }
    }

    // ---------- styles ----------
    const C1 = 'var(--dsw-alias-label-primary, inherit)', C2 = 'var(--dsw-alias-label-secondary, inherit)', C3 = 'var(--dsw-alias-label-tertiary, inherit)'
    const B = 'var(--dsw-alias-border-l2, rgba(127,127,127,.4))'
    const BG = 'var(--dsw-alias-bg-l1, transparent)'
    const BG2 = 'var(--dsw-alias-bg-l2, rgba(127,127,127,.12))'
    const OK = 'var(--dsw-alias-state-success-primary, #2f9e6a)'
    const WARN = 'var(--dsw-alias-state-warning-primary, #d08b2c)'
    const BAD = 'var(--dsw-alias-state-error-primary, #d9534f)'
    // React requires `style` to be an object; a CSS string here throws and blanks the whole view.
    const BTN = { font: 'inherit', fontSize: 12, padding: '2px 9px', cursor: 'pointer', color: 'inherit', background: 'transparent', border: '0.5px solid ' + B, borderRadius: 6 }
    const GHOST = { font: 'inherit', fontSize: 11, padding: '1px 7px', cursor: 'pointer', color: C3, background: 'transparent', border: '0.5px solid transparent', borderRadius: 6, whiteSpace: 'nowrap', flex: '0 0 auto' }
    const S = {
      root: { flex: '1 1 0', minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', color: C1, fontSize: 13, lineHeight: 1.5 },
      bar: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '0.5px solid ' + B, flexWrap: 'wrap' },
      title: { fontWeight: 600, fontSize: 14 }, spacer: { flex: '1 1 auto' }, meta: { color: C3, fontSize: 11.5, fontVariantNumeric: 'tabular-nums' },
      sel: { font: 'inherit', fontSize: 12, color: 'inherit', background: BG, cursor: 'pointer', border: '0.5px solid ' + B, borderRadius: 'var(--dsw-radius-md, 6px)', padding: '2px 8px', maxWidth: 220 },
      btn: BTN, btnGhost: GHOST,
      btnPrimary: { font: 'inherit', fontSize: 12, padding: '3px 12px', cursor: 'pointer', color: '#fff', background: 'var(--dsw-alias-button-primary, #3b82f6)', border: '0.5px solid transparent', borderRadius: 6 },
      btnDanger: { font: 'inherit', fontSize: 11, padding: '1px 7px', cursor: 'pointer', color: BAD, background: 'transparent', border: '0.5px solid ' + BAD, borderRadius: 6, whiteSpace: 'nowrap', flex: '0 0 auto' },
      rootPath: { fontFamily: MONO, fontSize: 11.5, color: C3, maxWidth: 380, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      body: { flex: '1 1 auto', minHeight: 0, display: 'flex' },
      left: { width: 350, minWidth: 280, display: 'flex', flexDirection: 'column', minHeight: 0, borderRight: '0.5px solid ' + B },
      right: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 },
      segment: { display: 'flex', gap: 4, padding: '8px 10px 0' },
      seg: { font: 'inherit', fontSize: 12, padding: '2px 10px', cursor: 'pointer', color: C3, background: 'transparent', border: '0.5px solid transparent', borderRadius: 6 },
      segOn: { color: C1, background: BG2, border: '0.5px solid ' + B },
      commit: { padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6, borderBottom: '0.5px solid ' + B },
      textarea: { font: 'inherit', fontSize: 12.5, color: 'inherit', background: BG, resize: 'vertical', minHeight: 52, border: '0.5px solid ' + B, borderRadius: 6, padding: '5px 7px', outline: 'none' },
      row: { display: 'flex', alignItems: 'center', gap: 6 }, check: { fontSize: 11.5, color: C3, display: 'inline-flex', alignItems: 'center', gap: 4 },
      list: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto' },
      bulk: { display: 'flex', alignItems: 'center', gap: 6, padding: '4px 10px 3px', borderBottom: '0.5px solid ' + B, flexWrap: 'wrap' },
      groupHead: { display: 'flex', alignItems: 'center', gap: 6, padding: '5px 10px', color: C3, fontSize: 11.5 },
      file: { display: 'flex', alignItems: 'center', gap: 6, padding: '3px 10px', cursor: 'pointer', fontSize: 12.5, minWidth: 0 },
      fileOn: { background: BG2 }, code: { fontFamily: MONO, fontSize: 11, width: 14, flex: '0 0 auto', textAlign: 'center', color: WARN },
      path: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      diffHead: { display: 'flex', alignItems: 'center', gap: 8, padding: '7px 12px', borderBottom: '0.5px solid ' + B, fontSize: 12 },
      diffBody: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', margin: 0, padding: '6px 0', fontFamily: MONO, fontSize: 12, lineHeight: 1.45 },
      line: { whiteSpace: 'pre', padding: '0 12px' },
      center: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'center', justifyContent: 'center', color: C3, fontSize: 12.5, padding: 20, textAlign: 'center' },
      commitRow: { padding: '6px 10px', cursor: 'pointer', fontSize: 12.5, display: 'flex', flexDirection: 'column', gap: 1, borderRadius: 6 },
      graphRow: { padding: '5px 8px', cursor: 'pointer', fontSize: 12.5, display: 'flex', gap: 5, alignItems: 'stretch', borderRadius: 6 },
      chip: { fontFamily: MONO, fontSize: 10.5, color: OK, background: BG2, border: '0.5px solid ' + B, borderRadius: 4, padding: '0 4px' },
      commitRowOn: { background: BG2 }, commitMeta: { display: 'flex', alignItems: 'baseline', gap: 8, width: '100%', fontSize: 11, color: C3, flexWrap: 'wrap' },
      hash: { fontFamily: MONO, fontSize: 11, color: WARN }, refs: { fontFamily: MONO, fontSize: 10.5, color: OK },
      subject: { flex: '1 1 auto', whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 1.4, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
      pop: { position: 'fixed', zIndex: 4000, width: 540, maxWidth: '92vw', maxHeight: '62vh', overflow: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6, textAlign: 'left', border: '0.5px solid ' + B, borderRadius: 8, background: 'var(--dsw-alias-bg-overlay, rgba(30,30,32,.98))', color: C1, boxShadow: '0 8px 28px rgba(0,0,0,.3)', userSelect: 'text', cursor: 'text' },
      popHead: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }, popHash: { fontFamily: MONO, fontSize: 11.5, color: WARN },
      popMeta: { fontSize: 11, color: C3 }, popSubject: { fontWeight: 600, fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
      popBody: { fontFamily: MONO, fontSize: 11.5, color: C2, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 },
      popFoot: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 10.5, color: C3, borderTop: '0.5px solid ' + B, paddingTop: 6 },
      err: { padding: '8px 12px', color: BAD, fontSize: 12, borderBottom: '0.5px solid ' + B },
      mask: { position: 'fixed', inset: 0, zIndex: 4100, background: 'rgba(0,0,0,.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 },
      dialog: { width: 460, maxWidth: '92vw', display: 'flex', flexDirection: 'column', gap: 10, padding: '14px 16px', color: C1, background: 'var(--dsw-alias-bg-overlay, #1f1f22)', border: '0.5px solid ' + B, borderRadius: 10, boxShadow: '0 12px 40px rgba(0,0,0,.45)' },
      dlgTitle: { fontWeight: 600, fontSize: 14 }, dlgBody: { fontSize: 12.5, color: C2, whiteSpace: 'pre-wrap' },
    }

    /**
     * The host draws draggable transcript width handles for every active conversation view.
     * They are meaningless on a panel view — dragging one resizes the composer and the chat
     * column behind the panel — so hide them while this panel is mounted. Attributes only:
     * the handle carries `data-width-handle`, the column carries `data-conversation-content`.
     */
    const PANEL_CSS_ID = 'dsh-panel-width-handles'
    function hideHostWidthHandles() {
      try {
        if (typeof document === 'undefined' || !document.head) return
        if (document.getElementById(PANEL_CSS_ID) !== null) return
        const style = document.createElement('style')
        style.id = PANEL_CSS_ID
        style.textContent = '[data-conversation-content]:has([data-dsh-panel]) [data-width-handle]{display:none!important}'
        document.head.appendChild(style)
      } catch (e) { /* not a browser (tests): nothing to hide */ }
    }
    hideHostWidthHandles()

    /** Native select popups follow `color-scheme`, not our CSS: resolve the theme via a probe. */
    function detectScheme() {
      try {
        if (typeof document === 'undefined' || !document.body || typeof getComputedStyle !== 'function') return ''
        const probe = document.createElement('span')
        probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--dsw-alias-label-primary)'
        document.body.appendChild(probe)
        const rgb = (getComputedStyle(probe).color || '').match(/\d+(\.\d+)?/g)
        document.body.removeChild(probe)
        if (!rgb || rgb.length < 3) return ''
        const [r, g, b] = rgb.slice(0, 3).map(Number)
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) > 140 ? 'dark' : 'light'
      } catch (e) { return '' }
    }

    function tone(line) {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) return C3
      if (line.startsWith('@@')) return 'var(--dsw-alias-accent-primary, #7aa2f7)'
      if (line.startsWith('+')) return OK
      if (line.startsWith('-')) return BAD
      return C2
    }

    function DiffLines(props) {
      const lines = String(props.text || '').split('\n')
      return h('pre', { style: S.diffBody }, lines.map(function (line, i) {
        return h('div', { key: i, style: Object.assign({}, S.line, { color: tone(line) }) }, line === '' ? ' ' : line)
      }))
    }

    // The change row shows the file name only; the full path stays in the tooltip.
    const baseName = function (p) { const s = String(p || '').replace(/\/+$/, ''); return s.slice(s.lastIndexOf('/') + 1) || s }
    function FileRow(props) {
      const f = props.file
      return h('div', { style: Object.assign({}, S.file, props.active ? S.fileOn : null), onClick: function () { props.onOpen(f) }, title: f.path },
        [h('span', { key: 'c', style: S.code }, String(f.code || '?').trim() || '?'), h('span', { key: 'p', style: S.path }, baseName(f.path)), props.actions || null])
    }

    function makeView(holder) {
      const call = function (fn) {
        return Promise.resolve().then(function () {
          if (!holder.service) throw new Error('gitRepos 服务未就绪（宿主可能刚重载），稍后再试')
          return fn(holder.service)
        }).then(unwrap)
      }
      const invoke = function (method, args) { return call(function (x) { return x[method].apply(x, args) }) }
      const api = {
        available: function () { return Boolean(holder.service) },
        subscribe: function (fn) { holder.listeners.add(fn); return function () { holder.listeners.delete(fn) } },
      }

      return function GitReposView(props) {
        const sessionId = props && props.sessionId ? String(props.sessionId) : ''
        // The native select popup follows `color-scheme`, not our CSS: set it from the real theme.
        const [scheme] = React.useState(detectScheme)
        const selStyle = Object.assign({}, S.sel, scheme ? { colorScheme: scheme } : null)
        const optStyle = scheme === 'dark' ? { background: 'var(--dsw-alias-bg-overlay, #1f1f22)', color: 'var(--dsw-alias-label-primary, #eee)' } : null
        const [ov, setOv] = React.useState(null), [repo, setRepo] = React.useState(''), [name, setName] = React.useState('')
        const [status, setStatus] = React.useState(null), [branches, setBranches] = React.useState([]), [log, setLog] = React.useState([])
        const [sync, setSync] = React.useState(null), [syncFile, setSyncFile] = React.useState(null), [upDiff, setUpDiff] = React.useState(null)
        const [mode, setMode] = React.useState('changes'), [message, setMessage] = React.useState(''), [amend, setAmend] = React.useState(false)
        const [busy, setBusy] = React.useState(''), [error, setError] = React.useState(''), [modal, setModal] = React.useState(null)
        const [sel, setSel] = React.useState(null), [diff, setDiff] = React.useState(null), [commit, setCommit] = React.useState(null)
        const [hover, setHover] = React.useState(null), [copied, setCopied] = React.useState(false)
        const hoverTimer = React.useRef(null), alive = React.useRef(true), seq = React.useRef(0)
        const pollBusy = React.useRef(false), pollGap = React.useRef(POLL_MS), sigRef = React.useRef(''), selRef = React.useRef(null)
        selRef.current = sel
        const [, tick] = React.useState(0)

        React.useEffect(function () {
          alive.current = true
          const off = api.subscribe(function () { tick(function (n) { return n + 1 }) })
          return function () { alive.current = false; off(); if (hoverTimer.current) clearTimeout(hoverTimer.current) }
        }, [])

        function guard(promise, key, silent) {
          if (!silent) { setBusy(key); setError('') }
          return promise.then(function (v) { if (alive.current && !silent) setBusy(''); return v })
            .catch(function (e) { if (alive.current && !silent) { setBusy(''); setError(String((e && e.message) || e)) } return null })
        }

        /**
         * `silent` = background poll: no busy flag, no error banner, no overlapping call, and
         * nothing is re-rendered when the payload is unchanged. The poll gap adapts to how long
         * one status call takes (5s for a fast local repo, up to 30s for a slow remote one).
         */
        function loadStatus(path, silent) {
          if (!path || (silent && (pollBusy.current || (typeof document !== 'undefined' && document.hidden)))) return
          if (silent) pollBusy.current = true
          const started = Date.now()
          guard(invoke('status', [sessionId, path]), 'status', silent).then(function (v) {
            if (silent) { pollBusy.current = false; pollGap.current = Math.min(POLL_MAX_MS, Math.max(POLL_MS, (Date.now() - started) * 3)) }
            const next = pickStatus(v)
            if (!alive.current || !next) return
            const sig = sigOf(next)
            if (silent && sig === sigRef.current) return
            sigRef.current = sig; setStatus(next)
            if (silent) refreshDiff()
          })
        }
        /** Keep the open diff in step with the list when a background poll sees a change. */
        function refreshDiff() {
          const cur = selRef.current
          if (!cur) return
          invoke('diff', [sessionId, repo, cur.path, cur.staged === true]).then(function (v) {
            if (alive.current && selRef.current && selRef.current.path === cur.path) setDiff(v && v.ok === true ? v : { text: '', truncated: false, binary: false, failed: true })
          }).catch(function () {})
        }
        function loadBranches(path) {
          if (!path) return
          guard(invoke('branches', [sessionId, path]), 'branches').then(function (v) {
            if (alive.current && v && v.ok === true) setBranches(Array.isArray(v.local) ? v.local : [])
          })
        }
        function loadGraph(path) {
          if (!path) return
          guard(invoke('graph', [sessionId, path, 60]), 'graph').then(function (v) {
            if (alive.current) setLog(v && v.ok === true ? pickRows(v) : [])
          })
        }
        /** Compare with the upstream; `force` bypasses the host's fetch throttle. */
        function loadSync(path, force) {
          if (!path) return
          guard(invoke('sync', [sessionId, path, force === true]), 'sync').then(function (v) {
            const next = pickSync(v)
            if (alive.current && next) setSync(next)
          })
        }
        function loadOverview(force) {
          guard(invoke(force ? 'refresh' : 'overview', [sessionId]), 'overview').then(function (v) {
            if (!alive.current || !v) return
            setOv(v)
            const repos = (Array.isArray(v.repos) ? v.repos : []).map(pickRepo).filter(Boolean)
            const next = repos.length === 0 ? '' : (repos.some(function (r) { return r.path === repo }) ? repo : repos[0].path)
            setRepo(next)
            if (next) {
              loadStatus(next); loadBranches(next); loadSync(next, false)
              if (mode === 'history') loadGraph(next)
            }
          })
        }

        React.useEffect(function () { if (sessionId) loadOverview(false) }, [sessionId])
        // Background refresh: poll the selected repo while the panel is visible; pause when the
        // page is hidden; refresh at once when it becomes visible again or the window regains focus.
        React.useEffect(function () {
          if (!repo) return
          let timer = null
          const tick = function () { timer = setTimeout(function () { loadStatus(repo, true); tick() }, pollGap.current) }
          const wake = function () { if (typeof document === 'undefined' || !document.hidden) loadStatus(repo, true) }
          tick()
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', wake)
          if (typeof window !== 'undefined') window.addEventListener('focus', wake)
          return function () {
            clearTimeout(timer)
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', wake)
            if (typeof window !== 'undefined') window.removeEventListener('focus', wake)
          }
        }, [repo])
        React.useEffect(function () {
          if (!repo) return
          if (mode === 'history') loadGraph(repo)
          if (mode === 'sync') loadSync(repo, false)
        }, [mode, repo])

        if (!sessionId) return h('div', { style: S.center }, T.noSession)

        const repos = ov && ov.ok === true && Array.isArray(ov.repos) ? ov.repos.map(pickRepo).filter(Boolean) : []

        function after(v) {
          if (v && v.ok === false) setError(str(v.error) || 'failed')
          setDiff(null); setSel(null); setCommit(null); setSyncFile(null); setUpDiff(null)
          loadStatus(repo); loadBranches(repo); loadSync(repo, false)
          if (mode === 'history') loadGraph(repo)
        }
        function openDiff(file, staged) {
          setSel({ path: file.path, staged: staged }); setDiff(null)
          guard(invoke('diff', [sessionId, repo, file.path, staged === true]), 'diff').then(function (v) {
            if (alive.current) setDiff(v && v.ok === true ? v : { text: '', truncated: false, binary: false, failed: true })
          })
        }
        /** Every irreversible action goes through this dialog; there is no one-click discard. */
        function confirmThen(title, body, run) { setModal({ title: title, body: body, onOk: run }) }
        function doStage(paths) { guard(invoke('stage', [sessionId, repo, paths]), 'stage').then(after) }
        function doUnstage(paths) { guard(invoke('unstage', [sessionId, repo, paths]), 'unstage').then(after) }
        function doDiscard(paths, what, deletes) {
          const verb = deletes === true ? T.remove : T.discard
          confirmThen(verb + what + '？', deletes === true ? T.discardNewBody : T.discardTrackedBody, function () { guard(invoke('discard', [sessionId, repo, paths, true]), 'discard').then(after) })
        }
        function doCommit() {
          if (!message.trim() || busy === 'commit') return
          guard(invoke('commit', [sessionId, repo, message, amend === true]), 'commit').then(function (v) {
            if (v && v.ok === false) { setError(str(v.error) || 'commit-failed'); return }
            setMessage(''); after(v); if (mode === 'history') loadGraph(repo)
          })
        }
        function doBranch(branch) {
          guard(invoke('checkout', [sessionId, repo, branch]), 'checkout').then(function (v) {
            if (v && v.ok === false) { setError(str(v.error) || 'checkout-failed'); return }
            after(v); loadBranches(repo); setCommit(null)
          })
        }
        function doCreateBranch() {
          if (!name.trim()) return
          guard(invoke('createBranch', [sessionId, repo, name.trim(), true]), 'createBranch').then(function (v) {
            if (v && v.ok === false) { setError(str(v.error) || 'create-branch-failed'); return }
            setName(''); after(v); loadBranches(repo)
          })
        }
        function doRemote(kind) {
          confirmThen(kind === 'push' ? '推送到远端？' : '从远端拉取？',
            kind === 'push' ? '会把当前分支已提交的内容推到上游分支。' : '会以 --ff-only 方式拉取；有分叉时 git 会拒绝。',
            function () { guard(invoke(kind, [sessionId, repo]), kind).then(after) })
        }
        function openCommit(entry) {
          setCommit({ hash: entry.hash, subject: entry.subject, files: [], text: null, file: null })
          guard(invoke('commitDiff', [sessionId, repo, entry.hash, null]), 'commitDiff').then(function (v) {
            if (alive.current) setCommit({ hash: entry.hash, subject: entry.subject, files: v && Array.isArray(v.files) ? v.files : [], text: null, file: null })
          })
        }
        function openCommitFile(file) {
          guard(invoke('commitDiff', [sessionId, repo, commit.hash, file.path]), 'commitDiff').then(function (v) {
            if (alive.current) setCommit(Object.assign({}, commit, { text: v && typeof v.text === 'string' ? v.text : '', file: file.path }))
          })
        }

        function showHover(entry, event) {
          if (hoverTimer.current) { clearTimeout(hoverTimer.current); hoverTimer.current = null }
          let rect = { top: 40, right: 400, left: 20 }
          try { rect = event.currentTarget.getBoundingClientRect() } catch (e) { /* synthetic event */ }
          const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280, vh = (typeof window !== 'undefined' && window.innerHeight) || 800
          const width = Math.min(540, vw - 24), y = Math.min(Math.max(12, rect.top), Math.max(12, vh - 280))
          let x = rect.right + 10
          if (x + width > vw - 12) x = Math.max(12, rect.left - width - 10)
          setHover({ entry: entry, x: x, y: y })
        }
        function scheduleHide() {
          if (hoverTimer.current) clearTimeout(hoverTimer.current)
          hoverTimer.current = setTimeout(function () { setHover(null); hoverTimer.current = null }, 220)
        }
        function copyText(entry) {
          const text = [entry.hash, entry.subject].filter(Boolean).join('\n') + (entry.body ? '\n\n' + entry.body : '') + '\n\n' + [entry.author, entry.date].concat(entry.refs || []).filter(Boolean).join(' · ')
          try {
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { setCopied(true); setTimeout(function () { setCopied(false) }, 1200) }, function () {})
          } catch (e) { /* clipboard unavailable: the text is still selectable */ }
        }

        function hoverPanel() {
          if (!hover) return null
          const entry = hover.entry
          const stay = function () { if (hoverTimer.current) { clearTimeout(hoverTimer.current); hoverTimer.current = null } }
          return h('div', { key: 'pop', style: Object.assign({}, S.pop, { left: hover.x, top: hover.y }), onMouseEnter: stay, onMouseLeave: scheduleHide }, [
            h('div', { key: 'h', style: S.popHead }, [
              h('span', { key: 'hash', style: S.popHash }, entry.hash || entry.short),
              h('span', { key: 'm', style: S.popMeta }, [str(entry.author), str(entry.date)].filter(Boolean).join(' · ')),
              entry.refs && entry.refs.length ? h('span', { key: 'r', style: S.refs }, entry.refs.join(' · ')) : null,
              h('span', { key: 's', style: S.spacer }),
              h('button', { key: 'c', style: S.btnGhost, onClick: function () { copyText(entry) } }, copied ? T.copied : T.copy),
            ]),
            h('div', { key: 's', style: S.popSubject }, entry.subject || ''),
            entry.body ? h('pre', { key: 'b', style: S.popBody }, entry.body) : null,
            h('div', { key: 'f', style: S.popFoot }, T.hoverHint),
          ].filter(Boolean))
        }

        function modalBox() {
          if (!modal) return null
          const close = function () { setModal(null) }
          return h('div', { key: 'mask', style: S.mask, onClick: close },
            h('div', { key: 'dlg', style: S.dialog, onClick: function (e) { e.stopPropagation() } }, [
              h('div', { key: 't', style: S.dlgTitle }, modal.title),
              h('div', { key: 'b', style: S.dlgBody }, modal.body),
              h('div', { key: 'r', style: S.row }, [h('span', { key: 's', style: S.spacer }), h('button', { key: 'c', style: S.btn, onClick: close }, T.cancel), h('button', { key: 'o', style: S.btnDanger, onClick: function () { const run = modal.onOk; close(); run() } }, T.ok)]),
            ]))
        }

        function group(title, files, staged, bulks, untracked) {
          if (!files || files.length === 0) return null
          const stop = function (fn) { return function (e) { e.stopPropagation(); fn() } }
          const btn = function (key, style, label, run) { return h('button', { key: key, style: style, onClick: stop(run) }, label) }
          // A new file has no copy to restore, so its "discard" is a delete.
          const drop = function (f, deletes, label) { return btn('d', S.btnDanger, label || T.discard, function () { doDiscard([f.path], ' ' + f.path, deletes) }) }
          return h('div', { key: title }, [
            h('div', { key: 'h', style: S.groupHead }, [
              h('span', { key: 't' }, title + ' · ' + files.length),
              h('span', { key: 's', style: S.spacer }),
            ].concat((Array.isArray(bulks) ? bulks : []).filter(Boolean).map(function (b, i) {
              return h('button', { key: 'b' + i, style: S.btnGhost, onClick: b.onClick }, b.label)
            }))),
            files.map(function (f) {
              // `A` in the index means git has no HEAD copy: "discard" can only delete it.
              const isNew = String(f.code || '').charAt(0) === 'A'
              const rowActions = staged
                ? [btn('u', S.btnGhost, T.unstage, function () { doUnstage([f.path]) })].concat(isNew ? [drop(f, true)] : [])
                : [btn('s', S.btnGhost, T.stage, function () { doStage([f.path]) }), drop(f, untracked === true, untracked === true ? T.remove : T.discard)]
              return h(FileRow, {
                key: (staged ? 's:' : 'u:') + f.path, file: f,
                active: sel !== null && sel.path === f.path && sel.staged === staged,
                onOpen: function (x) { openDiff(x, staged) },
                actions: h('span', { key: 'a', style: { display: 'inline-flex', gap: 4, flex: '0 0 auto' } }, rowActions),
              })
            }),
          ])
        }

        const total = status ? status.staged.length + status.unstaged.length + status.untracked.length + status.conflicted.length : 0

        function changesList() {
          if (!ov || (!status && repo !== '')) return h('div', { key: 'load', style: S.center }, T.loading)
          if (!repo) return h('div', { key: 'none', style: S.center }, T.noRepo)
          if (total === 0) return h('div', { key: 'clean', style: S.center }, [h('div', { key: 'a', style: { color: OK } }, T.clean), h('div', { key: 'b', style: { fontSize: 11.5 } }, T.cleanHint)])
          const paths = function (rows) { return rows.map(function (f) { return f.path }) }
          const stagedPaths = paths(status.staged), unstagedPaths = paths(status.unstaged), untrackedPaths = paths(status.untracked)
          const stageable = unstagedPaths.concat(untrackedPaths, paths(status.conflicted))
          return h('div', { key: 'list', style: S.list }, [
            h('div', { key: 'bulk', style: S.bulk }, [
              h('button', { key: 'sa', style: S.btnGhost, disabled: stageable.length === 0, onClick: function () { doStage(stageable) } }, T.stageAll + '（' + stageable.length + '）'),
              h('button', { key: 'ua', style: S.btnGhost, disabled: stagedPaths.length === 0, onClick: function () { doUnstage(stagedPaths) } }, T.unstageAll + '（' + stagedPaths.length + '）'),
              h('span', { key: 's', style: S.spacer }),
              h('button', { key: 'da', style: S.btnDanger, disabled: unstagedPaths.length === 0, onClick: function () { doDiscard(unstagedPaths, '全部 ' + unstagedPaths.length + ' 个已跟踪文件的改动') } },
                T.discardAll + '（' + unstagedPaths.length + '）'),
            ]),
            group(T.staged, status.staged, true, stagedPaths.length ? [{ label: T.unstageAll, onClick: function () { doUnstage(stagedPaths) } }] : []),
            group(T.unstaged, status.unstaged, false, unstagedPaths.length ? [{ label: T.stageAll, onClick: function () { doStage(unstagedPaths) } }] : []),
            group(T.untracked, status.untracked, false, untrackedPaths.length ? [{ label: T.stageAll, onClick: function () { doStage(untrackedPaths) } }, { label: T.removeAll, onClick: function () { doDiscard(untrackedPaths, '全部 ' + untrackedPaths.length + ' 个新建文件', true) } }] : [], true),
            group(T.conflicts, status.conflicted, false, []),
          ].filter(Boolean))
        }

        /** One commit row's lane drawing (the layout itself comes from the host). */
        function laneGraph(row) {
          const H = 40, W = 12
          const x = function (c) { return c * W + W / 2 }
          const cx = x(row.lane), cy = H / 2
          const kids = []
          row.verticals.forEach(function (c) {
            if (c === row.lane) return
            kids.push(h('line', { key: 'v' + c, x1: x(c), y1: 0, x2: x(c), y2: H, stroke: laneColor(c), strokeWidth: 1.4 }))
          })
          row.merges.forEach(function (c) {
            kids.push(h('path', { key: 'm' + c, d: 'M ' + x(c) + ' 0 C ' + x(c) + ' ' + cy + ', ' + cx + ' ' + cy + ', ' + cx + ' ' + cy, fill: 'none', stroke: laneColor(c), strokeWidth: 1.4 }))
          })
          row.parents.forEach(function (c, i) {
            kids.push(h('path', { key: 'p' + i + '-' + c, d: 'M ' + cx + ' ' + cy + ' C ' + cx + ' ' + (cy + 8) + ', ' + x(c) + ' ' + (cy + 8) + ', ' + x(c) + ' ' + H, fill: 'none', stroke: laneColor(i === 0 ? row.lane : c), strokeWidth: 1.4 }))
          })
          kids.push(h('circle', { key: 'dot', cx: cx, cy: cy, r: 3.6, fill: laneColor(row.lane), stroke: 'var(--dsw-alias-bg-l1, #fff)', strokeWidth: 1 }))
          return h('svg', { width: row.width * W, height: H, style: { flex: '0 0 auto', display: 'block' } }, kids)
        }

        function openSyncFile(f) {
          setSyncFile(f); setUpDiff(null); setSel(null); setCommit(null)
          guard(invoke('upstreamDiff', [sessionId, repo, f.path]), 'upstreamDiff').then(function (v) {
            if (alive.current) setUpDiff(v && v.ok === true ? v : { text: '', truncated: false, binary: false, failed: true })
          })
        }

        function historyList() {
          if (!ov) return h('div', { key: 'load', style: S.center }, T.loading)
          if (!repo) return h('div', { key: 'none', style: S.center }, T.noRepo)
          if (commit) return h('div', { key: 'c', style: S.list }, [
            h('div', { key: 'h', style: S.groupHead }, [h('button', { key: 'b', style: S.btnGhost, onClick: function () { setCommit(null) } }, '← ' + T.back), h('span', { key: 's', style: S.hash }, commit.hash), h('span', { key: 't', style: { fontSize: 11.5 } }, commit.subject || '')]),
            commit.files.map(function (f) {
              return h('div', { key: f.path, style: Object.assign({}, S.file, commit.file === f.path ? S.fileOn : null), onClick: function () { openCommitFile(f) }, title: f.path }, [
                h('span', { key: 'p', style: S.path }, baseName(f.path)),
                h('span', { key: 'a', style: { color: OK, fontFamily: MONO, fontSize: 11 } }, '+' + num(f.add)),
                h('span', { key: 'd', style: { color: BAD, fontFamily: MONO, fontSize: 11 } }, '-' + num(f.del)),
              ])
            }),
          ])
          if (log.length === 0) return h('div', { key: 'none', style: S.center }, T.noCommits)
          return h('div', { key: 'l', style: S.list }, log.map(function (entry) {
            return h('div', { key: entry.hash, style: Object.assign({}, S.graphRow, hover && hover.entry.hash === entry.hash ? S.commitRowOn : null), onClick: function () { openCommit(entry) }, onMouseEnter: function (e) { showHover(entry, e) }, onMouseLeave: scheduleHide }, [
              laneGraph(entry),
              h('div', { key: 't', style: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flex: '1 1 auto' } }, [
                // The hash gets its own line: squeezed beside a long subject it used to wrap badly.
                h('div', { key: 'm', style: S.commitMeta }, [h('span', { key: 'h', style: S.hash }, entry.short), h('span', { key: 'd' }, str(entry.date)), h('span', { key: 'a' }, str(entry.author))].filter(Boolean).concat(entry.refs.map(function (ref, i) { return h('span', { key: 'r' + i, style: S.chip }, ref) }))),
                h('div', { key: 's', style: S.subject }, entry.subject || ''),
              ]),
            ])
          }))
        }

        /** Incoming / outgoing commits and the files that differ from upstream. */
        function syncList() {
          if (!ov) return h('div', { key: 'load', style: S.center }, T.loading)
          if (!repo) return h('div', { key: 'none', style: S.center }, T.noRepo)
          if (!sync) return h('div', { key: 'none', style: S.center }, T.fetching)
          if (!sync.upstream) return h('div', { key: 'none', style: S.center }, T.noUpstream)
          const section = function (title, items) {
            if (items.length === 0) return null
            return h('div', { key: title }, [
              h('div', { key: 'h', style: S.groupHead }, [h('span', { key: 't' }, title + ' · ' + items.length)]),
              items.map(function (it, i) {
                return h('div', {
                  key: i + ':' + it.short, style: S.file, title: it.subject,
                  onClick: function () { setMode('history'); openCommit({ hash: it.short, subject: it.subject }) },
                }, [
                  h('span', { key: 'h', style: S.hash }, it.short),
                  h('span', { key: 'p', style: S.path }, it.subject),
                  h('span', { key: 'd', style: S.meta }, it.author),
                ])
              }),
            ])
          }
          const fileSection = function (files) {
            if (files.length === 0) return null
            return h('div', { key: 'f' }, [
              h('div', { key: 'h', style: S.groupHead }, [h('span', { key: 't' }, T.remoteFiles + ' · ' + files.length)]),
              files.map(function (f) {
                return h('div', {
                  key: f.path, title: f.path,
                  style: Object.assign({}, S.file, syncFile && syncFile.path === f.path ? S.fileOn : null),
                  onClick: function () { openSyncFile(f) },
                }, [h('span', { key: 's', style: S.code }, f.status), h('span', { key: 'p', style: S.path }, f.path)])
              }),
            ])
          }
          const empty = sync.outgoing.length + sync.incoming.length + sync.files.length === 0
          return h('div', { key: 'sync', style: S.list }, [
            h('div', { key: 'h', style: S.groupHead }, [
              h('span', { key: 'u' }, sync.upstream + ' · ↑' + sync.ahead + ' ↓' + sync.behind),
              h('span', { key: 's', style: S.spacer }),
              h('button', { key: 'r', style: S.btnGhost, disabled: busy === 'sync', onClick: function () { loadSync(repo, true) } }, busy === 'sync' ? T.fetching : T.compare),
            ]),
            sync.fetchError ? h('div', { key: 'e', style: { padding: '2px 10px', color: WARN, fontSize: 11.5 } }, T.fetchFailed + '：' + sync.fetchError) : null,
            empty ? h('div', { key: 'z', style: S.center }, T.syncEmpty) : null,
            section(T.outgoing, sync.outgoing),
            section(T.incoming, sync.incoming),
            fileSection(sync.files),
          ].filter(Boolean))
        }

        function diffPane() {
          const head = function (path, tag) {
            return h('div', { key: 'h', style: S.diffHead }, [
              h('span', { key: 'p', style: { fontFamily: MONO, fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, path),
              h('span', { key: 't', style: S.meta }, tag),
            ])
          }
          if (syncFile) {
            return h('div', { key: 'r', style: S.right }, [head(syncFile.path, T.remoteDiff),
              upDiff === null ? h('div', { key: 'l', style: S.center }, T.loadingDiff)
                : upDiff.binary ? h('div', { key: 'b', style: S.center }, T.binary)
                  : h(DiffLines, { key: 'd', text: str(upDiff.text) || T.emptyDiff })])
          }
          if (commit && commit.file) {
            return h('div', { key: 'r', style: S.right }, [
              h('div', { key: 'h', style: S.diffHead }, [h('span', { key: 'p', style: { fontFamily: MONO, fontSize: 11.5 } }, commit.file)]),
              commit.text === null ? h('div', { key: 'l', style: S.center }, T.loadingDiff) : h(DiffLines, { key: 'd', text: commit.text }),
            ])
          }
          if (!sel) return h('div', { key: 'r', style: S.right }, [h('div', { key: 'c', style: S.center }, T.pickFile)])
          return h('div', { key: 'r', style: S.right }, [head(sel.path, sel.staged ? T.staged : T.unstaged),
            diff === null ? h('div', { key: 'l', style: S.center }, T.loadingDiff)
              : diff.binary ? h('div', { key: 'b', style: S.center }, T.binary)
                : h('div', { key: 'd', style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column' } }, [
                  diff.truncated ? h('div', { key: 'tr', style: S.meta }, T.truncated) : null,
                  h(DiffLines, { key: 'x', text: str(diff.text) || (diff.failed ? '' : T.emptyDiff) }),
                ])])
        }

        const bar = h('div', { key: 'bar', style: S.bar }, [
          h('span', { key: 't', style: S.title }, T.title),
          // A remote workspace runs git on the host; say so instead of letting the
          // mirror path look like a local checkout.
          ov && ov.remote && ov.remote.host
            ? h('span', { key: 'rm', style: Object.assign({}, S.rootPath, { color: OK, maxWidth: 300, cursor: 'help' }), title: T.remoteHint + '：' + (ov.remote.user ? ov.remote.user + '@' : '') + ov.remote.host + ':' + ov.remote.remotePath }, '● ' + T.remote + ' ' + (ov.remote.user ? ov.remote.user + '@' : '') + ov.remote.host + ':' + ov.remote.remotePath)
            : null,
          repos.length > 1
            ? h('select', { key: 'repo', style: selStyle, value: repo, onChange: function (e) {
              const p = e.target.value
              setRepo(p); setSel(null); setDiff(null); setCommit(null); setSyncFile(null); setUpDiff(null)
              loadStatus(p); loadBranches(p); loadSync(p, false)
              if (mode === 'history') loadGraph(p)
            } }, repos.map(function (r) {
              return h('option', { key: r.path, value: r.path, style: optStyle }, r.insideRepo && r.partOf ? r.partOf + '（' + T.partOf + '）' : (r.relPath === '.' ? r.name : r.relPath))
            }))
            : h('span', { key: 'r', style: S.rootPath, title: repo }, repo || T.noWorking),
          status && status.branch
            ? h('select', { key: 'br', style: selStyle, value: status.branch, title: T.switchHint, onChange: function (e) {
              const next = e.target.value
              if (!next || next === status.branch) return
              confirmThen('切换到分支 ' + next + '？', '本地工作区会真的切到该分支（未提交的改动可能被带过去，冲突时 git 会拒绝）。只想看某个分支的内容，请用「历史」。', function () { doBranch(next) })
            } }, [h('option', { key: 'cur', value: status.branch, style: optStyle }, status.branch + (status.detached ? ' · ' + T.detached : ''))]
              .concat(branches.filter(function (b) { return b.name !== status.branch }).map(function (b) { return h('option', { key: b.name, value: b.name, style: optStyle }, b.name) })))
            : null,
          h('input', { key: 'nb', style: Object.assign({}, selStyle, { width: 104 }), placeholder: T.newBranch, value: name, onChange: function (e) { setName(e.target.value) }, onKeyDown: function (e) { if (e.key === 'Enter') doCreateBranch() } }),
          h('button', { key: 'nbb', style: S.btn, onClick: doCreateBranch }, T.create),
          h('span', { key: 'sp', style: S.spacer }),
          status && status.upstream
            ? h('button', { key: 'ab', style: Object.assign({}, S.btnGhost, { fontVariantNumeric: 'tabular-nums' }), title: T.syncHint, onClick: function () { setMode('sync') } }, '↑' + status.ahead + ' ↓' + status.behind)
            : null,
          h('button', { key: 'pull', style: S.btn, disabled: !status || !status.upstream || busy === 'pull', onClick: function () { doRemote('pull') } }, T.pull),
          h('button', { key: 'push', style: S.btn, disabled: !status || !status.upstream || busy === 'push', onClick: function () { doRemote('push') } }, T.push),
          h('button', { key: 'rf', style: S.btn, onClick: function () { loadOverview(true) } }, T.refresh),
        ])

        const left = h('div', { key: 'left', style: S.left }, [
          h('div', { key: 'seg', style: S.segment }, [
            h('button', { key: 'c', style: Object.assign({}, S.seg, mode === 'changes' ? S.segOn : null), onClick: function () { setMode('changes') } }, T.changesTab),
            h('button', { key: 'h', style: Object.assign({}, S.seg, mode === 'history' ? S.segOn : null), onClick: function () { setMode('history'); if (repo) loadGraph(repo) } }, T.historyTab),
            h('button', { key: 'y', style: Object.assign({}, S.seg, mode === 'sync' ? S.segOn : null), onClick: function () { setMode('sync'); if (repo) loadSync(repo, false) } }, T.syncTab),
          ]),
          mode === 'changes' ? h('div', { key: 'commit', style: S.commit }, [
            h('textarea', {
              key: 'm', style: S.textarea, value: message, placeholder: T.messagePlaceholder, spellCheck: false,
              onChange: function (e) { setMessage(e.target.value) },
              onKeyDown: function (e) { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) doCommit() },
            }),
            h('div', { key: 'r', style: S.row }, [
              h('label', { key: 'a', style: S.check }, [
                h('input', { key: 'i', type: 'checkbox', checked: amend, onChange: function (e) { setAmend(e.target.checked) } }),
                T.amend,
              ]),
              h('span', { key: 's', style: S.spacer }),
              h('button', { key: 'b', style: S.btnPrimary, disabled: !message.trim() || busy === 'commit', onClick: doCommit }, busy === 'commit' ? T.committing : T.commit),
            ]),
          ]) : null,
          mode === 'changes' ? changesList() : mode === 'sync' ? syncList() : historyList(),
        ])

        return h('div', { style: S.root, 'data-dsh-panel': 'git' }, [
          bar,
          error ? h('div', { key: 'e', style: S.err }, T.error + '：' + error) : null,
          h('div', { key: 'body', style: S.body }, [left, diffPane()]),
          hoverPanel(),
          modalBox(),
        ].filter(Boolean))
      }
    }

    const inject = ['slots', 'locale', 'remote']

    function apply(ctx) {
      const holder = { service: null, listeners: new Set() }
      const View = makeView(holder)
      ctx.effect(function () {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async function () {
          try {
            mounted = await ctx.remote.$mount(REMOTE)
          } catch (error) {
            console.error('[git-repos] remote.$mount failed:', error)
          }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return function () { unloaded = true; if (!pending) void (mounted && mounted()) }
      }, 'git-repos: remote contribution')

      ctx.inject(['remote.' + NS], function (scope) {
        if (scope.remote[NS]) holder.service = scope.remote[NS]
        for (const listener of [...holder.listeners]) listener()
      })

      ctx.slots.inject(VIEW, function () {
        return ctx.slots.register({ name: VIEW, id: TAB_ID, order: TAB_ORDER, label: function () { return T.tab }, locale: NS }, View)
      })
    }

    exports.apply = apply
    exports.inject = inject
    return exports
  },
})
