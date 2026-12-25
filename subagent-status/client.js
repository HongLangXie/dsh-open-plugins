// subagent-status 客户端半边：消息尾行 + 「进行中」那行的五态 chip（只读）。
//
// 2026-11-19（使用者判定）：设置里那一页已移除——它没有操作入口，本质是一张状态报表，
// 放在「设置」里位置不对。明细改由两个只读工具给出（`subagent_status_list` / `subagent_status_ledger`），
// 一眼可见的计数仍由下面两枚 chip 负责。设计说明：`设计文档`。
//
// 2026-11-19（真机缺陷）：新会话的「进行中」那行会显示**别的会话**的数字。根因是那枚 DOM chip 用
// `currentSession` / `lastCountsSession` 两个模块级变量判归属，而 `currentSession` 只在会话头部 chip
// 渲染时被顺手赋值——新会话还没有助手消息时它不渲染，于是变量停在上一个会话上。修法：按会话 id 存
// 有界计数表（`countsBySession`），归属由宿主会话表的 `retainedBy.mainView` 给出（`mainViewSession()`），
// 判不出来就什么都不画。

window.__ModuleLoader__.load({
  id: 'dsh-plugin-subagent-status',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // 宿主外壳提供；插件既不打包它，也不声明对它的依赖。
    const React = require('react')

    /** 树都手写：`h` 只是 `React.createElement` 的短名（这里是全文件最常出现的调用）。 */
    const h = React.createElement

    const NS = 'subagentStatus'
    const PKG = 'dsh-plugin-subagent-status'

    /** 会话头部那一行（`list` / session scope）：宿主的「19 个子智能体」也挂在那儿。 */
    const HEADER_SLOT = 'conversation.chat.assistant-actions'
    /**
     * 会话头部**工具行**（`list` / session scope）：**新会话还没有任何助手消息时它照样渲染**
     * （tokenUsage 那枚「本会话 9.4M」就挂在这儿），所以用它记"现在看的是哪个会话"。
     * 只渲染 `null`，不占版面——它不是给人看的，是给「进行中」那行判归属用的。
     */
    const MARKER_SLOT = 'conversation.session.header.actions'
    /** 头部 chip 的去抖：同一会话里投影连着变，只取最后一次。 */
    const HEADER_DEBOUNCE_MS = 800
    /** 按会话存计数的小表上限：滚出最旧的（只留最近看过的几个会话）。 */
    const COUNTS_LIMIT = 32
    /** 「进行中」那行在屏上时，数字最多旧这么久就补取一次（行本身每秒在变，靠它把数字也带上）。 */
    const RUNNING_REFRESH_MS = 10000

    // ---------- 文案：五态的文字（chip 的 title 用完整措辞，正文用下面 CHIP 里的短文案） ----------
    const STATE_TEXT = {
      running: '运行中', idle: '空闲', finished: '已完成', lost: '失联', unknown: '未知',
    }
    /**
     * 会话头部 chip 的四件事挤在一行：状态键 / 短文案 / 点色（数组顺序就是显示顺序）/ 圆形彩灯。
     * 短文案用「完成」而不是「已完成」——头部一行放不下。
     */
    const CHIP = [
      ['running', '运行', '#3b82f6', '🔵'], ['idle', '空闲', '#94a3b8', '⚪'], ['finished', '完成', '#22c55e', '🟢'],
      ['lost', '失联', '#ef4444', '🔴'], ['unknown', '未知', '#f59e0b', '🟡'],
    ]
    const S = {
      chip: { display: 'inline-flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' },
    }
    /** 状态文字；判不了的一律显示「未知」。 */
    function stateText(state) {
      return STATE_TEXT[state] || STATE_TEXT.unknown
    }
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
    /**
     * 宿主半边必须实现的接口（`src/panel.js` 的 `panelInvocations()`）：
     *   summary(request) → { sessionId, counts, generatedAt, ok, problem, … }（单个会话，给头部 chip 用）
     *   note(request)    → { file, lines }（只用于诊断的客户端日志）
     * 两个都返回 `{ ok:true, value }` / `{ ok:false, error }` 信封。
     */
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
      descriptors: Object.freeze([
        descriptor('summary', ['request']),
        descriptor('note', ['request']),
      ]),
    })
    function messageOf(error) {
      if (!error) return '未知错误'
      if (error.message) return String(error.message)
      return String(error)
    }
    function unwrap(result) {
      let current = result
      for (let depth = 0; depth < 4; depth += 1) {
        if (current === null || typeof current !== 'object') throw new Error('empty-response：宿主返回了空响应')
        if (current.ok === false && current.error) {
          const err = current.error
          throw new Error(err ? (err.code || '?') + '：' + (err.message || '') : 'empty-response：宿主返回了空响应')
        }
        if (current.value === undefined) return current
        current = current.value
      }
      return current
    }
    /** 数字兜底：士气不好的字段一律当 0，别让 chip 显示 NaN。 */
    function numberOf(value) {
      const number = Number(value)
      return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
    }
    function makePanel(holder) {
      function service() {
        if (!holder.service) throw new Error('宿主半边还没就绪')
        return holder.service
      }
      return {
        available: function () { return Boolean(holder.service) },
        noteText: function () { return holder.note },
        /** 重渲染钩子：命名空间可能在挂载之后才到；没有它，chip 会一直不出现。 */
        subscribe: function (listener) {
          holder.listeners.add(listener)
          return function () { holder.listeners.delete(listener) }
        },
        summary: function (request) { return Promise.resolve(service().summary(request)).then(unwrap) },
        note: function (request) { return Promise.resolve(service().note(request)).then(unwrap) },
      }
    }
    // ---------- 按会话存的计数（有界）——「不串台」就靠这张表 ----------
    /**
     * 2026-11-19 修：原来只有 `lastCounts` / `lastCountsSession` 两个模块级变量，而 `currentSession`
     * 只在**会话头部 chip 渲染时**被顺手赋值。新会话还没有助手消息 → 那枚 chip 根本没渲染 →
     * 三变量停在上一个会话上，「进行中」那行就把**别的会话**的计数画了出来（真机现象：
     * 新会话先空着，切到别的会话再切回来，底部突然出现那个会话的 `运行 2 · 完成 46`）。
     * 现在按会话 id 各存一份，画哪条会话的数字由宿主的会话表决定（见 `mainViewSession()`）。
     */
    /** normId → `{ counts, at }` */
    const countsBySession = new Map()
    /** 「进行中」那行归属哪个会话：会话头部工具行渲染时写入（`sessions` 服务拿不到时的兜底）。 */
    let markerSession = ''
    /** 在飞的取数：同一会话同一时刻只打一次 RPC。 */
    const inflight = new Map()
    /** 数字变了要让「进行中」那行重画（由 `installRunningChip()` 注册）。 */
    const countsListeners = new Set()
    // 上次的数字按会话存 localStorage：刷新页面时同步就能画出来（不用等 RPC），随后被真值覆盖。
    const CACHE_KEY = 'dsh.subagent-status.counts'
    function readCache(sessionId) {
      try {
        const all = JSON.parse((typeof window !== 'undefined' && window.localStorage.getItem(CACHE_KEY)) || '{}')
        const counts = all[normId(sessionId)]
        return counts && typeof counts === 'object' ? { sessionId: sessionId, counts: counts } : null
      } catch (error) { return null }
    }
    function writeCache(sessionId, counts) {
      try {
        if (typeof window === 'undefined' || !counts) return
        const all = JSON.parse(window.localStorage.getItem(CACHE_KEY) || '{}')
        all[normId(sessionId)] = counts
        window.localStorage.setItem(CACHE_KEY, JSON.stringify(all))
      } catch (error) { void error }
    }
    function normId(id) { return String(id || '').replace(/^session-/, '') }
    function sameSessionId(left, right) { return normId(left) === normId(right) }
    /** 记一次某会话的数字：内存小表 + localStorage，再把「进行中」那行叫醒重画。 */
    function rememberCounts(sessionId, counts) {
      const key = normId(sessionId)
      if (!key || !counts) return
      countsBySession.set(key, { counts: counts, at: Date.now() })
      if (countsBySession.size > COUNTS_LIMIT) {
        const oldest = countsBySession.keys().next()
        if (!oldest.done) countsBySession.delete(oldest.value)
      }
      writeCache(sessionId, counts)
      for (const listener of [...countsListeners]) {
        try { listener() } catch (error) { void error }
      }
    }
    /** 某会话已知的数字：内存表优先，没有就读 localStorage（刷新页面后的第一帧）。 */
    function knownCounts(sessionId) {
      const key = normId(sessionId)
      if (!key) return null
      const hit = countsBySession.get(key)
      if (hit) return hit
      const cached = readCache(sessionId)
      if (!cached || !cached.counts) return null
      const entry = { counts: cached.counts, at: 0 } // `at:0` = 来历不明，调用方会补取一次
      countsBySession.set(key, entry)
      return entry
    }
    /**
     * 主视图正在显示哪个会话：宿主会话表里 `retainedBy.mainView > 0` 的那一行。
     *
     * 这是 `restart-button` 认「人正在看的会话」的同一判据（那边用它填 `activeSessionId`，
     * `lib/client.js` 的 `currentSession()`），也就是**视图自己保留的引用计数**，
     * 不是我们猜的。同时挂着多个 mainView 会话（并排/分屏）→ `ambiguous`，调用方**不许猜**。
     */
    function mainViewSession(ctx) {
      try {
        const sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : null
        const list = sessions && sessions.list
        const snapshot = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null
        const rows = snapshot && snapshot.byId ? snapshot.byId : null
        if (!rows) return { id: '', ambiguous: false, available: false }
        const ids = []
        for (const row of Object.values(rows)) {
          if (!row || typeof row !== 'object') continue
          const retained = Number(row.retainedBy && row.retainedBy.mainView) || 0
          if (retained > 0 && typeof row.id === 'string' && row.id) ids.push(row.id)
        }
        if (ids.length === 1) return { id: ids[0], ambiguous: false, available: true }
        return { id: '', ambiguous: ids.length > 1, available: true }
      } catch (error) {
        return { id: '', ambiguous: false, available: false }
      }
    }
    /** 首帧用的近似值：总数与在跑数来自投影（随对话一起加载，同步可得），其余按已完成算。 */
    function probeCounts(probe) {
      const parts = String(probe || '').split(':')
      const total = Number(parts[0]) || 0
      const running = Number(parts[1]) || 0
      if (total < 1) return null
      return { running: running, idle: 0, finished: Math.max(0, total - running), lost: 0, unknown: 0, total: total }
    }
    function chipText(counts) {
      if (!counts) return ''
      return CHIP.filter(function (row) { return numberOf(counts[row[0]]) > 0 })
        .map(function (row) { return row[3] + ' ' + row[1] + ' ' + numberOf(counts[row[0]]) }).join(' · ')
    }
    /**
     * 进行中那一行（`div[data-chat-running]`「深度求索中，用时 …」）**没有槽位**，只能往 DOM 里补一段。
     *
     * 归属判断（2026-11-19 修）：那一行属于**主视图正在显示的那个会话**，由宿主的会话表给出
     * （`mainViewSession()`）；判不出来（没有 sessions 服务 / 同时挂着多个）就**什么都不画**——
     * 宁可空着，也不许把别的会话的数字搬过来。
     *
     * @param {{ ctx: object, refresh: (sessionId: string) => void }} deps
     */
    function installRunningChip(deps) {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return function () {}
      // 不插节点：那颗节点会被宿主每秒重建的子节点冲掉（于是每秒闪）。
      // 改成给"用时 …"所在的行内容器打一个属性，再用 CSS ::after 把它画出来——React 不会动这个属性。
      const ATTR = 'data-subagent-status'
      let timer = null
      const style = document.createElement('style')
      style.textContent = '[' + ATTR + ']::after{content:attr(' + ATTR + ');margin-left:8px;font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;}'
      document.head.appendChild(style)
      const clear = function () { for (const node of document.querySelectorAll('[' + ATTR + ']')) node.removeAttribute(ATTR) }
      /** 这一帧该画哪条会话：主视图会话优先；**会话表读得到但没有主视图会话（切换中的一瞬间）一律不画**——
       *  那一下探针里可能还是上一条会话，退回去就会闪一下别人的数字。只有整张表都读不到时才退回探针。 */
      const visibleSession = function () {
        const main = mainViewSession(deps && deps.ctx)
        if (main.ambiguous) return ''
        if (main.id) return main.id
        return main.available ? '' : markerSession
      }
      const scan = function () {
        const rows = document.querySelectorAll('div[data-chat-running]')
        if (rows.length === 0) { clear(); return }
        const sessionId = visibleSession()
        if (!sessionId) { clear(); return }
        const known = knownCounts(sessionId)
        // 没数 / 太旧 → 补取一次（同一会话在飞时不重复打，回来会自己重画）。
        if (!known || Date.now() - known.at >= RUNNING_REFRESH_MS) {
          if (deps && typeof deps.refresh === 'function') deps.refresh(sessionId)
        }
        const text = known ? chipText(known.counts) : ''
        if (!text) { clear(); return }
        for (const row of rows) {
          let holder = null
          const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
          let node = walker.nextNode()
          while (node) { if (node.data.indexOf('用时') >= 0) { holder = node.parentNode; break } node = walker.nextNode() }
          if (holder === null) continue
          if (holder.getAttribute(ATTR) !== ' ' + text) holder.setAttribute(ATTR, ' ' + text)
        }
      }
      const schedule = function () { if (timer !== null) return; timer = setTimeout(function () { timer = null; scan() }, 250) }
      const observer = new MutationObserver(schedule)
      observer.observe(document.body, { childList: true, subtree: true, characterData: true })
      countsListeners.add(schedule)
      schedule()
      return function () {
        observer.disconnect()
        countsListeners.delete(schedule)
        if (timer !== null) clearTimeout(timer)
        clear()
        style.remove()
      }
    }
    /** 会话头部工具行那枚"只记不画"的探针：它在新会话里也会渲染（见 `MARKER_SLOT`）。 */
    function makeSessionMarker() {
      return function SubagentStatusSessionMarker(props) {
        markerSession = props && props.sessionId ? String(props.sessionId) : ''
        return null
      }
    }
    /** 按会话取一次数字（「进行中」那行与头部 chip 共用同一条取数路径）。 */
    function makeCountsFetcher(holder, panel) {
      return function refreshCounts(sessionId) {
        const key = normId(sessionId)
        if (!key || !panel.available() || inflight.has(key)) return
        inflight.set(key, true)
        panel.summary({ sessionId: sessionId }).then(function (value) {
          inflight.delete(key)
          if (value && value.counts) rememberCounts(sessionId, value.counts)
          for (const listener of [...countsListeners]) { try { listener() } catch (error) { void error } }
        }).catch(function (error) {
          inflight.delete(key)
          // 每会话只打一次：读不到就不画，但要留痕，别再"静默消失"。
          if (!holder.warnedSummary.has(sessionId)) { holder.warnedSummary.add(sessionId); console.warn(`[subagent-status] summary 取数失败 ${sessionId} ${messageOf(error)}`) }
        })
      }
    }

    // ---------- 会话头部那一行里的第二枚 chip ----------
    /**
     * 会话头部第二枚 chip：把宿主的「19 个子智能体」按状态拆开（`运行 2 · 空闲 1 · 完成 14`）。
     *
     * 数据来自宿主半边的 `summary({ sessionId })`（与 `src/panel.js` 的 `descriptor('summary')` 一一对应）。
     * 取数克制：换会话 / 命名空间刚到 → 立刻取一次；同一会话里投影变了 → 去抖 800ms 再取。
     * 读不到、读失败、总数为 0、子会话 → 什么都不画（**头部不放错误条**）；旧结果绝不覆盖新结果。
     */
    function makeHeaderChip(holder, panel) {
      return function SubagentStatusChip(props) {
        const sessionId = props && props.sessionId ? String(props.sessionId) : ''
        const useSessions = props && typeof props.useSessions === 'function' ? props.useSessions : null
        // 一个选择器给出两件事：这条会话是不是子会话（是就不画，与宿主 subagent-catalog 同判据），
        // 以及"投影变了没有"的信号。只返回字符串：每次渲染造新对象会被判成"变了"，自己把自己渲染死。
        const probe = useSessions ? useSessions(function (store) {
          const entry = store && store.byId && store.byId[sessionId]
          if (!entry) return ''
          if (entry.origin === 'subagent') return 'child'
          const snapshot = store.projectionsBySession && store.projectionsBySession[sessionId]
          const catalog = snapshot && snapshot.values && snapshot.values.subagentCatalog
          return Array.isArray(catalog) ? JSON.stringify(catalog) : ''
        }) : ''
        const [data, setData] = React.useState(function () { return readCache(sessionId) })
        const [ready, setReady] = React.useState(panel.available())
        const seq = React.useRef(0)
        const seen = React.useRef('')
        const first = React.useRef(true)
        // 命名空间可能晚到；到了要自己醒过来，否则 chip 永远不出现。
        React.useEffect(function () { return panel.subscribe(function () { setReady(panel.available()) }) }, [])
        /** 取一次；`seq` 保证只有**最后一次**请求的结果能落到界面上（旧的直接丢）。 */
        function refresh() {
          if (!panel.available()) return
          const mine = ++seq.current
          panel.summary({ sessionId: sessionId }).then(function (value) {
            try { void panel.note({ event: 'dbg', sessionId: sessionId, detail: typeof value + ' keys=' + Object.keys(value || {}).join('|') + ' total=' + (value && value.counts ? value.counts.total : 'none') }).catch(function () {}) } catch (error) { void error }
            // 进的是**这条会话**自己那格（`rememberCounts`），「进行中」那行也从同一张表取数。
            if (value && value.counts) rememberCounts(sessionId, value.counts)
            if (seq.current === mine) setData(value && value.counts && value.counts.total > 0 ? { sessionId: sessionId, counts: value.counts } : null)
          }).catch(function (error) {
            if (!holder.warnedSummary.has(sessionId)) { holder.warnedSummary.add(sessionId); console.warn(`[subagent-status] summary 取数失败 ${sessionId} ${messageOf(error)}`) } // 每会话只打一次：chip 读不到就不画，但要留痕，别再"静默消失"
            if (seq.current === mine) setData(null)
          })
        }
        React.useEffect(function () {
          if (!sessionId || !ready || probe === 'child') return undefined
          const key = sessionId + '\n' + probe
          if (seen.current === key) return undefined
          const sameSession = seen.current.indexOf(sessionId + '\n') === 0
          seen.current = key
          if (!sameSession) { setData(readCache(sessionId)); refresh(); return undefined }
          // 首次（seen 还是空）立刻取，避免"先画兜底、再换成真数"的两次渲染；后续变化才去抖。
          const delay = first.current ? 0 : HEADER_DEBOUNCE_MS
          first.current = false
          const timer = setTimeout(refresh, delay)
          return function () { clearTimeout(timer) }
        }, [sessionId, probe, ready])
        const usable = data && sameSessionId(data.sessionId, sessionId)
        const counts = usable ? data.counts : probeCounts(probe)
        const total = counts ? numberOf(counts.total) : 0
        if (probe === 'child') return null
        if (!counts) return null
        if (total < 1) return null
        // 与"进行中"那行同一套圆形彩色灯（🔵 运行 · ⚪ 空闲 · 🟢 完成 …），不再用 8px 小圆点。
        const shown = CHIP.filter(function (row) { return numberOf(counts[row[0]]) > 0 })
        return h('span', {
          'data-role': 'subagent-status-chip',
          title: shown.map(function (row) { return STATE_TEXT[row[0]] + ' ' + numberOf(counts[row[0]]) }).join(' / '),
          style: Object.assign({}, S.chip, { order: 9999 }),
        }, chipText(counts))
      }
    }
    // ---------- 插件主体 ----------
    const inject = ['slots', 'remote']
    function apply(ctx) {
      const holder = { service: null, note: null, listeners: new Set(), warnedSummary: new Set() }
      const panel = makePanel(holder)
      const HeaderChip = makeHeaderChip(holder, panel)
      const SessionMarker = makeSessionMarker()
      const refreshCounts = makeCountsFetcher(holder, panel)
      ctx.effect(function () { try { return installRunningChip({ ctx: ctx, refresh: refreshCounts }) } catch (error) { void error; return function () {} } }, 'subagent-status: running row')
      // ① 提交本插件的 Host-for-Client 描述符。$mount 是异步的，卸载可能先到，这里自己处理竞态
      //    （与 residue / sentinel / git-backup 同款）。
      ctx.effect(function () {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async function () {
          try {
            mounted = await ctx.remote.$mount(REMOTE)
          } catch (error) {
            holder.note = messageOf(error)
            console.error('[subagent-status] remote.$mount 失败（宿主半边可能还没注册 typert invocations）：', error)
          }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return function () {
          unloaded = true
          if (!pending) void (mounted && mounted())
        }
      }, 'subagent-status: remote contribution')
      // ② 等命名空间。没有它 chip 照常静默不画（读不到就不显示）。
      ctx.inject(['remote.' + NS], function (scope) {
        holder.service = scope.remote[NS]
        holder.note = null; try { if (holder.service && typeof holder.service.note === 'function') void holder.service.note({ event: 'apply' }).catch(function () {}) } catch (error) { void error }
        // 把早于命名空间挂载的 chip 推醒。
        for (const listener of [...holder.listeners]) listener()
        // 「进行中」那行也推一下：服务晚到时它可能正空着，得自己补画。
        for (const listener of [...countsListeners]) { try { listener() } catch (error) { void error } }
      })
      // ③ 会话头部那一行：**插一条**新的（id 用自家的），别复用 `subagent-catalog`——
      //    那是"替换"宿主的下拉。order 20 = 排在 message-feedback（10）之后；视觉上再靠 flex order 9999 排到最后。
      ctx.slots.inject(HEADER_SLOT, function () {
        return ctx.slots.register({
          name: HEADER_SLOT,
          id: 'subagent-status',
          order: 20,
          locale: NS,
        }, HeaderChip)
      })
      // ④ 会话头部**工具行**：只记不画（渲染 `null`）。为什么还要它：新会话还没有任何助手消息时
      //    上面那枚 chip 根本不存在，而那正是"串台"最容易发生的时刻；这枚探针在新会话里照常渲染，
      //    给「进行中」那行一个"当前是哪个会话"的兜底（主判据仍是 `mainViewSession()`）。
      ctx.slots.inject(MARKER_SLOT, function () {
        return ctx.slots.register({
          name: MARKER_SLOT,
          id: 'subagent-status-session',
          order: 13,
          locale: NS,
        }, SessionMarker)
      })
    }
    exports.apply = apply
    exports.inject = inject
    return exports
  },
})
