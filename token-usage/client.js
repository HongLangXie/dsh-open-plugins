/**
 * token-usage 客户端半边：会话头部那一行里的一个小控件。
 *
 * 形态：惰性 CJS 工厂，登记到 `window.__ModuleLoader__.load`；求值这个文件只登记工厂，无副作用。没有 ESM 语句、
 * 没有 JSX，一律 `React.createElement`。**只准 require 宿主冻结提供的那几个模块**（`DSH 插件规范:157`
 * 的原文：`react`、`react-dom`、`react/jsx-runtime`，以及 cordis）：别的模块在浏览器里取不到，写错会让
 * **整个应用起不来**（同文件第三节那次真机事故：有人把客户端的私有运行时当普通模块 require 了）。
 * 本文件用到的只有 `react` 与 `react-dom`——后者只为了 `createPortal`：浮层**必须**挂到 `document.body`，
 * 否则会被会话头部那一行的"裁剪并淡出"切成一条 0.5px 的边框线（2026-11-10 真机 bug）。显示什么：一行 chip = 本会话合计 +
 * 全局合计（K/M/B）。点一下展开浮层，里面两张按模型拆分的表（本会话 / 全部历史），列：模型、请求、输入、输出、缓存读。Esc 或点外面关掉。
 * 取数：typert 远程服务 `remote.tokenUsage.summary(sessionId, range)` 与 `refresh()`，与宿主 `index.js` 的
 * `panelInvocations()` 一一对应（summary 带 sessionId；refresh **零参**——网关按参数个数校验，零参方法
 * 多传一个实参也会被拒）。客户端收到的是网关加过信封的 `{ok,value}` / `{ok,error}`，所以先 `unwrap` 再读
 * 业务值。**失败一律静默**：不抛错、不弹窗、不刷控制台。宿主半边没就绪时退回自带会话投影 `tokenUsage`（只有会话合计、没有模型维度）；两边都没有就整条不渲染（不占位）。
 * 口径（与宿主 `src/summary.js` 定死的一致）：`total = input + output + cacheRead`，**不采用**
 * `usage.totalTokens`；`cacheWrite` 照实写但一般恒为 0，不进 total。`model` 是宿主的 `provider / model`
 * 分组键，原样显示。文案：**界面文案一律用本文件内置的中文 `T`**；`locale/*.json` 的 `tokenUsage` 组是给
 * 插件页 / 设置页元信息用的，**不参与这个 chip**。别再走 `ctx.locale.bind(NS)`：它拿到的是相对键空间，
 * 而这里的键是整键（`tokenUsage.xxx`），翻译永远命中不了，结果是英文界面也显示中文兜底。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-token-usage',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // 宿主基座提供；插件不打包、不装依赖。
    const React = require('react')
    // `react-dom` 只用来 `createPortal`：浮层必须挂到 `document.body`，理由见下面 `S.overlay` 的注释。
    // 它是否在宿主的 require 白名单里，本机有现成证据：`lib/client.js:9` 同样
    // `require('react-dom')`，而该插件此刻正占着 `shell.overlay` 槽（说明它的工厂确实求值成功）。
    const reactDom = require('react-dom')
    const h = React.createElement

    const NS = 'tokenUsage'
    const PKG = 'dsh-plugin-token-usage'

    /** 追加型 slot：会话头部那一行（list + session scope），props 有 sessionId / useSessions。 */
    const SLOT = 'conversation.session.header.actions'
    /** 宿主 subagent-catalog 占 order 10、job-list 占 20；插 12 紧跟其后。 */
    const ORDER = 12
    /** 轮询节奏；页面隐藏时跳过（见定时器那段）。 */
    const REFRESH_MS = 60000
    /** 等宽数字：主题里**没有**等宽 token，照 yuque/client.js 的写法直接列字体。 */
    const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    /** 列宽：第 0 列（模型）占剩余宽度，其余定宽右对齐。 */
    const COL_WIDTH = [null, 58, 62, 62, 62]
    /** 浮层宽度：宿主自己的 TurnUsagePanel 也是 420，且窄窗口靠 maxWidth 兜。夹取锚点时用同一个数。 */
    const PANEL_WIDTH = 420
    /** 「全部历史」按区间统计；键与顺序见 `T.range`，缺省近90天（不持久化，组件内 state）。 */
    const RANGE_KEYS = ['90d', 'lastMonth', 'thisMonth', '30d', '7d', 'today', 'yesterday']
    const RANGE_DEFAULT = '90d'

    // 界面文案（**内置中文，这个控件的唯一来源**；为什么不用 `locale/*.json` 见文件头）。
    const T = {
      title: 'Token 消耗', session: '本会话', global: '全部历史',
      model: '模型', requests: '请求', input: '输入',
      output: '输出', cacheRead: '缓存读', loading: '加载中…',
      empty: '暂无数据', refresh: '刷新',
      // 用 `{time}` 占位，靠 interpolate 填。
      updatedAt: '更新于 {time}',
      // 区间：键 → 中文标签（**顺序即按钮顺序**）；「全部历史」的标题与 chip 第二段都取它。
      range: { '90d': '近90天', lastMonth: '上月', thisMonth: '本月', '30d': '近30天', '7d': '近7天', today: '今天', yesterday: '昨天' },
      // `{range}` 占位：`全部历史（近90天）` 这种形态。
      globalRange: '全部历史（{range}）',
    }

    /** `{name}` 占位符替换（只给 `T.updatedAt` 用）。 */
    function interpolate(template, params) {
      if (!params) return template
      const pattern = /\{\{\s*(\w+)\s*\}\}|\{\s*(\w+)\s*\}/g
      return String(template).replace(pattern, function (whole, double, single) {
        const key = double ?? single
        const value = params[key]
        return value === undefined ? whole : String(value)
      })
    }

    /** 区间标签：宿主给了 `range.label`（且键对得上）就以它为准，否则回落内置标签表。 */
    function rangeLabel(data, key) {
      const host = data && data.range
      if (host && host.label && (!host.key || host.key === key)) return String(host.label)
      return T.range[key] || T.range[RANGE_DEFAULT]
    }

    // ---------- 数字 ----------
    /** 数字兜底：读不到的字段一律当 0，别让界面出现 NaN。 */
    function num(value) {
      const number = Number(value)
      return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0
    }
    /** 紧凑格式：>=1000 起用 K/M/B，保留 1 位小数（1.2K / 3.4M）。 */
    function fmtCompact(value) {
      const number = num(value)
      if (number >= 1e9) return (number / 1e9).toFixed(1) + 'B'
      if (number >= 1e6) return (number / 1e6).toFixed(1) + 'M'
      if (number >= 1e3) return (number / 1e3).toFixed(1) + 'K'
      return String(number)
    }
    /** 完整格式（悬停提示用）：千位分隔。 */
    function fmtFull(value) {
      return String(num(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }
    /**
     * 「合计」优先用宿主算好的 `total`（`src/summary.js` 的 `input + output + cacheRead`），
     * 没有就按同一口径自算。**不加 cacheWrite**（那一项恒为 0，口径里不进 total）。
     */
    function totalOf(bucket) {
      if (!bucket) return null
      if (Number.isFinite(Number(bucket.total))) return num(bucket.total)
      return num(bucket.input) + num(bucket.output) + num(bucket.cacheRead)
    }
    /** ISO 串 → `YYYY-MM-DD HH:mm`。 */
    function shortTime(iso) {
      return iso ? String(iso).slice(0, 16).replace('T', ' ') : ''
    }

    // ---------- 远程描述符（与宿主 index.js 的 panelInvocations() 一一对应） ----------
    /**
     * 客户端提交的 codec 必须是 **strict**，且必须有 `create()` 工厂、schema 由它返回。
     * 少写的症状：`$mount` 失败 → 整页只读降级，报 `result strict codec has no create() factory`
     * （git-backup 真机踩过）。线上传的就是普通 JSON，所以 `parse` 原样返回。
     */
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
      descriptors: Object.freeze([
        descriptor('summary', ['sessionId', 'range']),   // range 缺省 '90d'；**总是传两个实参**（网关按个数校验）
        descriptor('refresh', []),              // 零参：强制重扫（多传实参会被网关拒）
      ]),
    })

    /** 网关会包一层信封；旧宿主可能自己再包一层。循环剥，直到不是成功信封。 */
    function unwrap(result) {
      let value = result
      while (value && typeof value === 'object' && value.ok === true && 'value' in value) value = value.value
      if (value === null || value === undefined) throw new Error('host returned an empty response')
      if (typeof value === 'object' && value.ok === false) {
        const err = value.error
        throw new Error((err && (err.code || '?')) + '：' + ((err && err.message) || ''))
      }
      return value
    }

    // ---------- 形状归一（按 `src/summary.js` 的 buildSummary 输出） ----------
    /**
     * 取一组用量。字段名两套命名都认（`input` / `inputTokens`），缺的给 0；
     * 整组都不在时返回 null（界面据此显示空态，而不是假装 0）。`total` 只透传宿主的，别重算。
     */
    function pickTotals(bucket) {
      if (!bucket || typeof bucket !== 'object') return null
      const input = bucket.input === undefined ? bucket.inputTokens : bucket.input
      const output = bucket.output === undefined ? bucket.outputTokens : bucket.output
      const cacheRead = bucket.cacheRead === undefined ? bucket.cacheReadTokens : bucket.cacheRead
      const cacheWrite = bucket.cacheWrite === undefined ? bucket.cacheWriteTokens : bucket.cacheWrite
      if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return null
      const picked = {
        input: num(input), output: num(output), cacheRead: num(cacheRead), cacheWrite: num(cacheWrite),
      }
      if (Number.isFinite(Number(bucket.total))) picked.total = num(bucket.total)
      return picked
    }

    /** 模型明细；`model` 是宿主的 `provider / model` 分组键，原样显示，不再切分。 */
    function pickModels(list) {
      if (!Array.isArray(list)) return []
      return list.map(function (row) {
        const totals = pickTotals(row) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
        const label = row && (row.model === undefined ? row.name : row.model)
        return {
          model: typeof label === 'string' && label ? label : '—',
          requests: num(row && (row.requests === undefined ? row.messages : row.requests)),
          input: totals.input, output: totals.output, cacheRead: totals.cacheRead,
        }
      })
    }

    /** 把宿主的裸值摊平成界面要的两份 `{ requests, total, models }`；认不出来就 null。 */
    function normalize(data) {
      if (!data || typeof data !== 'object') return null
      const rawSession = data.session && typeof data.session === 'object' ? data.session : null
      const rawGlobal = data.global && typeof data.global === 'object' ? data.global : null
      const session = rawSession ? {
        requests: num(rawSession.requests === undefined ? rawSession.messages : rawSession.requests),
        total: pickTotals(rawSession.total) || pickTotals(rawSession),
        models: pickModels(rawSession.models),
      } : null
      const global = rawGlobal ? {
        requests: num(rawGlobal.requests === undefined ? rawGlobal.messages : rawGlobal.requests),
        sessions: num(rawGlobal.sessions),
        total: pickTotals(rawGlobal.total) || pickTotals(rawGlobal),
        models: pickModels(rawGlobal.models),
      } : null
      if (!session && !global) return null
      return {
        generatedAt: data.generatedAt || null,
        // 区间回执（旧宿主没有这个字段 → null，界面回落内置标签表）。
        range: data.range && typeof data.range === 'object' ? data.range : null,
        stale: data.stale === true,
        session: session,
        global: global,
      }
    }

    /** 宿主自带的会话投影（dsh-token-meter 的 `tokenUsage`）。只在远程服务不可用时兜底。 */
    function normalizeProjection(text) {
      if (!text) return null
      let value = null
      try {
        value = JSON.parse(text)
      } catch (error) {
        return null
      }
      if (!value || typeof value !== 'object') return null
      const total = pickTotals({
        input: value.uncachedInputTokens, output: value.outputTokens,
        cacheRead: value.cacheReadTokens, cacheWrite: value.cacheWriteTokens,
      })
      return total ? { requests: null, total: total, models: [] } : null
    }

    // ---------- 面板层：组件只跟这一层说话 ----------
    function makePanel(holder) {
      function service() {
        if (!holder.service) throw new Error('remote.' + NS + ' 还没就绪')
        return holder.service
      }
      /** 包一层 Promise：服务缺失时是**拒绝**而不是同步抛出，免得在 React 里直接炸掉整页。 */
      function call(invoke) {
        return Promise.resolve().then(function () { return invoke(service()) }).then(unwrap)
      }
      return {
        available: function () { return Boolean(holder.service) },
        /** 重渲染钩子：命名空间可能晚于组件挂载才到；没有它，界面会永远停在"没有数据"。 */
        subscribe: function (listener) {
          holder.listeners.add(listener)
          return function () { holder.listeners.delete(listener) }
        },
        /** 两个实参**总是都给**：sessionId 与 range（网关按参数个数校验）。 */
        summary: function (sessionId, range) {
          return call(function (svc) { return svc.summary(sessionId === null ? null : String(sessionId), range) })
        },
        /** 让宿主重扫一遍（**零实参**！多传一个都会被网关拒）。 */
        refresh: function () {
          return call(function (svc) { return svc.refresh() })
        },
      }
    }

    // ---------- 样式（只用主题 token；light/dark 自动跟随） ----------
    const LABEL_PRIMARY = 'var(--dsw-alias-label-primary, inherit)'
    const LABEL_TERTIARY = 'var(--dsw-alias-label-tertiary, inherit)'
    const BORDER_L2 = 'var(--dsw-alias-border-l2, rgba(127,127,127,.4))'
    const S = {
      root: { position: 'relative', display: 'inline-flex', alignItems: 'center' },
      chip: {
        display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap', cursor: 'pointer',
        font: 'inherit', fontSize: 12, padding: '1px 6px', background: 'transparent', color: 'inherit',
        borderRadius: 'var(--dsw-radius-md, 6px)', border: '0.5px solid transparent',
      },
      chipScope: { color: LABEL_TERTIARY },
      chipNum: { fontFamily: MONO, fontVariantNumeric: 'tabular-nums', color: LABEL_PRIMARY },
      sep: { color: LABEL_TERTIARY },
      // fixed 定位 + 自己算锚点 + **portal 到 body**。三者缺一不可，别再退回"只改 z-index"：
      // 宿主给 `conversation.session.header.actions` 写的契约原文是
      // 「overflow is clipped and faded before the utilities, so overlays must portal」——
      // 那一行会把溢出裁剪并做淡出（mask），留在里面的 fixed 子元素照样被切。
      // 真机症状（2026-11-10 使用者反馈）：浮层只剩一条 0.5px 灰线，就是这里的 border 露在外面。
      // zIndex 取 500：与 `` 的 `.dshRestartNotices` 同档（它在 2026-11-04 被
      // 明确从 1050 降到 500，因为压住了 DSH 的设置弹窗）。浮层该在正文之上、弹窗之下。
      overlay: {
        position: 'fixed', zIndex: 500, pointerEvents: 'auto', textAlign: 'left',
        width: PANEL_WIDTH, maxWidth: 'calc(100vw - 16px)', maxHeight: '70vh', overflow: 'auto',
        padding: '10px 12px', fontSize: 12, lineHeight: 1.5,
        borderRadius: 'var(--dsw-radius-md, 8px)', border: '0.5px solid ' + BORDER_L2,
        background: 'var(--dsw-alias-bg-overlay, rgba(30,30,32,.98))', color: LABEL_PRIMARY,
        // 阴影也走主题 token（`--dsw-elevation-prominent` 在宿主 CSS 里 27 处），别硬编码深色阴影。
        boxShadow: 'var(--dsw-elevation-prominent, 0 6px 24px rgba(0,0,0,.28))',
      },
      overlayTitle: { fontWeight: 600, marginBottom: 8 },
      section: { marginBottom: 10 },
      sectionHead: { fontWeight: 600, marginBottom: 4 },
      headRow: {
        display: 'flex', gap: 6, alignItems: 'baseline', padding: '0 0 3px', fontSize: 11,
        color: LABEL_TERTIARY, borderBottom: '0.5px solid ' + BORDER_L2,
      },
      row: { display: 'flex', gap: 6, alignItems: 'baseline', padding: '2px 0' },
      cell: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      empty: { color: LABEL_TERTIARY, padding: '3px 0' },
      footer: {
        display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, paddingTop: 6,
        borderTop: '0.5px solid ' + BORDER_L2,
      },
      meta: { color: LABEL_TERTIARY, fontSize: 11, marginRight: 'auto' },
      rangeRow: { display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 8 },
      rangeBtn: {
        font: 'inherit', fontSize: 11, padding: '1px 6px', cursor: 'pointer', color: LABEL_TERTIARY,
        background: 'transparent', borderRadius: 'var(--dsw-radius-md, 6px)', border: '0.5px solid transparent',
      },
      rangeBtnActive: {
        // token 名必须是 `--dsw-alias-bg-layer-2`（主题里真实存在的那个）；写 `bg-l2` 会永远走兜底，
        // 日夜两套主题都不生效（2026-11-10 一并修掉）。
        color: LABEL_PRIMARY, background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.18))',
        border: '0.5px solid ' + BORDER_L2,
      },
      btn: {
        font: 'inherit', fontSize: 11, padding: '2px 8px', cursor: 'pointer', color: 'inherit',
        background: 'transparent', borderRadius: 'var(--dsw-radius-md, 6px)',
        border: '0.5px solid ' + BORDER_L2,
      },
    }

    // ---------- 组件 ----------
    function makeChip(holder) {
      const panel = makePanel(holder)

      return function TokenUsageChip(props) {
        const sessionId = props && props.sessionId ? String(props.sessionId) : ''
        const useSessions = props && typeof props.useSessions === 'function' ? props.useSessions : null

        // 选择器**只返回字符串**：每次渲染造新对象会被判成"变了"，自己把自己渲染死（subagent-status 实测）。
        const projectionText = useSessions ? useSessions(function (store) {
          const snapshot = store && store.projectionsBySession && store.projectionsBySession[sessionId]
          const usage = snapshot && snapshot.values && snapshot.values.tokenUsage
          return usage ? JSON.stringify(usage) : ''
        }) : ''

        const [data, setData] = React.useState(null)
        const [failed, setFailed] = React.useState(false)
        const [ready, setReady] = React.useState(panel.available())
        const [open, setOpen] = React.useState(false)
        const [anchor, setAnchor] = React.useState(null)
        const [range, setRange] = React.useState(RANGE_DEFAULT)
        const [, setTick] = React.useState(0)
        const seq = React.useRef(0)
        const readRef = React.useRef(function () {})
        const rootRef = React.useRef(null)
        const chipRef = React.useRef(null)
        // 浮层 portal 到 body 之后就不再是 rootRef 的子孙，必须单独留一个 ref，
        // 否则"点外面关"会把点浮层内部也当成点外面（一点就自己关掉）。
        const panelRef = React.useRef(null)
        const rangeRef = React.useRef(RANGE_DEFAULT)

        /**
         * 取一次数。失败**什么都不做**：留给上一份好数据或投影兜底，不打印、不弹窗、不改 UI。
         * `seq` 保证只有最后一次请求的结果能落到界面上。
         */
        function read() {
          if (!panel.available()) return
          const mine = ++seq.current
          panel.summary(sessionId, rangeRef.current).then(function (value) {
            if (seq.current !== mine) return
            setData(normalize(value))
            setFailed(false)
          }).catch(function () {
            if (seq.current === mine) setFailed(true)
          })
        }
        readRef.current = read

        /** 切换区间：先写 ref（read 立刻用新值）→ setState（按钮高亮）→ 马上重取一次。 */
        function pickRange(next) {
          if (next === rangeRef.current) return
          rangeRef.current = next
          setRange(next)
          readRef.current()
        }

        /** 「刷新」：先让宿主重扫（可能几秒），再取一次。两条失败路径都静默。 */
        function forceRefresh() {
          panel.refresh().catch(function () {}).then(function () { readRef.current() })
        }

        // 命名空间晚到时把自己推醒；换会话 → 清掉旧会话的数字（否则会拿上一次的数冒充本会话）。
        React.useEffect(function () {
          return panel.subscribe(function () {
            setReady(panel.available())
            setTick(function (tick) { return tick + 1 })
          })
        }, [])
        React.useEffect(function () {
          setData(null)
          setFailed(false)
          readRef.current()
        }, [sessionId, ready])

        // 60 秒一次；页面隐藏时不轮询，回到可见立刻补一次。
        React.useEffect(function () {
          const timer = setInterval(function () {
            if (typeof document !== 'undefined' && document.hidden) return
            readRef.current()
          }, REFRESH_MS)
          function onVisible() {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible') readRef.current()
          }
          document.addEventListener('visibilitychange', onVisible)
          return function () {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', onVisible)
          }
        }, [sessionId, ready])

        // Esc 关 + 点外面关（捕获阶段，免得被别的层吃掉）。
        React.useEffect(function () {
          if (!open) return undefined
          function onKey(event) { if (event.key === 'Escape') setOpen(false) }
          function onDown(event) {
            const root = rootRef.current
            // 变量名别叫 `panel`：同级的 `makePanel()` 返回值就叫 `panel`，遮蔽它会让上面的调用落进 TDZ。
            const panelDom = panelRef.current
            if (root && root.contains(event.target)) return
            if (panelDom && panelDom.contains(event.target)) return
            setOpen(false)
          }
          document.addEventListener('keydown', onKey)
          document.addEventListener('mousedown', onDown, true)
          return function () {
            document.removeEventListener('keydown', onKey)
            document.removeEventListener('mousedown', onDown, true)
          }
        }, [open])

        /**
         * 量 chip 的位置，换算成浮层的视口坐标（`S.overlay` 是 fixed）。
         * `right` 要夹取：浮层宽 `PANEL_WIDTH`，窄窗口下不夹会从左边溢出去。
         */
        function measure() {
          const node = chipRef.current
          if (node && typeof node.getBoundingClientRect === 'function') {
            const rect = node.getBoundingClientRect()
            const viewport = (typeof window !== 'undefined' && window.innerWidth) || 1024
            const right = Math.max(8, Math.round(viewport - rect.right))
            setAnchor({
              top: Math.round(rect.bottom + 6),
              right: Math.min(right, Math.max(8, viewport - PANEL_WIDTH - 16)),
            })
            return
          }
          setAnchor({ top: 40, right: 8 })
        }

        function toggle() {
          if (open) { setOpen(false); return }
          measure()
          setOpen(true)
        }

        // 浮层已经 portal 到 body，不会跟着 chip 走：窗口尺寸变了要重新量一次。
        // 测试里的假 `window` 只有 `__ModuleLoader__`、没有 addEventListener → 先守再挂。
        React.useEffect(function () {
          if (!open) return undefined
          if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
          function onResize() { measure() }
          window.addEventListener('resize', onResize)
          return function () { window.removeEventListener('resize', onResize) }
        }, [open])

        // ---------- 归一后的数据 ----------
        const projection = normalizeProjection(projectionText)
        const session = data ? data.session : null
        const global = data ? data.global : null
        const sessionTotal = session ? session.total : (projection ? projection.total : null)
        const globalTotal = global ? global.total : null
        const loading = panel.available() && !data
        const usable = Boolean(session || global || projection)

        // 什么都没有（远程没就绪 + 没投影，或远程一路失败）：整条不渲染，不占位。
        if (!usable && (failed || !panel.available())) return null

        // ---------- chip ----------
        function breakdown(bucket) {
          return T.input + ' ' + fmtFull(bucket.input)
            + ' · ' + T.output + ' ' + fmtFull(bucket.output)
            + ' · ' + T.cacheRead + ' ' + fmtFull(bucket.cacheRead)
        }
        const chipPieces = [
          h('span', { key: 's-label', style: S.chipScope }, T.session),
          h('span', { key: 's-value', style: S.chipNum }, sessionTotal ? fmtCompact(totalOf(sessionTotal)) : '…'),
        ]
        // 投影兜底时全局永远拿不到；只有真能拿到（或还在等）才画全局，免得挂一个永远 "…"。
        if (globalTotal || (panel.available() && !failed)) {
          chipPieces.push(h('span', { key: 'sep', style: S.sep }, '·'),
            h('span', { key: 'g-label', style: S.chipScope }, rangeLabel(data, range)),
            h('span', { key: 'g-value', style: S.chipNum },
              globalTotal ? fmtCompact(totalOf(globalTotal)) : '…'))
        }
        const tipLines = [T.title]
        if (sessionTotal) tipLines.push(T.session + '：' + breakdown(sessionTotal))
        if (globalTotal) tipLines.push(T.global + '（' + rangeLabel(data, range) + '）：' + breakdown(globalTotal))

        // ---------- 浮层里的两张表 ----------
        function rowNode(key, values, header) {
          return h('div', { key: key, style: header ? S.headRow : S.row },
            values.map(function (value, index) {
              const cell = value && typeof value === 'object' ? value : { text: value }
              const width = COL_WIDTH[index]
              return h('div', {
                key: 'c' + index, title: cell.title,
                style: Object.assign({}, S.cell, width === null
                  ? { flex: '1 1 auto', textAlign: 'left' }
                  : {
                    flex: '0 0 ' + width + 'px', textAlign: 'right',
                    fontFamily: header ? 'inherit' : MONO, fontVariantNumeric: 'tabular-nums',
                  }),
              }, cell.text)
            }))
        }
        function dataRow(key, row) {
          return rowNode(key, [
            { text: row.model },
            { text: fmtFull(row.requests), title: fmtFull(row.requests) },
            { text: fmtCompact(row.input), title: fmtFull(row.input) + ' ' + T.input },
            { text: fmtCompact(row.output), title: fmtFull(row.output) + ' ' + T.output },
            { text: fmtCompact(row.cacheRead), title: fmtFull(row.cacheRead) + ' ' + T.cacheRead },
          ], false)
        }
        function tableNode(key, heading, rows) {
          const header = rowNode(key + '-head', [
            T.model, T.requests, T.input,
            T.output, T.cacheRead,
          ], true)
          const body = rows.length
            ? rows.map(function (row, index) { return dataRow(key + '-' + index, row) })
            : h('div', { key: key + '-empty', style: S.empty },
              loading ? T.loading : T.empty)
          return h('div', { key: key, style: S.section },
            h('div', { style: S.sectionHead }, heading), header, body)
        }

        const rangeLabelText = rangeLabel(data, range)
        const rangeRow = h('div', { key: 'ranges', style: S.rangeRow, 'data-role': 'token-usage-ranges' },
          RANGE_KEYS.map(function (key) {
            return h('button', {
              key: key, type: 'button', 'data-range': key, 'aria-pressed': key === range ? 'true' : 'false',
              style: key === range ? Object.assign({}, S.rangeBtn, S.rangeBtnActive) : S.rangeBtn,
              onClick: function () { pickRange(key) },
            }, T.range[key])
          }))

        // 注意变量名：`panel` 在上面的 `makeChip` 里已经是"面板服务层"（makePanel 的返回值），
        // 这里叫 `panelNode`，别遮蔽它。
        const panelNode = open ? h('div', {
          key: 'overlay', ref: panelRef, role: 'dialog', 'aria-label': T.title,
          'data-role': 'token-usage-panel',
          style: Object.assign({}, S.overlay, {
            top: (anchor && anchor.top) || 40, right: (anchor && anchor.right) || 8,
          }),
        }, [
          h('div', { key: 'title', style: S.overlayTitle }, T.title),
          rangeRow,
          tableNode('session', T.session, (session && session.models) || []),
          tableNode('global', interpolate(T.globalRange, { range: rangeLabelText }), (global && global.models) || []),
          h('div', { key: 'footer', style: S.footer }, [
            h('span', { key: 'meta', style: S.meta }, interpolate(T.updatedAt, {
              time: data && data.generatedAt ? shortTime(data.generatedAt) : '—',
            })),
            h('button', { key: 'refresh', type: 'button', style: S.btn, onClick: forceRefresh },
              T.refresh),
          ]),
        ]) : null
        // **必须 portal 到 document.body**：`conversation.session.header.actions` 会把溢出裁剪并淡出，
        // 留在那一行 DOM 树里的浮层（哪怕 position:fixed）会被切成一条边框线。见 `S.overlay` 注释。
        // 没有 body（测试环境的假 document）就退回原地渲染——宁可位置不完美，也不要整条 chip 崩掉。
        const overlay = panelNode && typeof document !== 'undefined' && document.body
          ? reactDom.createPortal(panelNode, document.body)
          : panelNode

        return h('span', { ref: rootRef, style: S.root, 'data-role': 'token-usage-chip' }, [
          h('button', {
            key: 'chip', ref: chipRef, type: 'button', style: S.chip, title: tipLines.join('\n'),
            'aria-haspopup': 'dialog', 'aria-expanded': open ? 'true' : 'false', onClick: toggle,
          }, chipPieces),
          overlay,
        ])
      }
    }

    // ---------- 插件体 ----------
    // `remote` 必须列上：下面要用 `ctx.remote.$mount`，没 inject 声明的服务不保证存在。`locale` 保留：
    // `locale/*.json` 的 `tokenUsage` 组由它装载，给插件页 / 设置页元信息用；这个 chip 的文案不走它（走内置 `T`，见文件头）。
    const inject = ['slots', 'locale', 'remote']

    function apply(ctx) {
      const holder = { service: null, note: null, listeners: new Set() }
      const Chip = makeChip(holder)

      // ① 提交本插件自己的 Host-for-Client 描述符。$mount 是异步的、卸载可能先到，竞态自己兜。
      //    $mount 失败只记一句，界面继续走"投影兜底 / 不渲染"的降级路径。
      ctx.effect(function () {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async function () {
          try {
            mounted = await ctx.remote.$mount(REMOTE)
          } catch (error) {
            holder.note = String((error && error.message) || error)
            console.error('[token-usage] remote.$mount 失败（宿主半边可能还没注册 typert invocations）：', error)
          }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return function () {
          unloaded = true
          if (!pending) void (mounted && mounted())
        }
      }, 'token-usage: remote contribution')

      // ② 等命名空间就绪。服务不来就一直空着 —— 组件走降级，页面照常出现。
      ctx.inject(['remote.' + NS], function (scope) {
        holder.service = scope.remote[NS]
        holder.note = null
        for (const listener of [...holder.listeners]) listener()
      })

      // ③ 会话头部那一行插一条（id 用自家的，别去遮蔽宿主的 subagent-catalog）。
      ctx.slots.inject(SLOT, function () {
        return ctx.slots.register({
          name: SLOT,
          id: 'token-usage',
          order: ORDER,
          locale: NS,
        }, Chip)
      })
    }

    exports.apply = apply
    exports.inject = inject
    return exports
  },
})