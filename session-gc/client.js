/**
 * session-gc 的客户端半边：设置里的一页（会话保留期 + 勾选删除 + 隔离区）。
 *
 * 形态与 `residue/client.js` 完全同款（那一页已在真机上验证过）：惰性 CJS 工厂、登记到
 * `window.__ModuleLoader__.load`；文件被求值时只登记工厂。没有 import / export 语句，
 * React 由宿主基座提供（不打包、不装依赖），不用 JSX，一律 `React.createElement`。
 *
 * 本文件的 REMOTE 描述符必须与 `src/panel.js` 的 `panelInvocations()`
 * **一一对应**——改一边必须同时改另一边，否则页面会出现但按钮点了没反应。
 *
 * 界面的确认强度跟着动作的危险度走：
 *   看清单（只读）→ 选档位（只改配置）→ 删（进隔离区，可还原，但先给计划再让按）
 *   → 勾选强制删（同左，但要逐条勾）→ 彻底清空（**不可恢复**，二次确认）
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-session-gc',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // 宿主基座提供；插件不打包、不装依赖。
    const React = require('react')

    const NS = 'sessionGc'
    const PKG = 'dsh-plugin-session-gc'
    const SECTION = 'settings.section'

    // ---------- 文案 ----------
    const T = {
      nav: '会话保留期',
      title: '会话保留期清理',
      intro: '按档位自动删除「已归档」的会话，也可以自己勾选强制删。删除先进隔离区（可还原），彻底清空才不可恢复。',
      retention: '保留期档位',
      retentionHint: '只有「已归档」的会话会被自动删；活会话、钉住的、归档状态读不到的，一律不动。',
      basis: '年龄怎么算',
      basisMtime: '最后活动时间',
      basisCreatedAt: '创建时间',
      basisHint: 'DSH 的归档集合没有时间戳，所以只能用别的时间近似。',
      trigger: '触发方式',
      triggerManual: '手动',
      triggerManualHint: '默认：只有你按「执行删除」时才会删。',
      triggerScheduled: '定时',
      triggerScheduledHint: '到点自己删一次。只删已归档且到点的会话，清理 = 搬进隔离区，每次落一份证据。',
      every: '每天最多一次',
      save: '保存设置',
      lastRun: '上次执行',
      neverRun: '还没执行过',
      nextDue: '下次约',
      pausedNote: '⚠ 已暂停（连续失败到顶）——在下面点一次「保存设置」即恢复。',
      tempFiles: '连带清理临时文件',
      tempFilesHint: '删会话时，把它在 %TEMP%\\dsh-spill-* 下的临时目录一起删（按 sha256 精确归属）。',
      orphanFiles: '也清理孤儿临时目录',
      orphanFilesHint: '对不上任何现存会话的 spill 目录（会话已删、垃圾还在）。默认关：它不属于任何会话，删它要你明确同意。',
      tempArtifacts: '也清理临时产物',
      tempArtifactsHint: '%TEMP% 下 dsh-* 目录（以及调试脚本留下的 asar）里超过下面天数、且最近 2 小时没动过的那些。按年龄清，不按会话归属——这一类里除了 spill 都认不出属于哪个会话。',
      olderThan: '超过',
      dayUnit: '天',
      sessions: '会话清单',
      sessionsHint: '按体积降序。勾选的会话可以用「强制删除」——它不看保留期，但仍然拦活会话与钉住的。',
      familyNote: '勾选父会话会连带它的子会话一起删（整族）；只勾子会话不会带上父。',
      familyTag: '族',
      childTag: '子',
      onlyArchived: '只看已归档',
      allSessions: '看全部',
      loading: '读取中…',
      execute: '执行删除',
      forceDelete: '强制删除勾选',
      confirmForce: '确认强制删除',
      cancel: '取消',
      armed: '再点一次就执行',
      plan: '预览',
      noSessions: '没有会话。',
      truncated: '（界面只列前 200 条）',
      quarantine: '隔离区',
      noBatches: '隔离区是空的。',
      restore: '还原',
      purge: '彻底清空',
      purgeArmed: '再点一次就销毁',
      purgeHint: '「彻底清空」不可恢复：只销毁隔离区里这一批，不碰活数据。',
      evidence: '最近几轮证据',
      noEvidence: '还没有执行记录。',
      unavailable: '宿主半边还没就绪：这一页现在只能看，不能动。',
      busy: '处理中…',
      reload: '刷新',
      archivedUnknown: '归档集合读不到，两件事都不会自动删任何会话。',
      bonesNote: '已知代价：删掉的已归档会话，id 会永远留在归档集合里（官方无 unarchive）。',
      total: '共',
      archived: '已归档',
      orphans: '孤儿临时目录',
      unitDays: '天',
    }

    // ---------- 样式（内联，不引样式系统） ----------
    const S = {
      wrap: { padding: '4px 2px', font: '13px/1.6 system-ui, "Microsoft YaHei", sans-serif' },
      title: { fontSize: '15px', fontWeight: 600, margin: '2px 0 6px' },
      intro: { opacity: 0.75, margin: '0 0 10px' },
      section: { borderTop: '1px solid rgba(127,127,127,0.25)', paddingTop: '10px', marginTop: '12px' },
      row: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', margin: '6px 0' },
      btn: { padding: '4px 12px', borderRadius: '6px', border: '1px solid rgba(127,127,127,0.4)', background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      btnPrimary: { padding: '4px 12px', borderRadius: '6px', border: '1px solid rgba(127,127,127,0.4)', background: 'rgba(64,128,255,0.15)', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      btnDanger: { padding: '4px 12px', borderRadius: '6px', border: '1px solid rgba(220,80,80,0.6)', background: 'rgba(220,80,80,0.12)', color: 'inherit', cursor: 'pointer', font: 'inherit' },
      btnOn: { padding: '4px 12px', borderRadius: '6px', border: '1px solid rgba(64,128,255,0.7)', background: 'rgba(64,128,255,0.22)', color: 'inherit', cursor: 'pointer', font: 'inherit', fontWeight: 600 },
      btnOff: { padding: '4px 12px', borderRadius: '6px', border: '1px solid rgba(127,127,127,0.4)', background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', opacity: 0.8 },
      muted: { opacity: 0.7 },
      list: { margin: '6px 0', maxHeight: '300px', overflowY: 'auto', border: '1px solid rgba(127,127,127,0.2)', borderRadius: '6px' },
      item: { padding: '4px 8px', borderBottom: '1px solid rgba(127,127,127,0.12)' },
      itemTop: { display: 'flex', gap: '8px', alignItems: 'baseline' },
      tag: { fontSize: '11px', padding: '0 6px', borderRadius: '4px', border: '1px solid rgba(127,127,127,0.4)' },
      tagDanger: { fontSize: '11px', padding: '0 6px', borderRadius: '4px', border: '1px solid rgba(220,80,80,0.6)', color: 'rgba(220,80,80,0.95)' },
      detail: { opacity: 0.6, fontSize: '12px' },
      ok: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(64,160,96,0.12)' },
      err: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(220,80,80,0.12)' },
      label: { display: 'flex', gap: '6px', alignItems: 'center', cursor: 'pointer' },
      num: { width: '68px', padding: '2px 6px', borderRadius: '6px', border: '1px solid rgba(127,127,127,0.4)', background: 'transparent', color: 'inherit', font: 'inherit' },
    }

    // 客户端提交的 codec 必须是 **strict**，形状由宿主 `typert` 服务逐字规定：
    //   { mode:'strict'; typeSymbol; create: () => { parse } }
    // 少写 `create` 的症状是整页只读降级（报 no create() factory）。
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
     * 这一组就是宿主半边必须实现的接口（`src/panel.js` 的 `panelInvocations()` 与它一一对应）：
     *   status()             → { settings, tiers, schedule, totals, temp, batches }
     *   listSessions(req)    → { rows, total, truncated, preview }
     *   saveSettings(req)    → { settings, message }
     *   clean(req)           → 计划 { applied:false, candidates } 或执行结果 { applied:true, deleted }
     *   purge(req)           → { batch, message }
     *   evidence(req)        → { list } 或 { file, payload }
     * 返回值一律是 { ok: true, value } 或 { ok: false, error: { code, message } } 信封。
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
        descriptor('status', []),
        descriptor('listSessions', ['request']),
        descriptor('saveSettings', ['request']),
        descriptor('clean', ['request']),
        descriptor('purge', ['request']),
        descriptor('evidence', ['request']),
      ]),
    })

    function messageOf(error) {
      if (!error) return '未知错误'
      if (error.message) return String(error.message)
      return String(error)
    }

    function unwrap(result) {
      if (!result || !result.ok) {
        const err = result && result.error
        let detail = '宿主返回了空响应'
        if (err) detail = (err.code || '?') + '：' + (err.message || '')
        throw new Error(detail)
      }
      return result.value
    }

    function formatBytes(bytes) {
      const value = Number(bytes) || 0
      if (value < 1024) return value + ' B'
      if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
      if (value < 1024 * 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + ' MB'
      return (value / 1024 / 1024 / 1024).toFixed(2) + ' GB'
    }

    /** 毫秒时间戳 → `YYYY-MM-DD HH:mm`。 */
    function shortTime(ms) {
      if (!ms) return '—'
      const date = new Date(Number(ms))
      if (Number.isNaN(date.getTime())) return '—'
      const pad = function (n) { return String(n).padStart(2, '0') }
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
        ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    /** 存档活状态的人话。 */
    function livenessLabel(state) {
      if (state === 'running') return '正在跑'
      if (state === 'idle-live') return '已加载'
      if (state === 'not-live') return '冷'
      return '判不了'
    }

    // ---------- 面板：组件只认这一层，宿主在不在由 available() 说了算 ----------
    function makePanel(holder) {
      function service() {
        if (!holder.service) throw new Error(T.unavailable)
        return holder.service
      }
      return {
        available: function () { return Boolean(holder.service) },
        note: function () { return holder.note },
        status: function () { return Promise.resolve(service().status()).then(unwrap) },
        listSessions: function (request) { return Promise.resolve(service().listSessions(request)).then(unwrap) },
        saveSettings: function (request) { return Promise.resolve(service().saveSettings(request)).then(unwrap) },
        clean: function (request) { return Promise.resolve(service().clean(request)).then(unwrap) },
        purge: function (request) { return Promise.resolve(service().purge(request)).then(unwrap) },
        evidence: function (request) { return Promise.resolve(service().evidence(request)).then(unwrap) },
      }
    }

    // ---------- 组件 ----------
    function makeSection(holder) {
      const panel = makePanel(holder)

      return function SessionGcSection() {
        const [status, setStatus] = React.useState(null)
        const [busy, setBusy] = React.useState(null)
        const [result, setResult] = React.useState(null)
        const [draft, setDraft] = React.useState(null)
        const [sessions, setSessions] = React.useState(null)
        const [selected, setSelected] = React.useState({})
        const [archivedOnly, setArchivedOnly] = React.useState(true)
        const [plan, setPlan] = React.useState(null)
        const [armedForce, setArmedForce] = React.useState(false)
        const [armedPurge, setArmedPurge] = React.useState(null)
        const [evidence, setEvidence] = React.useState(null)

        function readStatus() {
          if (!panel.available()) {
            setResult({ kind: 'err', text: panel.note() || T.unavailable })
            return Promise.resolve()
          }
          setBusy('scan')
          return panel.status().then(function (value) {
            setStatus(value)
            setDraft(function (current) {
              if (current) return current
              const settings = value && value.settings
              return {
                retentionTier: (settings && settings.retentionTier) || 'off',
                trigger: (settings && settings.trigger) || 'manual',
                ageBasis: (settings && settings.ageBasis) || 'mtime',
                cleanTempFiles: !(settings && settings.cleanTempFiles === false),
                cleanOrphanTempFiles: Boolean(settings && settings.cleanOrphanTempFiles),
                // 这两个漏过一次：草稿里没有它们，界面就永远显示未勾选 / 默认 7 天，
                // 而设置文件里其实是 true（2026-12-03 真机）。
                cleanTempArtifacts: !(settings && settings.cleanTempArtifacts === false),
                tempArtifactAgeDays: settings && Number.isFinite(Number(settings.tempArtifactAgeDays))
                  ? Number(settings.tempArtifactAgeDays)
                  : 7,
              }
            })
            setResult(null)
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        function readSessions(nextArchivedOnly) {
          if (!panel.available()) return Promise.resolve()
          const flag = nextArchivedOnly === undefined ? archivedOnly : nextArchivedOnly
          setBusy('list')
          return panel.listSessions({ archivedOnly: flag }).then(function (value) {
            setSessions(value)
            setSelected({})
            setPlan(null)
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        function readEvidence() {
          if (!panel.available()) return Promise.resolve()
          return panel.evidence({}).then(function (value) {
            setEvidence(value.list || [])
          }).catch(function () { setEvidence([]) })
        }

        React.useEffect(function () {
          void readStatus().then(function () { return readSessions() })
          void readEvidence()
        }, [])

        function patchDraft(key, value) {
          setDraft(function (current) {
            const next = Object.assign({}, current || {})
            next[key] = value
            return next
          })
        }

        function save() {
          if (!panel.available() || !draft) return
          setBusy('save')
          setResult(null)
          return panel.saveSettings(draft).then(function (value) {
            setResult({ kind: 'ok', text: value.message })
            return readStatus().then(function () { return readSessions() })
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        /** 先出计划（不删），让人看清"会删哪些"。 */
        function previewClean() {
          if (!panel.available()) return
          setBusy('plan')
          setResult(null)
          setArmedForce(false)
          return panel.clean({ apply: false }).then(function (value) {
            setPlan(value)
            setResult({ kind: 'ok', text: value.summary })
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        function executeClean() {
          if (!panel.available()) return
          setBusy('clean')
          setResult(null)
          return panel.clean({ apply: true }).then(function (value) {
            setResult({ kind: 'ok', text: value.message })
            setPlan(null)
            return readStatus().then(function () {
              return readSessions()
            }).then(function () { return readEvidence() })
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        function selectedIds() {
          return Object.keys(selected).filter(function (id) { return selected[id] })
        }

        /** 勾选强制删除：不看保留期，但仍然拦活会话与钉住的。 */
        function forceDelete() {
          if (!panel.available()) return
          const ids = selectedIds()
          if (ids.length === 0) {
            setResult({ kind: 'err', text: '先勾选要删的会话。' })
            return
          }
          if (!armedForce) {
            setArmedForce(true)
            setResult({ kind: 'ok', text: '再点一次「确认强制删除」就会删这 ' + ids.length + ' 个会话（进隔离区，可还原）。' })
            return
          }
          setBusy('force')
          setResult(null)
          setArmedForce(false)
          return panel.clean({ apply: true, force: true, only: ids }).then(function (value) {
            setResult({ kind: 'ok', text: value.message })
            return readStatus().then(function () {
              return readSessions()
            }).then(function () { return readEvidence() })
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        function runPurge(batchId) {
          if (!panel.available()) return
          setBusy('purge')
          setResult(null)
          return panel.purge({ batch: batchId, confirm: true }).then(function (value) {
            setResult({ kind: 'ok', text: value.message })
            setArmedPurge(null)
            return readStatus()
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        const disabled = Boolean(busy)
        const children = []

        // ---------- 标题 ----------
        children.push(React.createElement('div', { key: 'title', style: S.title }, T.title))
        children.push(React.createElement('div', { key: 'intro', style: S.intro }, T.intro))
        // 结果/错误提示放在**标题下面**，不放页尾：页尾在折叠线以下，
        // 服务没挂上时用户只会看到"档位是空的"却看不到原因（2026-12-03 真机就是这样）。
        if (result) {
          children.push(React.createElement('div', { key: 'result', style: result.kind === 'ok' ? S.ok : S.err }, result.text))
        }

        const totals = status && status.totals
        if (totals) {
          children.push(React.createElement('div', { key: 'totals', style: S.detail },
            T.total + ' ' + totals.sessions + ' 个会话（' + formatBytes(totals.bytes) + '）；' +
            T.archived + ' ' + totals.archived + ' 个（' + formatBytes(totals.archivedBytes) + '）' +
            (status.temp ? '；' + T.orphans + ' ' + status.temp.orphans + ' 个（' + formatBytes(status.temp.orphanBytes) + '）' : ''),
          ))
        }
        if (status && !status.archiveSetReadable) {
          children.push(React.createElement('div', { key: 'archiveUnknown', style: S.err }, T.archivedUnknown))
        }

        // ---------- 保留期档位 ----------
        const tiers = (status && status.tiers) || []
        children.push(React.createElement('div', { key: 'retSec', style: S.section },
          React.createElement('div', { style: { fontWeight: 600, marginBottom: '4px' } }, T.retention),
          React.createElement('div', { style: S.row },
            tiers.map(function (tier) {
              const on = draft && draft.retentionTier === tier.id
              return React.createElement('button', {
                key: tier.id,
                style: on ? S.btnOn : S.btn,
                disabled: disabled,
                onClick: function () { patchDraft('retentionTier', tier.id) },
              }, tier.label)
            })),
          React.createElement('div', { style: S.detail }, T.retentionHint),
        ))

        // ---------- 年龄基准 ----------
        children.push(React.createElement('div', { key: 'basisRow', style: S.row },
          React.createElement('span', { style: S.muted }, T.basis),
          React.createElement('button', {
            style: draft && draft.ageBasis === 'mtime' ? S.btnOn : S.btn,
            disabled: disabled,
            onClick: function () { patchDraft('ageBasis', 'mtime') },
          }, T.basisMtime),
          React.createElement('button', {
            style: draft && draft.ageBasis === 'createdAt' ? S.btnOn : S.btn,
            disabled: disabled,
            onClick: function () { patchDraft('ageBasis', 'createdAt') },
          }, T.basisCreatedAt),
        ))
        children.push(React.createElement('div', { key: 'basisHint', style: S.detail }, T.basisHint))

        // ---------- 触发方式 ----------
        children.push(React.createElement('div', { key: 'trigRow', style: S.row },
          React.createElement('span', { style: S.muted }, T.trigger),
          React.createElement('button', {
            style: draft && draft.trigger === 'manual' ? S.btnOn : S.btn,
            disabled: disabled,
            onClick: function () { patchDraft('trigger', 'manual') },
          }, T.triggerManual),
          React.createElement('button', {
            style: draft && draft.trigger === 'scheduled' ? S.btnOn : S.btn,
            disabled: disabled,
            onClick: function () { patchDraft('trigger', 'scheduled') },
          }, T.triggerScheduled),
          React.createElement('span', { style: S.detail }, draft && draft.trigger === 'scheduled' ? T.triggerScheduledHint : T.triggerManualHint),
        ))

        // ---------- 连带清理开关 ----------
        children.push(React.createElement('div', { key: 'tempRow', style: S.row },
          React.createElement('label', { style: S.label },
            React.createElement('input', {
              type: 'checkbox',
              checked: Boolean(draft && draft.cleanTempFiles),
              disabled: disabled,
              onChange: function (event) { patchDraft('cleanTempFiles', event.target.checked) },
            }),
            T.tempFiles,
          ),
        ))
        children.push(React.createElement('div', { key: 'tempHint', style: S.detail }, T.tempFilesHint))
        children.push(React.createElement('div', { key: 'orphRow', style: S.row },
          React.createElement('label', { style: S.label },
            React.createElement('input', {
              type: 'checkbox',
              checked: Boolean(draft && draft.cleanOrphanTempFiles),
              disabled: disabled,
              onChange: function (event) { patchDraft('cleanOrphanTempFiles', event.target.checked) },
            }),
            T.orphanFiles,
          ),
        ))
        children.push(React.createElement('div', { key: 'orphHint', style: S.detail }, T.orphanFilesHint))

        // ---------- 临时产物（%TEMP% 下 dsh-* / asar，按年龄清） ----------
        children.push(React.createElement('div', { key: 'artRow', style: S.row },
          React.createElement('label', { style: S.label },
            React.createElement('input', {
              type: 'checkbox',
              checked: Boolean(draft && draft.cleanTempArtifacts),
              disabled: disabled,
              onChange: function (event) { patchDraft('cleanTempArtifacts', event.target.checked) },
            }),
            T.tempArtifacts,
          ),
          React.createElement('span', { style: S.muted }, T.olderThan),
          React.createElement('input', {
            type: 'number',
            min: 1,
            max: 365,
            value: draft && Number.isFinite(Number(draft.tempArtifactAgeDays)) ? draft.tempArtifactAgeDays : 7,
            disabled: disabled || !(draft && draft.cleanTempArtifacts),
            style: S.num,
            onChange: function (event) { patchDraft('tempArtifactAgeDays', Number(event.target.value)) },
          }),
          React.createElement('span', { style: S.muted }, T.dayUnit),
        ))
        children.push(React.createElement('div', { key: 'artHint', style: S.detail }, T.tempArtifactsHint))

        // ---------- 保存 + 执行 ----------
        children.push(React.createElement('div', { key: 'actions', style: S.row },
          React.createElement('button', { style: S.btnPrimary, disabled: disabled, onClick: save }, T.save),
          React.createElement('button', { style: S.btn, disabled: disabled, onClick: previewClean }, T.plan),
          React.createElement('button', { style: S.btnDanger, disabled: disabled, onClick: executeClean }, T.execute),
        ))

        const schedule = status && status.schedule
        if (schedule) {
          children.push(React.createElement('div', { key: 'sched', style: S.detail },
            T.lastRun + '：' + (schedule.lastRunAt ? shortTime(schedule.lastRunAt) + '（' + (schedule.lastResult || '?') + '）' : T.neverRun) +
            (schedule.nextDueAt ? '；' + T.nextDue + shortTime(schedule.nextDueAt) : '') +
            (schedule.paused ? '；' + T.pausedNote : ''),
          ))
        }

        // ---------- 会话清单 ----------
        const secChildren = [
          React.createElement('div', { key: 'h', style: { fontWeight: 600, marginBottom: '4px' } }, T.sessions),
          React.createElement('div', { key: 'hint', style: S.detail }, T.sessionsHint),
          React.createElement('div', { key: 'filter', style: S.row },
            React.createElement('button', {
              style: archivedOnly ? S.btnOn : S.btn,
              disabled: disabled,
              onClick: function () { setArchivedOnly(true); void readSessions(true) },
            }, T.onlyArchived),
            React.createElement('button', {
              style: archivedOnly ? S.btn : S.btnOn,
              disabled: disabled,
              onClick: function () { setArchivedOnly(false); void readSessions(false) },
            }, T.allSessions),
            React.createElement('button', { style: S.btn, disabled: disabled, onClick: function () { void readSessions() } }, T.reload),
          ),
        ]

        if (!sessions) {
          secChildren.push(React.createElement('div', { key: 'loading', style: S.muted }, T.loading))
        } else if ((sessions.rows || []).length === 0) {
          secChildren.push(React.createElement('div', { key: 'empty', style: S.muted }, T.noSessions))
        } else {
          const items = sessions.rows.map(function (row) {
            const checked = Boolean(selected[row.id])
            const blocked = row.liveness !== 'not-live' || row.pinned === true
            const familySize = row.familySize || 1
            return React.createElement('div', { key: row.id, style: S.item },
              React.createElement('div', { style: S.itemTop },
                React.createElement('input', {
                  type: 'checkbox',
                  checked: checked,
                  disabled: disabled,
                  onChange: function (event) {
                    setSelected(function (current) {
                      const next = Object.assign({}, current)
                      next[row.id] = event.target.checked
                      return next
                    })
                  },
                }),
                React.createElement('span', { style: { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.title || row.id),
                React.createElement('span', { style: S.tag }, row.mb + ' MB'),
                React.createElement('span', { style: S.tag }, row.ageDays + ' 天'),
                React.createElement('span', {
                  style: blocked ? S.tagDanger : S.tag,
                }, livenessLabel(row.liveness)),
                row.archived === true ? React.createElement('span', { style: S.tag }, '已归档') : null,
                row.pinned === true ? React.createElement('span', { style: S.tag }, '钉住') : null,
                familySize > 1 ? React.createElement('span', { style: S.tag }, T.familyTag + ' ' + familySize) : null,
                row.isChild === true ? React.createElement('span', { style: S.tag }, T.childTag) : null,
              ),
            )
          })
          secChildren.push(React.createElement('div', { key: 'list', style: S.list }, items))
          secChildren.push(React.createElement('div', { key: 'familyNote', style: S.detail }, T.familyNote))
          if (sessions.truncated > 0) {
            secChildren.push(React.createElement('div', { key: 'more', style: S.detail }, T.truncated))
          }
        }

        secChildren.push(React.createElement('div', { key: 'forceRow', style: S.row },
          React.createElement('button', {
            style: armedForce ? S.btnDanger : S.btn,
            disabled: disabled || selectedIds().length === 0,
            onClick: forceDelete,
          }, armedForce ? T.confirmForce : (T.forceDelete + '（' + selectedIds().length + '）')),
          armedForce ? React.createElement('button', {
            style: S.btn,
            disabled: disabled,
            onClick: function () { setArmedForce(false); setResult(null) },
          }, T.cancel) : null,
        ))

        children.push(React.createElement('div', { key: 'sesSec', style: S.section }, secChildren))

        // ---------- 隔离区 ----------
        const batches = (status && status.batches) || []
        const batchChildren = [
          React.createElement('div', { key: 'h', style: { fontWeight: 600, marginBottom: '4px' } }, T.quarantine),
        ]
        if (batches.length === 0) {
          batchChildren.push(React.createElement('div', { key: 'empty', style: S.muted }, T.noBatches))
        } else {
          batchChildren.push(React.createElement('div', { key: 'list', style: S.list },
            batches.map(function (batch) {
              return React.createElement('div', { key: batch.id, style: S.item },
                React.createElement('div', { style: S.itemTop },
                  React.createElement('span', { style: { flex: '1' } }, batch.id),
                  React.createElement('span', { style: S.tag }, (batch.sessions === null ? '?' : batch.sessions) + ' 个会话'),
                  React.createElement('span', { style: S.tag }, formatBytes(batch.bytes)),
                  React.createElement('button', {
                    style: armedPurge === batch.id ? S.btnDanger : S.btn,
                    disabled: disabled,
                    onClick: function () {
                      if (armedPurge === batch.id) void runPurge(batch.id)
                      else setArmedPurge(batch.id)
                    },
                  }, armedPurge === batch.id ? T.purgeArmed : T.purge),
                ),
              )
            })))
        }
        batchChildren.push(React.createElement('div', { key: 'hint', style: S.detail }, T.purgeHint))
        batchChildren.push(React.createElement('div', { key: 'bones', style: S.detail }, T.bonesNote))
        children.push(React.createElement('div', { key: 'batSec', style: S.section }, batchChildren))

        // ---------- 证据 ----------
        const evChildren = [
          React.createElement('div', { key: 'h', style: { fontWeight: 600, marginBottom: '4px' } }, T.evidence),
        ]
        if (!evidence || evidence.length === 0) {
          evChildren.push(React.createElement('div', { key: 'empty', style: S.muted }, T.noEvidence))
        } else {
          evChildren.push(React.createElement('div', { key: 'list', style: S.list },
            evidence.slice(0, 10).map(function (row) {
              return React.createElement('div', { key: row.file, style: S.item },
                React.createElement('div', { style: S.itemTop },
                  React.createElement('span', { style: S.tag }, row.mode === 'scheduled' ? '定时' : '手动'),
                  React.createElement('span', { style: S.tag }, row.result || '?'),
                  React.createElement('span', { style: S.tag }, '删 ' + (row.deleted === null ? '?' : row.deleted)),
                  React.createElement('span', { style: S.tag }, '失败 ' + (row.failed === null ? '?' : row.failed)),
                  React.createElement('span', { style: S.detail }, shortTime(row.startedAt)),
                ),
                row.blocked ? React.createElement('div', { style: S.detail }, row.blocked) : null,
              )
            })))
        }
        children.push(React.createElement('div', { key: 'evSec', style: S.section }, evChildren))

        // ---------- 忙碌提示（结果提示已挪到标题下面） ----------
        if (busy && busy !== 'scan') {
          children.push(React.createElement('div', { key: 'busy', style: S.muted }, T.busy))
        }

        return React.createElement('div', { style: S.wrap }, children)
      }
    }

    // ---------- 插件体 ----------
    const inject = ['slots', 'remote']

    function apply(ctx) {
      const holder = { service: null, note: null }
      const Section = makeSection(holder)

      // ① 提交本插件自己的 Host-for-Client 描述符。
      //    $mount 是异步的、卸载可能先到，所以要自己处理这个竞态（与 git-backup / residue 同款）。
      ctx.effect(function () {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async function () {
          try {
            mounted = await ctx.remote.$mount(REMOTE)
          } catch (error) {
            holder.note = messageOf(error)
            console.error('[session-gc] remote.$mount 失败（宿主半边可能还没注册 sessionGc 的 typert invocations）：', error)
          }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return function () {
          unloaded = true
          if (!pending) void (mounted && mounted())
        }
      }, 'session-gc: remote contribution')

      // ② 等命名空间就绪。服务不来就一直空着 —— 页面照常出现，只是按钮点不动。
      ctx.inject(['remote.' + NS], function (scope) {
        holder.service = scope.remote[NS]
        holder.note = null
      })

      // ③ 设置里加一页。list 槽位必填 id，且 name 必须与 inject 的 key 完全一致；
      //    id 用 patch 的行 id（cordis.patch.yml）。
      ctx.slots.inject(SECTION, function () {
        return ctx.slots.register({
          name: SECTION,
          id: 'session-gc',
          order: 265,
          label: function () { return T.nav },
          inject: function () { return { panel: null } },
        }, Section)
      })
    }

    exports.apply = apply
    exports.inject = inject
    return exports
  },
})
