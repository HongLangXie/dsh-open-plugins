/**
 * residue 的客户端半边：设置里的一页（残留审计 + 隔离区管理）。
 *
 * 形态与 同类插件 完全同款（那一页已在真机上验证过）：惰性 CJS 工厂、登记到
 * `window.__ModuleLoader__.load`；文件被求值时只登记工厂。没有 import / export 语句，
 * React 由宿主基座提供（不打包、不装依赖），不用 JSX，一律 `React.createElement`。
 *
 * 「客户端怎么调宿主」的机制说明见 git-backup/client.js 顶部（有实测样本依据）。
 * 这里只强调一件事：本文件的 REMOTE 描述符必须与 `src/panel.js` 的 `panelInvocations()`
 * **一一对应**——改一边必须同时改另一边，否则页面会出现但按钮点了没反应。
 *
 * 界面的确认强度跟着动作的危险度走：
 *   扫描（只读）→ 选"清理触发方式"（只改什么时候清，不动任何东西）→ 清理（可还原，但先给计划再让按）
 *   → 还原（安全方向）→ 彻底清空（**不可恢复**，二次确认）
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-residue',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // 宿主基座提供；插件不打包、不装依赖。
    const React = require('react')

    const NS = 'residue'
    const PKG = 'dsh-plugin-residue'
    const SECTION = 'settings.section'

    // ---------- 文案 ----------
    const T = {
      nav: '插件残留',
      title: '插件残留清理',
      intro: '审计"插件卸载之后留在磁盘上的东西"，把能证明是垃圾的搬进隔离区（可还原），拿不准的只报告。',
      scan: '扫描',
      scanning: '正在扫描…',
      cleanSafe: '清理安全档',
      confirmClean: '确认清理',
      cancel: '取消',
      safe: '安全（可批量清）',
      confirm: '需确认（逐个看）',
      batches: '隔离区',
      noBatches: '隔离区是空的。',
      restore: '还原',
      purge: '彻底清空',
      purgeArmed: '再点一次就销毁',
      purgeHint: '「彻底清空」是不可恢复的：它只销毁隔离区里这一批已经搬进去的东西，不碰活数据。',
      noItems: '没有发现需要你决定的东西。',
      truncated: '（还有更多，界面只列前 80 条）',
      unavailable: '宿主半边还没就绪：这一页现在只能看，不能动。',
      busy: '处理中…',
      reload: '重新扫描',
      home: 'DSH_HOME',
      when: '扫描时间',
      // 清理触发（第二节）
      trigger: '清理触发',
      triggerManual: '手动清理',
      triggerManualHint: '默认：只有你按「清理安全档」时才会清，不点就不动。',
      triggerScheduled: '定时清理',
      triggerScheduledHint: '到点自己清一次。它只清"安全"档（危险/需确认档一律不动），清理 = 搬进隔离区（可逐字节还原），每次执行都落一份证据。',
      every: '每',
      dayUnit: '天',
      save: '保存',
      lastRun: '上次执行',
      neverRun: '还没执行过',
      nextDue: '下次约',
      totalRuns: '累计执行',
      pausedNote: '⚠ 已暂停（连续失败到顶，不再自己清）——在下面点一次「保存」即恢复。',
      boundedNote: '有界规则：只清安全档；每次最多 ',
      boundedNote2: ' 个路径 / ',
      boundedNote3: ' MB；频率下限每天一次；证据写在 ',
      whenCleaned: '搬进隔离区 ',
      whenNothing: '当时没有可清的东西',
      whenFailed: '失败：',
      times: '次',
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
      muted: { opacity: 0.7 },
      list: { margin: '6px 0', maxHeight: '260px', overflowY: 'auto', border: '1px solid rgba(127,127,127,0.2)', borderRadius: '6px' },
      item: { padding: '4px 8px', borderBottom: '1px solid rgba(127,127,127,0.12)' },
      itemTop: { display: 'flex', gap: '8px', alignItems: 'baseline' },
      tag: { fontSize: '11px', padding: '0 6px', borderRadius: '4px', border: '1px solid rgba(127,127,127,0.4)' },
      detail: { opacity: 0.6, fontSize: '12px' },
      block: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(127,127,127,0.10)' },
      ok: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(64,160,96,0.12)' },
      err: { whiteSpace: 'pre-wrap', padding: '8px 10px', borderRadius: '6px', background: 'rgba(220,80,80,0.12)' },
    }

    // 客户端提交的 codec 必须是 **strict**，形状由宿主 `typert` 服务的类型定义逐字规定：
    //   { mode:'strict'; typeSymbol; create: () => { parse } ; decode?; encode? }
    // `create` 是必须的，schema 由它返回。少写的症状是整页只读降级（报 no create() factory）。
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
     *   status()           → { counts, summary, items, batches, quarantine, schedule }
     *   saveSchedule(req)  → { trigger, intervalDays, message }
     *   clean(request)     → { applied, items, targets, message } 或 { batch, moved, message }
     *   restore(request)   → { batch, restored, failed, message }
     *   purge(request)     → { batch, message }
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
        descriptor('saveSchedule', ['request']),
        descriptor('clean', ['request']),
        descriptor('restore', ['request']),
        descriptor('purge', ['request']),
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
      if (!bytes) return '0 B'
      if (bytes < 1024) return bytes + ' B'
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
      return (bytes / 1024 / 1024).toFixed(1) + ' MB'
    }

    /** ISO 串 → `YYYY-MM-DD HH:mm`（只给人看；ISO 里的 Z 与毫秒都去掉）。 */
    function shortTime(iso) {
      return String(iso).slice(0, 16).replace('T', ' ')
    }

    /** 定时清理"上次执行"的一句话结果。 */
    function scheduleResultLabel(schedule) {
      if (schedule.lastResult === 'cleaned') return schedule.lastMessage || T.whenCleaned
      if (schedule.lastResult === 'nothing') return T.whenNothing
      if (schedule.lastResult === 'failed') return T.whenFailed + (schedule.lastMessage || '')
      return T.neverRun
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
        saveSchedule: function (request) { return Promise.resolve(service().saveSchedule(request)).then(unwrap) },
        clean: function (request) { return Promise.resolve(service().clean(request)).then(unwrap) },
        restore: function (request) { return Promise.resolve(service().restore(request)).then(unwrap) },
        purge: function (request) { return Promise.resolve(service().purge(request)).then(unwrap) },
      }
    }

    // ---------- 组件 ----------
    function makeSection(holder) {
      const panel = makePanel(holder)

      return function ResidueSection() {
        const [audit, setAudit] = React.useState(null)
        const [busy, setBusy] = React.useState(null)
        const [plan, setPlan] = React.useState(null)
        const [armedPurge, setArmedPurge] = React.useState(null)
        const [result, setResult] = React.useState(null)
        // 清理触发的**草稿**（改了还没保存的那一份）；服务端值只在草稿还是空的时候灌进来
        const [draft, setDraft] = React.useState(null)

        function readStatus() {
          if (!panel.available()) {
            setResult({ kind: 'err', text: panel.note() || T.unavailable })
            return Promise.resolve()
          }
          setBusy('scan')
          return panel.status().then(function (value) {
            setAudit(value)
            setDraft(function (current) {
              if (current) return current
              const schedule = value && value.schedule
              return {
                trigger: schedule && schedule.trigger === 'scheduled' ? 'scheduled' : 'manual',
                days: schedule && schedule.intervalDays ? schedule.intervalDays : 1,
              }
            })
            setResult(null)
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        React.useEffect(function () {
          void readStatus()
        }, [])

        function runPlan(request) {
          setBusy('plan')
          return panel.clean(request).then(function (value) {
            setPlan(value)
            setResult(null)
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        function runApply(request) {
          setBusy('apply')
          return panel.clean(request).then(function (value) {
            setPlan(null)
            setResult({ kind: 'ok', text: value.message })
            return readStatus()
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        function runRestore(batch) {
          setBusy('restore:' + batch)
          return panel.restore({ batch: batch }).then(function (value) {
            setResult({ kind: value.failed ? 'err' : 'ok', text: value.message })
            return readStatus()
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        function runPurge(batch) {
          setBusy('purge:' + batch)
          return panel.purge({ batch: batch, confirm: true }).then(function (value) {
            setArmedPurge(null)
            setResult({ kind: 'ok', text: value.message })
            return readStatus()
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        /** 保存"清理触发"。**保存本身不清理任何东西**：真正动手是定时器的事（或「清理安全档」那个按钮）。 */
        function saveSchedule() {
          if (!draft) return Promise.resolve()
          setBusy('schedule')
          return panel.saveSchedule({ cleanTrigger: draft.trigger, cleanIntervalDays: draft.days }).then(function (value) {
            setResult({ kind: 'ok', text: value.message })
            return readStatus()
          }).catch(function (error) {
            setResult({ kind: 'err', text: messageOf(error) })
          }).then(function () { setBusy(null) })
        }

        const counts = (audit && audit.counts) || { safe: 0, confirm: 0 }
        const items = (audit && audit.items) || []
        const batches = (audit && audit.batches) || []
        const schedule = (audit && audit.schedule) || null
        const disabled = busy !== null || !panel.available()
        const children = []

        children.push(React.createElement('div', { key: 'head', style: S.title }, T.title))
        children.push(React.createElement('div', { key: 'intro', style: S.intro }, T.intro))

        // ① 概况 + 动作
        children.push(React.createElement('div', { key: 'summary', style: S.section },
          React.createElement('div', { style: S.row },
            React.createElement('button', {
              style: disabled ? Object.assign({}, S.btn, { opacity: 0.5 }) : S.btn,
              disabled: disabled,
              onClick: function () { void readStatus() },
            }, busy === 'scan' ? T.scanning : T.scan),
            React.createElement('button', {
              style: disabled ? Object.assign({}, S.btn, { opacity: 0.5 }) : S.btnPrimary,
              disabled: disabled,
              onClick: function () { void runPlan({ kinds: ['dangling-link', 'old-install-log'] }) },
            }, T.cleanSafe),
          ),
          React.createElement('div', { style: S.row },
            React.createElement('span', null, T.safe + '：' + counts.safe + ' 项'),
            React.createElement('span', { style: S.muted }, '｜'),
            React.createElement('span', null, T.confirm + '：' + counts.confirm + ' 项'),
            React.createElement('span', { style: S.muted }, '｜'),
            React.createElement('span', null, T.batches + '：' + ((audit && audit.quarantine && audit.quarantine.batches) || 0) + ' 批／' + formatBytes((audit && audit.quarantine && audit.quarantine.bytes) || 0)),
          ),
          audit && audit.home ? React.createElement('div', { style: S.detail }, T.home + '：' + audit.home) : null,
        ))

        // ② 清理触发：手动（默认）/ 定时（固定档位）。保存**不会**顺手清任何东西。
        if (draft) {
          const tiers = (schedule && schedule.intervalTiers && schedule.intervalTiers.length) ? schedule.intervalTiers : [1, 3, 7]
          const option = function (key, label, on) {
            return React.createElement('button', {
              key: key,
              style: disabled ? Object.assign({}, S.btn, { opacity: 0.5 }) : (on ? S.btnOn : S.btn),
              disabled: disabled,
              onClick: function () { setDraft({ trigger: key, days: draft.days }) },
            }, label)
          }
          children.push(React.createElement('div', { key: 'trigger', style: S.section },
            React.createElement('div', { style: S.title }, T.trigger),
            React.createElement('div', { style: S.row },
              option('manual', T.triggerManual, draft.trigger === 'manual'),
              option('scheduled', T.triggerScheduled, draft.trigger === 'scheduled'),
            ),
            React.createElement('div', { style: S.detail }, draft.trigger === 'scheduled' ? T.triggerScheduledHint : T.triggerManualHint),
            draft.trigger === 'scheduled'
              ? React.createElement('div', { style: S.row }, tiers.map(function (days) {
                return React.createElement('button', {
                  key: 'd' + days,
                  style: disabled ? Object.assign({}, S.btn, { opacity: 0.5 }) : (draft.days === days ? S.btnOn : S.btn),
                  disabled: disabled,
                  onClick: function () { setDraft({ trigger: draft.trigger, days: days }) },
                }, T.every + ' ' + days + ' ' + T.dayUnit)
              }))
              : null,
            React.createElement('div', { style: S.row },
              React.createElement('button', {
                style: disabled ? Object.assign({}, S.btn, { opacity: 0.5 }) : S.btnPrimary,
                disabled: disabled,
                onClick: function () { void saveSchedule() },
              }, T.save),
            ),
            schedule ? React.createElement('div', { style: S.detail },
              T.lastRun + '：' + (schedule.lastRunAt ? shortTime(schedule.lastRunAt) + '（' + scheduleResultLabel(schedule) + '）' : T.neverRun)
              + '｜' + T.nextDue + '：' + (schedule.nextDueAt ? shortTime(schedule.nextDueAt) : '—')
              + '｜' + T.totalRuns + '：' + schedule.runs + ' ' + T.times,
            ) : null,
            schedule && schedule.paused ? React.createElement('div', { style: S.detail }, T.pausedNote) : null,
            schedule ? React.createElement('div', { style: S.detail },
              T.boundedNote + schedule.maxTargetsPerRun + T.boundedNote2 + Math.round(schedule.maxBytesPerRun / 1024 / 1024) + T.boundedNote3 + schedule.runsDir,
            ) : null,
          ))
        }

        // ③ 清理计划（先看再按）
        if (plan) {
          children.push(React.createElement('div', { key: 'plan', style: S.section },
            React.createElement('div', { style: S.block }, plan.message),
            React.createElement('div', { style: S.row },
              React.createElement('button', {
                style: S.btnPrimary,
                disabled: busy !== null || !plan.items,
                onClick: function () { void runApply({ kinds: ['dangling-link', 'old-install-log'] }) },
              }, T.confirmClean),
              React.createElement('button', {
                style: S.btn,
                disabled: busy !== null,
                onClick: function () { setPlan(null) },
              }, T.cancel),
            ),
          ))
        }

        // ④ 审计结果
        children.push(React.createElement('div', { key: 'items', style: S.section },
          items.length
            ? React.createElement('div', { style: S.list }, items.map(function (item, index) {
              return React.createElement('div', { key: 'i' + index, style: S.item },
                React.createElement('div', { style: S.itemTop },
                  React.createElement('span', { style: Object.assign({}, S.tag, item.tier === 'safe' ? { borderColor: 'rgba(64,160,96,0.6)' } : {}) }, item.tier),
                  React.createElement('span', null, item.label + (item.count > 1 ? '（' + item.count + ' 个）' : '')),
                  item.bytes ? React.createElement('span', { style: S.detail }, formatBytes(item.bytes)) : null,
                ),
                React.createElement('div', { style: S.detail }, item.detail),
              )
            }))
            : React.createElement('div', { style: S.muted }, audit ? T.noItems : T.busy),
          audit && audit.truncated ? React.createElement('div', { style: S.detail }, T.truncated) : null,
        ))

        // ⑤ 隔离区批次
        children.push(React.createElement('div', { key: 'batches', style: S.section },
          React.createElement('div', { style: S.title }, T.batches),
          batches.length
            ? React.createElement('div', null, batches.map(function (batch) {
              return React.createElement('div', { key: batch.id, style: S.item },
                React.createElement('div', { style: S.itemTop },
                  React.createElement('span', null, batch.id),
                  React.createElement('span', { style: S.detail }, (batch.count === null ? '内容不认识' : batch.count + ' 项／' + formatBytes(batch.bytes)) + (batch.note ? '，' + batch.note : '')),
                ),
                React.createElement('div', { style: S.row },
                  React.createElement('button', {
                    style: S.btn,
                    disabled: disabled,
                    onClick: function () { void runRestore(batch.id) },
                  }, T.restore),
                  React.createElement('button', {
                    style: S.btnDanger,
                    disabled: disabled,
                    onClick: function () {
                      if (armedPurge === batch.id) void runPurge(batch.id)
                      else setArmedPurge(batch.id)
                    },
                  }, armedPurge === batch.id ? T.purgeArmed : T.purge),
                ),
              )
            }))
            : React.createElement('div', { style: S.muted }, T.noBatches),
          React.createElement('div', { style: S.detail }, T.purgeHint),
        ))

        if (result) {
          children.push(React.createElement('div', { key: 'result', style: result.kind === 'ok' ? S.ok : S.err }, result.text))
        }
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
      //    $mount 是异步的、卸载可能先到，所以要自己处理这个竞态（与 git-backup 同款）。
      ctx.effect(function () {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async function () {
          try {
            mounted = await ctx.remote.$mount(REMOTE)
          } catch (error) {
            holder.note = messageOf(error)
            console.error('[residue] remote.$mount 失败（宿主半边可能还没注册 residue 的 typert invocations）：', error)
          }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return function () {
          unloaded = true
          if (!pending) void (mounted && mounted())
        }
      }, 'residue: remote contribution')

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
          id: 'residue',
          order: 260,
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
