/**
 * settings-groups 客户端半边 —— **把设置左栏那一大片设置页按三类分组显示**。
 *
 * 做法：**不替换任何人的设置页，只改左栏的呈现**（`nav > div.navList > button.navCell`）：
 * ① `ctx.slots.entries()` 取页 id 序（与外壳同源）；② 按下标把按钮对应到页；③ `pluginManager` 给类别；
 * ④ 只写 `style.order` 改视觉顺序 + 插不可点的分组标题；⑤ 点标题 = 给该类按钮 `display:none`。
 * **任何一步失败就原样不动。** 细节见 设计文档。惰性 CJS 工厂，只许 `require('react')`。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-settings-groups',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // ---------- 契约（必须与 src/panel.js 的 PANEL_* 一字不差） ----------
    const PKG = 'dsh-plugin-settings-groups'
    const NS = 'settingsGroups'
    const SECTION = 'settings.section'
    const ID = 'settings-groups'
    const ORDER = 290
    const TYPE_SYMBOL = PKG + '#json'

    /** localStorage 键。开关用 `.v2`：早期那版按钮容易被误点成关闭且会持久化，换键把那次误点作废。 */
    const LS_ENABLED = 'settings-groups.enabled.v2'
    const LS_COLLAPSED = 'settings-groups.collapsed'

    /** 四类，顺序即显示顺序（未识别只在真有时出现）。 */
    const GROUPS = [
      { kind: 'official', title: '官方', hint: 'DSH 自带的设置页' },
      { kind: 'own', title: '我的插件', hint: '本项目写的、用 link: 装进来的' },
      { kind: 'thirdparty', title: '开源插件', hint: '从 npm / git / tarball 装的' },
      { kind: 'unknown', title: '未识别', hint: '没能在已装插件里对上号' },
    ]
    const T = {
      nav: '设置分类',
      title: '设置分类',
      intro: '左栏的设置页已按「官方 / 我的插件 / 开源插件」分组。分组只影响显示顺序与折叠，点进去还是各插件原来的设置页。',
      on: '启用分组',
      off: '关闭分组（恢复宿主原生顺序）',
      expand: '全部展开',
      collapse: '全部收起',
      refresh: '重新分类',
      loading: '正在读取插件清单…',
      none: '（无）',
      disabled: '分组已关闭：左栏是宿主原生顺序。',
      noSlots: '取不到设置页清单（槽位账本与导航 DOM 都没读到），所以暂时不分组。',
      noRemote: '拿不到分类数据（宿主半月没就绪），所以暂时不分组。',
      readonly: '只读：本页不读写任何设置值，只切换左栏的显示分组。',
      bundled: '共 {count} 个设置页',
    }

    const BORDER = '1px solid rgba(127,127,127,0.28)'
    const S = {
      wrap: { padding: '4px 2px', font: '13px/1.6 system-ui, "Microsoft YaHei", sans-serif', color: 'var(--dsw-alias-label-primary)' },
      title: { fontSize: '15px', fontWeight: 600, margin: '2px 0 6px' },
      intro: { margin: '0 0 10px', color: 'var(--dsw-alias-label-secondary)' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', margin: '8px 0' },
      btn: { padding: '4px 12px', borderRadius: '6px', border: BORDER, background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      banner: { padding: '7px 10px', borderRadius: '6px', margin: '0 0 10px', whiteSpace: 'pre-wrap', border: BORDER, background: 'var(--dsw-alias-bg-secondary)' },
      muted: { color: 'var(--dsw-alias-label-tertiary)' },
      group: { display: 'flex', alignItems: 'baseline', gap: '8px', padding: '6px 2px', borderBottom: '1px solid rgba(127,127,127,0.14)' },
      count: { marginLeft: 'auto', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
    }

    // ---------- 远程：分类数据 ----------
    /** 客户端 codec 必须是 strict：`{ mode:'strict', typeSymbol, create }`。少 `create` 会让 `$mount` 直接失败，症状只是「拿不到数据」。 */
    function strictCodec(typeSymbol) {
      return Object.freeze({ mode: 'strict', typeSymbol, create: () => Object.freeze({ parse: (value) => value }) })
    }
    function descriptor(method, parameters) {
      return Object.freeze({
        id: PKG + '#' + NS + '/' + method,
        service: NS,
        namespace: NS,
        method,
        invocation: Object.freeze({ kind: 'direct' }),
        parameters: Object.freeze(parameters.map((name) => Object.freeze({
          name, wire: name, source: 'json', codec: strictCodec(TYPE_SYMBOL),
        }))),
        result: strictCodec(TYPE_SYMBOL),
      })
    }
    const REMOTE = Object.freeze({ package: PKG, descriptors: Object.freeze([descriptor('list', ['request'])]) })

    /** 解信封：网关可能再包一层，也可能以 JSON 字符串送达（真机踩过，只剥一层会炸）。 */
    function unwrap(result) {
      let current = result
      for (let depth = 0; depth < 4; depth += 1) {
        if (typeof current === 'string') {
          try { current = JSON.parse(current) } catch { throw new Error('bad-payload：宿主返回的不是 JSON') }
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

    // ---------- 数据源：账本 / DOM / 分类 ----------
    /**
     * 账本里设置页 id 的有序列表；取不到返回 null。
     * 首选 `entries()`（外壳渲染左栏用的就是它，同一份来源、同一个排序），`snapshot()` 只兜底
     * （它给的是「每格赢家」，被 `priority` 遮蔽过就会与行数不符）。两者都判过再用。
     */
    function readIds(slots) {
      if (!slots) return null
      if (typeof slots.entries === 'function') {
        try {
          const raw = slots.entries(SECTION)
          if (Array.isArray(raw) && raw.length) {
            const rows = raw
              .map((entry, index) => ({ id: entry && entry.options ? entry.options.id : '', order: Number(entry && entry.options ? entry.options.order : 0), index }))
              .filter((row) => typeof row.id === 'string' && row.id)
            if (rows.length) {
              rows.sort((left, right) => left.order - right.order || left.index - right.index)
              return rows.map((item) => item.id)
            }
          }
        } catch (error) { /* 落到 snapshot */ }
      }
      if (typeof slots.snapshot !== 'function') return null
      let result = null
      try { result = slots.snapshot(SECTION) } catch (error) { return null }
      const trees = Array.isArray(result) ? result : (result && Array.isArray(result.trees) ? result.trees : [result])
      for (const tree of trees) {
        const occupants = tree && Array.isArray(tree.occupants) ? tree.occupants : []
        const picked = occupants
          .map((occupant, index) => ({ occupant, index }))
          .filter((item) => item.occupant && item.occupant.active !== false && item.occupant.id !== undefined && item.occupant.id !== null && String(item.occupant.id))
          .map((item) => ({ id: String(item.occupant.id), order: Number(item.occupant.order), index: item.index }))
        if (!picked.length) continue
        picked.sort((left, right) => (Number.isFinite(left.order) ? left.order : 0) - (Number.isFinite(right.order) ? right.order : 0) || left.index - right.index)
        return picked.map((item) => item.id)
      }
      return null
    }

    /** 左栏列表容器 = 那些设置页按钮的共同父节点；面板没开就返回 null。 */
    function findList() {
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null
      const panel = document.querySelector('[data-shortcut-modal="settings"]')
      if (!panel) return null
      const nav = panel.querySelector('nav')
      if (!nav) return null
      // 只认 nav 里的 <button>（我们的分组标题用 div[role=button]，不会被选进来）
      const cells = Array.from(nav.querySelectorAll('button'))
      if (!cells.length) return null
      const parent = cells[0].parentElement
      if (!parent) return null
      return { parent, cells: cells.filter((cell) => cell.parentElement === parent) }
    }

    function readSetting(key, fallback) {
      try {
        const raw = window.localStorage.getItem(key)
        return raw === null ? fallback : raw
      } catch (error) { return fallback }
    }
    function writeSetting(key, value) {
      try { window.localStorage.setItem(key, value) } catch (error) { /* 隐私模式：忽略 */ }
    }

    /** 词根（≥4 字母）：`llm-commandcode` → [llm, commandcode]。太短的词（dsh/im）当噪声丢掉。 */
    const tokensOf = (text) => String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 4)

    /**
     * 分类：settings 页 id → 类别。三层：① 精确命中候选键；② 词根唯一命中（`commandcode` ↔
     * `llm-commandcode`）；③ 谁都不认领 → 官方（官方那几页 id 与包名本来就无关，不兜底「官方默认」会空）。
     */
    function makeClassifier(entries) {
      if (!Array.isArray(entries)) return null
      const byKey = new Map()
      const byToken = new Map()
      const kindOf = (entry) => (entry && (entry.kind === 'official' || entry.kind === 'own' || entry.kind === 'thirdparty') ? entry.kind : 'unknown')
      for (const entry of entries) {
        if (!entry || !Array.isArray(entry.keys)) continue
        for (const key of entry.keys) {
          if (typeof key !== 'string' || !key) continue
          if (!byKey.has(key)) byKey.set(key, entry)
          for (const token of tokensOf(key)) {
            if (!byToken.has(token)) byToken.set(token, new Set())
            byToken.get(token).add(entry)
          }
        }
      }
      return function classify(id) {
        const key = String(id || '')
        const exact = byKey.get(key)
        if (exact) return kindOf(exact)
        const hits = new Set()
        for (const token of tokensOf(key)) {
          const set = byToken.get(token)
          if (set) for (const entry of set) hits.add(entry)
        }
        const kinds = new Set([...hits].map(kindOf))
        if (kinds.size === 1) return [...kinds][0]
        return 'official'
      }
    }

    // ---------- 左栏分组器（纯 DOM） ----------
    /** @param {object} holder `{ slots, entries, enabled, collapsed, listeners }` */
    function createGrouper(holder) {
      let scheduled = false

      /**
       * 元素 → 设置页 id 的稳定映射。账本给的是原生顺序，而我们改过 order 之后
       * 「DOM 位置」已不等于账本顺序；React 对同一个 key 复用同一节点，所以按元素记才稳。
       */
      const idOf = new WeakMap()

      /** 给这批按钮配上 id；配不齐返回 null（调用方据此**不分组**，宁可不做也不乱摆）。 */
      function resolveIds(cells, ledger) {
        const mapped = cells.map((cell) => idOf.get(cell) || null)
        const missing = []
        mapped.forEach((id, index) => { if (!id) missing.push(index) })
        if (!missing.length) return mapped
        // 全新一批（面板刚打开 / 宿主整列重建）：此时 DOM 就是账本顺序，按位置对齐
        if (missing.length === cells.length) {
          if (ledger.length !== cells.length) return null
          return ledger.slice()
        }
        const used = new Set(mapped.filter(Boolean))
        const remaining = ledger.filter((id) => !used.has(id))
        if (remaining.length !== missing.length) return null
        const out = mapped.slice()
        missing.forEach((index, order) => { out[index] = remaining[order] })
        return out
      }

      /** 现在我们期望的排列（按类分桶，类内保持原生顺序）。 */
      function plan(cells, ids) {
        const classify = makeClassifier(holder.entries)
        if (!classify) return null
        cells.forEach((cell, index) => { if (ids[index]) idOf.set(cell, ids[index]) })
        const buckets = { official: [], own: [], thirdparty: [], unknown: [] }
        cells.forEach((cell, index) => {
          const kind = classify(ids[index])
          ;(buckets[kind] || buckets.unknown).push(cell)
        })
        const ordered = []
        for (const group of GROUPS) {
          const items = buckets[group.kind]
          if (!items.length) continue
          ordered.push({ group, items })
        }
        return ordered
      }

      /** 分组标题（用 div 不用 button：避免插进面板的 Tab 环路，也不会被当成设置页按钮）。 */
      function makeHead(group) {
        const caret = document.createElement('span')
        caret.textContent = '▾'
        caret.setAttribute('data-sg-caret', group.kind)
        caret.style.cssText = 'flex:none;width:10px;font-size:10px;opacity:.8'
        const label = document.createElement('span')
        label.textContent = group.title
        label.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
        const badge = document.createElement('span')
        badge.textContent = '0'
        badge.setAttribute('data-sg-count', group.kind)
        badge.style.cssText = 'flex:none;font-size:11px;opacity:.7'
        const head = document.createElement('div')
        head.setAttribute('data-sg-head', group.kind)
        head.setAttribute('role', 'button')
        head.setAttribute('tabindex', '0')
        head.setAttribute('title', group.hint)
        head.style.cssText = 'display:flex;align-items:center;gap:6px;height:28px;padding:8px 12px 2px;font-size:12px;font-weight:500;' +
          'color:var(--dsw-alias-label-tertiary);cursor:pointer;user-select:none;letter-spacing:.02em'
        head.appendChild(caret)
        head.appendChild(label)
        head.appendChild(badge)
        head.addEventListener('click', (event) => {
          if (event) { event.preventDefault(); event.stopPropagation() }
          toggleGroup(group.kind)
        })
        head.addEventListener('keydown', (event) => {
          if (event && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault()
            toggleGroup(group.kind)
          }
        })
        return head
      }

      /** 收起 / 展开某一组（只改 display，按钮不移动、不卸载）。 */
      function toggleGroup(kind) {
        const set = new Set(holder.collapsed)
        if (set.has(kind)) set.delete(kind)
        else set.add(kind)
        holder.collapsed = set
        writeSetting(LS_COLLAPSED, JSON.stringify([...set]))
        schedule()
      }

      /** 该组的标题：有就复用，没有才新建（复用才不会每次重排都掉一遍事件）。 */
      function ensureHead(parent, group, count, collapsed) {
        let head = typeof parent.querySelector === 'function' ? parent.querySelector('[data-sg-head="' + group.kind + '"]') : null
        if (!head) {
          head = makeHead(group)
          parent.appendChild(head)
        }
        const caret = typeof head.querySelector === 'function' ? head.querySelector('[data-sg-caret]') : null
        if (caret) caret.textContent = collapsed ? '▸' : '▾'
        const badge = typeof head.querySelector === 'function' ? head.querySelector('[data-sg-count]') : null
        if (badge) badge.textContent = String(count)
        return head
      }

      /** 摆一次：**排序只写 flex `order`，折叠只写 `display:none`**，从不移动/卸载节点（见设计文档第三节）。 */
      function apply() {
        if (!holder.enabled) return
        const found = findList()
        if (!found) return
        const { parent, cells } = found
        if (cells.length < 2) return
        const ledger = readIds(holder.slots)
        if (!ledger) return
        const ids = resolveIds(cells, ledger)
        if (!ids) return
        const ordered = plan(cells, ids)
        if (!ordered) return

        const collapsed = holder.collapsed
        const wanted = []
        let slot = 0
        for (const bucket of ordered) {
          const hidden = collapsed.has(bucket.group.kind)
          wanted.push({ head: true, kind: bucket.group.kind, order: slot, count: bucket.items.length, hidden })
          slot += 1
          for (const cell of bucket.items) {
            wanted.push({ cell, order: slot, hidden })
            slot += 1
          }
        }

        // 已经是目标形态就早退：MutationObserver 会反复触发，不能每次都重建（否则自旋）
        let same = parent.querySelectorAll('[data-sg-head]').length === ordered.length
        for (const want of wanted) {
          if (!same) break
          if (want.head) {
            const node = parent.querySelector('[data-sg-head="' + want.kind + '"]')
            const caret = node && node.querySelector('[data-sg-caret]')
            const badge = node && node.querySelector('[data-sg-count]')
            if (!node || String(node.style.order) !== String(want.order)) { same = false; break }
            if (!caret || caret.textContent !== (want.hidden ? '▸' : '▾')) { same = false; break }
            if (!badge || badge.textContent !== String(want.count)) { same = false; break }
            continue
          }
          if (String(want.cell.style.order) !== String(want.order)) { same = false; break }
          if ((want.cell.style.display === 'none') !== want.hidden) { same = false; break }
        }
        if (same) return

        // 1) 标题：缺的补上，多的（某组空了）摘掉
        for (const want of wanted) {
          if (!want.head) continue
          const group = GROUPS.find((item) => item.kind === want.kind)
          if (!group) continue
          const head = ensureHead(parent, group, want.count, want.hidden)
          head.style.order = String(want.order)
        }
        const keep = ordered.map((bucket) => bucket.group.kind)
        for (const head of Array.from(parent.querySelectorAll('[data-sg-head]'))) {
          if (keep.indexOf(head.getAttribute('data-sg-head')) < 0) head.remove()
        }

        // 2) 按钮：只写 flex order 与折叠隐藏 —— **从不移动、从不卸载、从不替换**
        for (const want of wanted) {
          if (want.head) continue
          want.cell.style.order = String(want.order)
          want.cell.style.display = want.hidden ? 'none' : ''
        }
      }

      function schedule() {
        if (scheduled) return
        scheduled = true
        const run = () => { scheduled = false; try { apply() } catch (error) { /* 失败就不分组，绝不抛给宿主 */ } diagnose() }
        if (typeof queueMicrotask === 'function') queueMicrotask(run)
        else setTimeout(run, 0)
      }

      let lastDiagAt = 0
      /** 现场快照随 list 带上去，宿主落成 <DSH_HOME>/settings-groups/client-diag.json（本机看不到 DOM，只能这样取证）。 */
      function diagnose() {
        const service = holder.service
        if (!service || typeof service.list !== 'function') return
        const now = Date.now()
        if (now - lastDiagAt < 1500) return
        lastDiagAt = now
        const slots = holder.slots || {}
        const panel = typeof document !== 'undefined' ? document.querySelector('[data-shortcut-modal="settings"]') : null
        const nav = panel ? panel.querySelector('nav') : null
        const ledger = readIds(holder.slots) || []
        const diag = {
          hasPanel: Boolean(panel), hasNav: Boolean(nav),
          cells: nav ? nav.querySelectorAll('button').length : 0,
          heads: nav ? nav.querySelectorAll('[data-sg-head]').length : 0,
          ledger: ledger.length, ledgerHead: ledger.slice(0, 8),
          entries: holder.entries ? holder.entries.length : -1,
          enabled: holder.enabled,
          api: { entries: typeof slots.entries === 'function', snapshot: typeof slots.snapshot === 'function' },
        }
        try {
          // 顺手把分类刷新一次：新装/新写的插件会立刻归位，不用重启（条数变了才重摆，避免自旋）
          void service.list({ diag }).then((value) => {
            const data = unwrap(value)
            const next = data && Array.isArray(data.entries) ? data.entries : null
            if (!next || next.length === (holder.entries ? holder.entries.length : -1)) return
            holder.entries = next
            for (const listener of [...holder.listeners]) listener()
            schedule()
          }).catch(() => {})
        } catch (error) { /* 排障不许影响功能 */ }
      }

      /** 某个分组展开（从别处跳进来时用）；返回是否改过。 */
      function expand(kind) {
        if (!holder.collapsed.has(kind)) return false
        const next = new Set(holder.collapsed)
        next.delete(kind)
        holder.collapsed = next
        writeSetting(LS_COLLAPSED, JSON.stringify([...next]))
        schedule()
        return true
      }

      function expandAll() {
        holder.collapsed = new Set()
        writeSetting(LS_COLLAPSED, '[]')
        schedule()
      }

      function collapseAll() {
        holder.collapsed = new Set(GROUPS.map((group) => group.kind))
        writeSetting(LS_COLLAPSED, JSON.stringify([...holder.collapsed]))
        schedule()
      }

      return { apply, schedule, expand, expandAll, collapseAll }
    }

    /** 增设/撤销分组：切换 `enabled` 时把已插入的标题摘掉、把隐藏的按钮显示回来。 */
    function setEnabled(holder, grouper, enabled) {
      holder.enabled = enabled === true
      writeSetting(LS_ENABLED, holder.enabled ? '1' : '0')
      if (!holder.enabled) {
        const found = findList()
        if (found) {
          for (const head of Array.from(found.parent.querySelectorAll('[data-sg-head]'))) head.remove()
          for (const cell of found.parent.querySelectorAll('button')) {
            cell.style.display = ''
            cell.style.order = ''
          }
        }
      }
      grouper.schedule()
    }

    // ---------- 设置页：只放开关、统计与收起/展开 ----------
    function makeSection(holder, grouper) {
      return function Section() {
        const [tick, setTick] = React.useState(0)
        const [error, setError] = React.useState(null)
        const [entries, setEntries] = React.useState(holder.entries)
        const refresh = React.useCallback(async () => {
          setError(null)
          if (!holder.service) { setError(T.noRemote); return }
          try { setEntries(unwrap(await holder.service.list({}))) } catch (issue) { setError(String((issue && issue.message) || issue)) }
        }, [])
        React.useEffect(() => { void refresh() }, [])
        React.useEffect(() => {
          holder.listeners.add(setTick)
          return () => { holder.listeners.delete(setTick) }
        }, [])

        const bump = () => setTick((value) => value + 1)
        const enabled = holder.enabled
        const classify = makeClassifier(entries)
        const ids = readIds(holder.slots) || []
        const counts = { official: 0, own: 0, thirdparty: 0, unknown: 0 }
        if (classify) for (const id of ids) counts[classify(id)] += 1
        void tick

        const buttons = [
          [enabled ? T.on : T.off, () => { setEnabled(holder, grouper, !enabled); bump() }, enabled],
          [T.expand, () => { grouper.expandAll(); bump() }],
          [T.collapse, () => { grouper.collapseAll(); bump() }],
          [T.refresh, () => { void refresh(); grouper.schedule() }],
        ].map((item) => h('button', {
          key: String(item[0]), type: 'button', onClick: item[1],
          style: item[2] ? Object.assign({}, S.btn, { borderColor: 'var(--dsw-alias-brand-primary)' }) : S.btn,
        }, item[0]))

        const rows = []
        let total = 0
        for (const [index, group] of GROUPS.entries()) {
          const count = counts[group.kind]
          if (group.kind === 'unknown' && !count) continue
          total += count
          rows.push(h('div', { key: group.kind, style: index ? S.group : Object.assign({}, S.group, { marginTop: '8px' }) },
            h('span', null, group.title), h('span', { style: S.muted }, group.hint),
            h('span', { style: S.count }, count ? String(count) : T.none)))
        }

        return h('div', { style: S.wrap },
          h('div', { style: S.title }, T.title),
          h('p', { style: S.intro }, T.intro),
          error ? h('div', { style: S.banner }, error) : null,
          !ids.length ? h('div', { style: S.banner }, T.noSlots) : (classify ? null : h('div', { style: S.banner }, T.noRemote)),
          h('div', { style: S.row }, buttons),
          enabled ? null : h('div', { style: S.muted }, T.disabled),
          ...rows,
          ids.length ? h('div', { style: Object.assign({}, S.muted, { marginTop: '10px' }) }, T.bundled.replace('{count}', String(total || ids.length))) : null,
          h('div', { style: Object.assign({}, S.muted, { marginTop: '6px' }) }, T.readonly),
        )
      }
    }

    const inject = ['slots', 'remote', 'locale']

    function apply(ctx) {
      let saved = []
      try { const parsed = JSON.parse(readSetting(LS_COLLAPSED, '[]')); if (Array.isArray(parsed)) saved = parsed } catch (error) { saved = [] }
      const holder = {
        slots: ctx.slots,
        service: null,
        entries: null,
        enabled: readSetting(LS_ENABLED, '1') !== '0',
        collapsed: new Set(saved.filter((item) => typeof item === 'string')),
        listeners: new Set(),
      }
      const grouper = createGrouper(holder)
      const Section = makeSection(holder, grouper)

      // MutationObserver：面板打开/关闭、宿主重排列表都会触发；我们自己造成的变更会被"形态已对"判掉，不会自旋。
      ctx.effect(() => {
        if (typeof MutationObserver !== 'function' || typeof document === 'undefined') return () => {}
        let timer = null
        const observer = new MutationObserver(() => {
          if (timer) return
          timer = setTimeout(() => { timer = null; grouper.schedule() }, 120)
          if (typeof timer === 'object' && timer && typeof timer.unref === 'function') timer.unref()
        })
        try { observer.observe(document.body, { childList: true, subtree: true }) } catch (error) { /* 没有 body 就算了 */ }
        return () => {
          if (timer) clearTimeout(timer)
          observer.disconnect()
        }
      }, 'settings-groups: nav observer')

      // 提交 Host-for-Client 描述符；卸载可能先到，自己处理竞态。
      ctx.effect(() => {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async () => {
          try { mounted = await ctx.remote.$mount(REMOTE) } catch (error) { console.error('[settings-groups] remote.$mount 失败：', error) }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return () => { unloaded = true; if (!pending) void (mounted && mounted()) }
      }, 'settings-groups: remote contribution')

      // 命名空间就绪后拉一次分类，并立刻摆一次。
      ctx.inject(['remote.' + NS], (scope) => {
        holder.service = scope.remote[NS]
        void (async () => {
          try {
            const value = unwrap(await scope.remote[NS].list({}))
            holder.entries = value && Array.isArray(value.entries) ? value.entries : null
          } catch (error) { holder.entries = null }
          for (const listener of [...holder.listeners]) listener()
          grouper.schedule()
        })()
      })

      ctx.slots.inject(SECTION, () => ctx.slots.register({ name: SECTION, id: ID, order: ORDER, label: () => T.nav }, Section))

      // 面板如果已经开着（例如插件是后装的），立刻摆一次。
      grouper.schedule()
    }

    exports.apply = apply
    exports.inject = inject
    return exports
  },
})
