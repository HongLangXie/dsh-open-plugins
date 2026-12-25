/**
 * git-backup 的客户端半边：设置里的一页（仓库 / 分支 / 令牌 / 自动备份 / 检测 / 三个动作）。
 *
 * 形态：惰性 CJS 工厂，登记到 `window.__ModuleLoader__.load`；文件被求值时只登记工厂。
 * 没有 import / export 语句；React 由宿主基座提供（不打包、不装依赖）；不用 JSX，一律 `React.createElement`。**只准 `require('react')`**（别的模块在浏览器里取不到，会让整个应用起不来）。
 *
 * 「客户端怎么调宿主」：`ctx.remote.$mount(贡献项)` 提交描述符 → `ctx.inject(['remote.gitBackup'])`
 * 等命名空间就绪 → 调用返回 `{ok,value}|{ok,error}` 信封，先 `unwrap` 再读业务值。
 * 两侧描述符必须**一一对应**（有测试逐字段比对）；静态 bundle 里**没有** `host.call` 这个名字。
 * 两条踩过的坑：**strict codec 必须有 `create()` 工厂**（见下面 strictCodec 的注释）；mount 到宿主就绪之间有一小段窗口，用退避重试覆盖，并配一个「重新检测」。
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-git-backup',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // 宿主基座提供；插件不打包、不装依赖（reference A.1）。
    const React = require('react')

    // 远程命名空间：宿主半边必须用同一个名字 reflect.provide，客户端才能 inject 到它。
    const NS = 'gitBackup'
    const PKG = 'dsh-plugin-git-backup'
    const SECTION = 'settings.section'

    // ---------- 文案（中文；本页不引 locale 服务——settings.section 不要求，label 用 thunk 即可） ----------
    const T = {
      nav: '备份', title: '远程备份（git）', reload: '重新检测', autoTitle: '自动备份',
      // 占位符里**只写真正的远端写法**：写成 `git+https://…` 会被 checkConfigured 判成"不是 git 远端"，
      // 而占位符本来就该是"照抄就能用"的样子（这条坑真机踩过）。
      repo: '仓库地址', repoPlaceholder: 'https://gitee.com/you/dsh-backup.git',
      branch: '分支名', branchPlaceholder: 'main',
      configHint: '改动会自动保存（宿主半边可用时）。仓库地址写完整 URL，gitee / github 都一样。',
      sessions: '备份会话正文', sessionsHint: '默认开。会话是备份里唯一的大头（本机约 55 MB，其余不到 1 MB）：不打算换机搬会话就关掉，备份只剩几百 KB。备份是**镜像**语义——关掉后远端已有的 sessions/ 会在下一次备份时被删掉。',
      credentials: '包含凭据文件', credentialsHint: '默认关闭。`.credentials.yaml` 里是**明文密钥**（API Key / 令牌）：打开后它会随备份一起进 **git 历史**，任何能读这个仓库的人都能看到，而且提交一旦推上去就删不干净了。只有确实要连凭据一起换机时才打开。', webview: '包含 webview 数据', webviewHint: '默认关闭。`webview/sessions.json` 里是各站**明文 cookie + localStorage**、`library.json` 是站点/历史/收藏：打开后相当于"Edge 的账户同步"，换机也带过去；但它会随备份进 **git 历史**，所以只该推到私有仓库。与上面的凭据开关互不影响。',
      token: '令牌', tokenSet: '已设置', tokenUnset: '未设置', tokenUnknown: '未知',
      tokenPlaceholder: '粘贴令牌后点「设置」；令牌不会回显，也不会进备份', tokenSave: '设置', tokenClear: '清除',
      actions: '操作', backup: '备份（覆盖式）', snapshot: '固化快照', restore: '恢复',
      check: '检测', checkResult: '检测结果', save: '保存',
      saveHint: '也可以直接点「保存」立刻写入（不用等自动保存；自动保存会在改完后约 0.6 秒写入一次）',
      createBranch: '创建该分支', createBranchConfirm: '确认创建该分支',
      busy: '处理中…', status: '状态', plan: '将要做什么',
      noPlan: '还没有计划预览。点一个动作按钮，会先给你看它将要做的改动，再点一次才真的执行。',
      last: '最近一次', machine: '本机', never: '从未', remoteTip: '远端',
      // 自动备份
      autoBackup: '启用自动备份', autoInterval: '间隔（分钟）', autoDaily: '每天一次',
      autoMode: '提交方式', autoSkip: '内容没变就跳过', autoOff: '暂停', autoResume: '重新启用',
      autoModeRolling: '覆盖式（提交数不涨）', autoModePin: '固化快照（每次加一条）',
      autoHint: '间隔按**运行时间**计时：DSH 一启动就从零算，每运行这么久自动备份一次（0 = 不按间隔）。'
        + '「每天一次」是本地日期变了就补一次，兜住"一天开好几次、每次都不够一个间隔"的情况。'
        + '自动备份走的是和手动按钮同一条路（公开仓库照样拒推）；连错 3 次会自己暂停并写明原因。',
      offline: '宿主半边还没提供 remote.gitBackup 服务，当前是**只读降级**模式：',
      readFailed: '读取状态失败：',
      offlineHint: '补齐办法：宿主半边用 ctx.typert.register + ctx.reflect.provide(\'gitBackup\', service) 暴露同名服务，invocations 与本文件的 REMOTE 描述符一一对应。',
    }

    // ---------- 远程描述符 ----------
    // 客户端提交的 codec 必须是 **strict**，而 strict 的形状由宿主 `typert` 服务的类型定义**逐字**规定：
    //   TypertCodec = { mode:'strict'; typeSymbol:string; create: () => TypertSchema; decode?; encode? }
    //                | { mode:'src-json' }
    //   TypertSchema = { parse(value: unknown): Output }
    // 注意 `create` 是**必须的**，而且 schema 要由它**返回**（不是直接挂在 codec 上）。
    // 少写 create 的症状：$mount 失败 → 整页进入只读降级，报 `result strict codec has no create() factory`
    // （这个错真在真机上出现过；契约是从宿主 Service 探查器里读到的，不是猜的。）
    // 这里用"原样 parse"的替身，不引 zod 之类运行时。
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

    // 参数名就是过线的具名 args（wire = name），宿主收到的对象字段与它一一对应。
    // 长动作（preview / backup / snapshot / restore）声明 cancellation，宿主方法第一个形参是 signal。
    function descriptor(method, parameters, cancellation) {
      return Object.freeze({
        id: PKG + '#' + NS + '/' + method,
        service: NS,
        namespace: NS,
        method: method,
        invocation: Object.freeze({ kind: 'direct' }),
        parameters: Object.freeze(parameters.map(function (name) {
          return Object.freeze({ name: name, wire: name, source: 'json', codec: strictCodec(TYPE_SYMBOL) })
        })),
        ...(cancellation ? { cancellation: Object.freeze({ parameter: 'signal' }) } : {}),
        result: strictCodec(TYPE_SYMBOL),
      })
    }

    /**
     * 这一组就是宿主半边必须实现的接口（宿主那一半不存在时页面走只读降级）。
     * 方法名与参数名必须与 `panelInvocations()` 逐字段一致（有契约测试比对）：
     * status / saveConfig({..}) / setToken(token) / clearToken / check / createBranch(message) /
     * preview(action) / backup / snapshot / restore / resumeAuto / suspendAuto。
     * 返回值一律是 `{ ok: true, value }` 或 `{ ok: false, error: { code, message, details? } }` 信封。
     */
    const REMOTE = Object.freeze({
      package: PKG,
      descriptors: Object.freeze([
        descriptor('status', []), descriptor('saveConfig', ['config']),
        descriptor('setToken', ['token']), descriptor('clearToken', []),
        descriptor('check', [], true), descriptor('createBranch', ['message'], true),
        descriptor('preview', ['action'], true), descriptor('backup', [], true),
        descriptor('snapshot', [], true), descriptor('restore', [], true),
        descriptor('resumeAuto', []), descriptor('suspendAuto', []),
      ]),
    })

    function messageOf(error) {
      if (!error) return '未知错误'
      if (error.message) return String(error.message)
      return String(error)
    }

    function unwrap(result) {   // 网关包一层，宿主老版本可能自己又包一层（0.2.2 双层信封事故）：两种都认，循环剥
      let value = result
      while (value && typeof value === 'object' && value.ok === true && 'value' in value) value = value.value
      if (!value) throw new Error('宿主返回了空响应')
      if (typeof value === 'object' && value.ok === false) {
        const err = value.error
        let detail = (err && (err.code || '?')) + '：' + (err && (err.message || ''))
        if (err && err.details && Object.keys(err.details).length) detail += ' ' + JSON.stringify(err.details)
        throw new Error(detail)
      }
      return value
    }

    // ---------- 面板：组件只认这一层，宿主在不在由 available() 说了算 ----------
    function makePanel(holder) {
      function remote() {
        const service = holder.service
        if (!service) {
          throw new Error(holder.note
            ? '宿主半边不可用：' + holder.note
            : '宿主半边尚未提供 remote.' + NS + ' 服务（当前的只读降级模式）')
        }
        return service
      }
      // 包一层 Promise：服务缺失时是**拒绝**而不是同步抛出，免得在 React 事件里直接炸掉整页。
      function call(fn) {
        return Promise.resolve().then(function () {
          return fn(remote())
        }).then(unwrap)
      }
      // 面板 API 只是一层转发：方法名与 REMOTE 的描述符同名，测试用桩服务替换 holder.service 即可。
      const api = {
        available: function () { return holder.service !== null },
        note: function () { return holder.note },
      }
      for (const method of ['status', 'saveConfig', 'setToken', 'clearToken', 'check', 'createBranch', 'preview',
        'backup', 'snapshot', 'restore', 'resumeAuto', 'suspendAuto']) {
        api[method] = function () {
          const args = Array.prototype.slice.call(arguments)
          return call(function (service) { return service[method].apply(service, args) })
        }
      }
      return api
    }

    // ---------- 样式（普通内联样式，不走主题 token，和实测样本一致；一个键一行太费行数，短的合并） ----------
    const S = {
      wrap: { padding: '4px 2px', fontSize: 13, lineHeight: 1.55 },
      section: { marginBottom: 14 }, muted: { opacity: 0.65, fontSize: 12, margin: '2px 0' },
      title: { fontSize: 13, fontWeight: 600, margin: '0 0 8px', opacity: 0.9 },
      row: { marginBottom: 8, display: 'flex', alignItems: 'center', gap: 8 },
      label: { width: 96, flex: '0 0 96px', opacity: 0.75 },
      input: { flex: 1, minWidth: 0, padding: '5px 8px', fontSize: 13, background: 'transparent', color: 'inherit',
        border: '1px solid rgba(128,128,128,0.35)', borderRadius: 6, outline: 'none' },
      hint: { opacity: 0.6, fontSize: 12, margin: '2px 0 10px' },
      btn: { padding: '6px 14px', fontSize: 13, borderRadius: 6, cursor: 'pointer',
        border: '1px solid rgba(128,128,128,0.4)', background: 'transparent', color: 'inherit' },
      btnPrimary: { borderColor: 'rgba(90,140,255,0.7)' }, btnRow: { display: 'flex', gap: 8, flexWrap: 'wrap' },
      tokenState: { opacity: 0.8, fontSize: 12.5, minWidth: 52 },
      linkish: { marginLeft: 8, fontSize: 11, opacity: 0.6, cursor: 'pointer', textDecoration: 'underline' },
      block: { marginTop: 10, padding: '8px 10px', borderRadius: 6, fontSize: 12.5, whiteSpace: 'pre-wrap',
        border: '1px solid rgba(128,128,128,0.3)', wordBreak: 'break-all', fontFamily: 'ui-monospace, monospace' },
      err: { borderColor: 'rgba(230,90,90,0.6)', color: '#e88585' },
      ok: { borderColor: 'rgba(90,180,120,0.5)', color: '#8fcf9f' },
    }

    const ACTION_LABEL = { backup: T.backup, snapshot: T.snapshot, restore: T.restore, auto: T.autoTitle }

    /** 表单空壳：状态读回来之前用户就能打字（读状态要连远端）；默认值与宿主 settings 一致。 */
    const EMPTY_FORM = { repo: '', branch: '', includeSessions: true, includeCredentials: false, includeWebview: false, autoBackup: true, autoIntervalMinutes: '60', autoDaily: true, autoMode: 'rolling', autoSkipUnchanged: true }

    /** 自动备份"为什么跑/不跑"的人话（与宿主工具同一套口径，见 src/tools.js）。 */
    const AUTO_REASON = {
      daily: '每日一次到点（现在就动手）', interval: '间隔到点（现在就动手）',
      'not-due': '还没到点', 'min-gap': '距上次自动备份不足最短间隔（10 分钟）',
      disabled: '总开关是关的', 'not-configured': '还没配好仓库/分支',
      paused: '已暂停（连续失败到上限）', busy: '上一次还在跑',
      'no-trigger': '两条触发条件都关着（间隔 0 + 每日关）',
    }
    const AUTO_RESULT = { ok: '成功', skipped: '跳过（内容没变）', failed: '失败' }

    function blockStyle(kind) {
      return kind === 'err' ? Object.assign({}, S.block, S.err) : kind === 'ok' ? Object.assign({}, S.block, S.ok) : S.block
    }

    // ---------- 设置页组件 ----------
    function GitBackupSection(props) {
      const panel = props.panel
      // 首次读状态的退避重试间隔（毫秒）。测试传更短的数组来压缩等待，生产走默认值。
      const retryDelays = props.retryDelays || [800, 1600, 2400]

      // 所有 hook 必须在任何提前 return 之前无条件调用（顺序不能变）。
      const [status, setStatus] = React.useState(null)
      const [form, setForm] = React.useState(EMPTY_FORM)
      const [tokenInput, setTokenInput] = React.useState('')
      const [busy, setBusy] = React.useState(null)
      const [result, setResult] = React.useState(null)
      const [plan, setPlan] = React.useState(null)          // { action, text } —— "将要做什么"
      const [degraded, setDegraded] = React.useState(null)  // 宿主不可用时的说明
      const [checked, setChecked] = React.useState(null)    // 「检测」的结果
      const [armBranch, setArmBranch] = React.useState(false) // 「创建该分支」是否已问过一句
      const [saveNote, setSaveNote] = React.useState(null)   // 自动保存的结果（成功也要说一句，否则用户以为没保存）

      const formRef = React.useRef(EMPTY_FORM)
      const dirtyRef = React.useRef(false)
      const saveTimerRef = React.useRef(null)
      const closedRef = React.useRef(false)
      // touched = 用户改过哪些字段；loaded = 状态是否读回来过。两者决定"这次自动保存发什么"：只发改过的字段，否则空表单的默认值会把刚打的字和盘上已有的配置一起冲掉（设计文档第九节）。
      const touchedRef = React.useRef(new Set())
      const loadedRef = React.useRef(false)

      function commitForm(next) {
        formRef.current = next
        setForm(next)
      }

      /** 保存结果 → 要显示的那句话（宿主会在"存下来了、但还缺仓库/分支"时说清缺什么，原样给人看）。 */
      function saveNoteOf(value) {
        const message = (value && value.message) || '已保存'
        return { kind: /没配置好|缺/.test(message) ? 'warn' : 'ok', text: message }
      }

      /** 立刻保存（去抖到点、或页面卸载时）。成功/失败都上屏：静默成功会让人以为"没保存"。 */
      function saveNow() {
        saveTimerRef.current = null
        if (!dirtyRef.current || !formRef.current) return
        dirtyRef.current = false
        const f = formRef.current
        // 间隔是**数字**：空输入框 = 0（不按间隔来），而不是 NaN（NaN 过线会变成 null，宿主只能当默认值）
        const minutes = f.autoIntervalMinutes === '' ? 0 : Number(f.autoIntervalMinutes)
        const all = {
          repo: f.repo, branch: f.branch, includeSessions: f.includeSessions === true, includeCredentials: f.includeCredentials === true, includeWebview: f.includeWebview === true,
          autoBackup: f.autoBackup === true, autoIntervalMinutes: Number.isFinite(minutes) ? minutes : 0,
          autoDaily: f.autoDaily === true, autoMode: f.autoMode === 'pin' ? 'pin' : 'rolling',
          autoSkipUnchanged: f.autoSkipUnchanged === true,
        }
        const patch = {}
        if (loadedRef.current) Object.assign(patch, all)
        else for (const key of touchedRef.current) if (key in all) patch[key] = all[key]
        if (!Object.keys(patch).length) return
        panel.saveConfig(patch).then(function (value) {
          if (!closedRef.current) setSaveNote(saveNoteOf(value))
        }).catch(function (e) {
          if (!closedRef.current) setSaveNote({ kind: 'err', text: '保存配置失败：' + messageOf(e) })
        })
      }

      function scheduleSave() {
        dirtyRef.current = true
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        saveTimerRef.current = setTimeout(saveNow, 600)
      }

      /** 显式「保存」：不去抖，立刻写入（使用者要的是一个能马上按的键，而不是"等 0.6 秒"）。 */
      function doSave() { dirtyRef.current = true; saveNow() }

      function refresh() {
        setDegraded(null)
        setResult(null)
        setPlan(null)
        setChecked(null)
        setArmBranch(false)
        setSaveNote(null)
        touchedRef.current = new Set()
        loadedRef.current = false
        let attempt = 0
        function tryOnce() {
          attempt += 1
          panel.status().then(function (s) {
            if (closedRef.current) return
            setStatus(s)
            const auto = (s && s.auto) || {}
            const loaded = {
              repo: (s && s.repo) || '', branch: (s && s.branch) || '',
              includeCredentials: (s && s.includeCredentials) === true, includeWebview: (s && s.includeWebview) === true, includeSessions: (s && s.includeSessions) !== false,
              autoBackup: auto.enabled === true, autoDaily: auto.daily === true,
              autoIntervalMinutes: String(auto.intervalMinutes === undefined ? 60 : auto.intervalMinutes),
              autoMode: auto.mode === 'pin' ? 'pin' : 'rolling',
              autoSkipUnchanged: auto.skipUnchanged !== false,
            }
            // 读状态要连远端：这期间用户改过的字段必须保留，否则刚打的字会被服务端值悄悄换回去。也**不许**清 dirtyRef —— 那是"改了但还没存"，清掉等于把这次改动丢掉。
            const current = formRef.current
            for (const key of touchedRef.current) if (key in loaded) loaded[key] = current[key]
            commitForm(loaded)
            loadedRef.current = true
          }).catch(function (e) {
            if (closedRef.current) return
            // $mount 是异步的，宿主那半边就绪前有一小段窗口：退避重试，不要一上来就报错。retryDelays 是测试压缩等待用的缝（生产路径永远走默认值）。
            const delay = retryDelays[attempt - 1]
            if (delay !== undefined) setTimeout(tryOnce, delay)
            else setDegraded(messageOf(e))
          })
        }
        tryOnce()
      }

      React.useEffect(function () {
        // 卸载后异步回调不许再 setState；这里显式复位，是为了让 React 严格模式下"挂载 → 清理 → 再挂载"的第二次挂载仍然能收结果（否则页面会一直卡在"处理中"）。
        closedRef.current = false
        refresh()
        return function () {
          closedRef.current = true
          // 刚打完字就切走页面：去抖还没到点。这里补发一次，别让"改了没保存"再发生。
          if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveNow() }
        }
      }, [])

      function updateField(key, value) {
        const next = Object.assign({}, formRef.current)
        next[key] = value
        touchedRef.current.add(key)
        commitForm(next)
        setSaveNote({ kind: 'pending', text: '有改动，正在自动保存…' })   // 一改就上屏，别让人以为"没存"
        scheduleSave()
      }

      /**
       * 所有"点一下会干活"的动作都从这里进：置忙 → 调用 → 显示结果 → 刷新状态。
       * `which` 是按钮上的忙标记，`label` 是给用户看的动作名（失败信息里要用）。单独一层是为了**绝不把异常扔进 React 事件**（那样整页会白屏），也为了少写四遍同一段。
       */
      function run(which, label, invoke) {
        setBusy(which)
        setResult(null)
        setPlan(null)
        return Promise.resolve().then(invoke).then(function (value) {
          if (closedRef.current) return
          setResult({ kind: 'ok', text: (value && value.message) || (label + '完成') })
          return panel.status().then(function (s) {
            if (!closedRef.current) setStatus(s)
          }).catch(function (e) {
            // Not silent: the action ran, but the follow-up read did not - say both.
            if (closedRef.current) return
            const head = (value && value.message) ? value.message + '；' : ''
            setResult({ kind: 'info', text: head + '状态刷新失败：' + messageOf(e) })
          })
        }).catch(function (e) {
          if (!closedRef.current) setResult({ kind: 'err', text: label + '失败：' + messageOf(e) })
        }).finally(function () {
          if (!closedRef.current) setBusy(null)
        })
      }

      // 设计契约（docs/设计/远程备份插件.md 六.5）：每个动作先出计划，再动手。
      // 所以第一次点按钮只拉预览，同一个按钮再点一次才执行。
      function act(action) {
        const label = ACTION_LABEL[action]
        if (!plan || plan.action !== action) {
          setBusy(action)
          setResult(null)
          panel.preview(action).then(function (value) {
            if (closedRef.current) return
            setPlan({ action: action, text: (value && value.text) || '' })
            setResult({ kind: 'info', text: '上面是「' + label + '」将要做的改动；确认无误再点一次同一个按钮才会真的执行。' })
          }).catch(function (e) {
            if (!closedRef.current) setResult({ kind: 'err', text: '取计划失败：' + messageOf(e) })
          }).finally(function () {
            if (!closedRef.current) setBusy(null)
          })
          return
        }
        return run(action, label, function () { return panel[action]() })
      }

      /** 「检测」：只读地问一次仓库与分支（地址/令牌不对、分支名写错，不真推一次是看不出来的）。 */
      function doCheck() {
        setArmBranch(false)
        setChecked(null)
        return run('check', '检测', function () {
          return panel.check().then(function (value) {
            setChecked(value)
            return { message: (value && value.message) || '检测完成' }
          })
        })
      }

      /** 「创建该分支」：先问一句（第一次点击只是变成确认态），确认后才真的用一次备份把它创建出来。 */
      function doCreateBranch() {
        if (!armBranch) {
          setArmBranch(true)
          setResult({ kind: 'info', text: '再点一次「创建该分支」就会用一次覆盖式备份把分支建出来（这会往远端写第一条提交）。' })
          return undefined
        }
        return run('branch', '创建分支', function () {
          setArmBranch(false)
          return panel.createBranch('创建分支 ' + ((form && form.branch) || ''))
        })
      }

      /** 令牌：写完立刻清空输入框（**绝不回显**）。 */
      function saveToken() {
        if (!tokenInput) {
          setResult({ kind: 'err', text: '输入框是空的，没有可设置的令牌。' })
          return undefined
        }
        return run('token', '设置令牌', function () {
          return panel.setToken(tokenInput).then(function (value) {
            setTokenInput('')
            return value
          })
        })
      }

      function clearToken() {
        return run('token', '清除令牌', function () { return panel.clearToken() })
      }

      // ---------- 渲染 ----------
      // 极小的 helper 收口重复结构（一行一项、一行一个按钮）：不然 60 多次 createElement 会撑破 600 行上限。
      const el = React.createElement
      const available = panel.available()
      const locked = !available || busy !== null
      const st = status || {}
      const children = []
      const section = (key, ...kids) => el('div', { key, style: S.section }, ...kids)
      const row = (key, ...kids) => el('div', { key, style: S.row }, ...kids)
      const muted = (key, text) => el('div', { key, style: S.muted }, text)
      const hint = (key, text) => el('div', { key, style: S.hint }, text)
      const label = (text) => el('span', { style: S.label }, text)
      const btn = (key, text, onClick, primary) => el('button', {
        key, style: primary ? Object.assign({}, S.btn, S.btnPrimary) : S.btn, disabled: locked, onClick,
      }, text)
      const field = (key, text, inputProps) => row(key, label(text),
        el('input', Object.assign({ style: S.input, disabled: locked }, inputProps)))
      const check = (key, text, on, onChange) => row(key, label(text), el('input', {
        type: 'checkbox', checked: Boolean(on), disabled: locked, onChange: (ev) => onChange(ev.target.checked),
      }))
      const select = (key, text, value, options, onChange) => row(key, label(text),
        el('select', { style: S.input, value: value, disabled: locked, onChange: (ev) => onChange(ev.target.value) },
          options.map(([optionValue, optionText]) => el('option', { key: optionValue, value: optionValue }, optionText))))
      const busyLabel = (which, text) => (busy === which ? T.busy : text)
      // 保存状态的颜色：ok 绿 / warn 橙 / err 红 / pending 与没改过 = 灰（inherit）。
      const saveStyle = Object.assign({}, S.hint, { color: saveNote ? ({ ok: '#8fcf9f', warn: '#e8b585', err: '#e88585' }[saveNote.kind] || 'inherit') : 'inherit' })

      children.push(el('div', { key: 'title', style: S.title }, T.title,
        el('span', { style: S.linkish, onClick: refresh }, T.reload)))
      // 结果横幅放在**标题下方**：这页有 60 多个控件，错误印在最底部等于"这个按钮什么都没做"。
      if (result) children.push(el('div', { key: 'result', style: blockStyle(result.kind) }, result.text))
      if (degraded) children.push(el('div', { key: 'offline', style: Object.assign({}, S.block, S.err) },
        panel.available() ? T.readFailed + degraded : T.offline + degraded + '\n' + T.offlineHint))

      // ① 配置：仓库地址 + 分支 + 要带哪些东西（会话正文 / 凭据文件）
      children.push(section('config',
        field('repo', T.repo, { type: 'text', value: form.repo, placeholder: T.repoPlaceholder, onChange: (ev) => updateField('repo', ev.target.value) }),
        field('branch', T.branch, { type: 'text', value: form.branch, placeholder: T.branchPlaceholder, onChange: (ev) => updateField('branch', ev.target.value) }),
        check('sessions', T.sessions, form.includeSessions, (v) => updateField('includeSessions', v)), hint('sessionsHint', T.sessionsHint),
        check('credentials', T.credentials, form.includeCredentials, (v) => updateField('includeCredentials', v)),
        hint('credentialsHint', T.credentialsHint), hint('configHint', T.configHint),
        check('webview', T.webview, form.includeWebview, (v) => updateField('includeWebview', v)), hint('webviewHint', T.webviewHint),
        row('saveRow', btn('saveConfig', T.save, doSave, true),
          el('span', { style: saveStyle }, saveNote ? saveNote.text : T.saveHint)),
        // 这一行只认宿主 status（st），**不认表单**：退出再进来表单可能是空的，盘上存了什么要让 status 说话。
        muted('effective', status ? '当前生效：仓库 ' + (st.repo || '（未设置）') + '；分支 ' + ((st.effectiveBranch || st.branch) || '（未设置）') + (st.scene ? '（场景：' + (st.scene.name || st.scene.id) + '，只备份当前场景）' : '') + '；自动备份 ' + (st.auto && st.auto.enabled ? '开' : '关') + (st.configured ? '；状态：已配置 ✓' : '；状态：未配置（' + (st.configMessage || '') + '）') : '读取中…'),
      ))

      // ② 自动备份：触发条件（间隔按**运行时间**计 + 本地日期变了补一次）+ 最近一次结果
      const auto = st.auto || null
      const autoPaused = Boolean(auto && auto.paused)
      const autoLines = auto ? [
        '现在：' + (AUTO_REASON[auto.reason] || auto.reason || '未知'),
        '上次：' + (auto.lastRunAt || T.never) + (auto.lastResult ? '（' + (AUTO_RESULT[auto.lastResult] || auto.lastResult) + '）' : '') + (auto.lastMessage ? ' — ' + auto.lastMessage : ''),
        '下次到点：' + (auto.nextDueAt || '（没有排定）') + '；累计自动备份 ' + auto.runs + ' 次、跳过 ' + auto.skips + ' 次',
        autoPaused ? '⚠ 已暂停：' + (auto.pausedReason || '（没写原因）') + '（点上面的「重新启用」恢复）' : null,
      ].filter(Boolean) : []
      children.push(section('auto',
        el('div', { style: S.title }, T.autoTitle),
        // 暂停/重新启用是**动作**，要真按钮：连错到上限自动暂停后，这是人唯一能把它拉回来的地方（另一个入口是 git_backup_auto）
        el('div', { style: S.btnRow }, btn('autoToggle', busyLabel('auto', autoPaused ? T.autoResume : T.autoOff),
          () => run('auto', T.autoTitle, () => (autoPaused ? panel.resumeAuto() : panel.suspendAuto())))),
        check('autoOn', T.autoBackup, form.autoBackup, (v) => updateField('autoBackup', v)),
        field('autoInterval', T.autoInterval, { type: 'number', min: 0, max: 1440, value: form.autoIntervalMinutes, onChange: (ev) => updateField('autoIntervalMinutes', ev.target.value) }),
        check('autoDaily', T.autoDaily, form.autoDaily, (v) => updateField('autoDaily', v)),
        select('autoMode', T.autoMode, form.autoMode, [['rolling', T.autoModeRolling], ['pin', T.autoModePin]], (v) => updateField('autoMode', v)),
        check('autoSkip', T.autoSkip, form.autoSkipUnchanged, (v) => updateField('autoSkipUnchanged', v)),
        hint('autoHint', T.autoHint),
        ...autoLines.map((line, index) => muted('auto' + index, line)),
      ))

      // ② 令牌：只显示"已设置/未设置"，输入框永远是空的
      const tokenStateText = !status ? T.tokenUnknown : (st.tokenSet ? T.tokenSet : T.tokenUnset)
      children.push(section('token',
        row('tokenState', label(T.token), el('span', { style: S.tokenState }, tokenStateText)),
        row('tokenInput',
          el('input', { style: S.input, type: 'password', value: tokenInput, placeholder: T.tokenPlaceholder,
            disabled: busy !== null, autoComplete: 'off', onChange: (ev) => setTokenInput(ev.target.value) }),
          btn('save', T.tokenSave, saveToken, true), btn('clear', T.tokenClear, clearToken)),
      ))

      // ③ 动作：检测（只读）+ 三个会改东西的动作
      children.push(section('actions',
        el('div', { style: S.title }, T.actions),
        el('div', { style: S.btnRow },
          btn('check', busyLabel('check', T.check), doCheck),
          btn('backup', busyLabel('backup', T.backup), () => act('backup'), true),
          btn('snapshot', busyLabel('snapshot', T.snapshot), () => act('snapshot'), true),
          btn('restore', busyLabel('restore', T.restore), () => act('restore'), true)),
        hint('actionsHint', '三个动作都会先给预览：第一次点是看计划，第二次点才执行。'),
      ))

      // ③.5 检测结果：仓库通不通、分支在不在。分支不存在时给一个"要不要创建"的问句。
      if (checked) {
        const found = (checked.branches && checked.branches.length) ? checked.branches.join('、') : '（一个都没有）'
        const checkLines = [
          '仓库：' + checked.repoUrl,
          '可见性：' + (checked.visibility ? checked.visibility.verdict + '（' + checked.visibility.detail + '）' : '未知'),
          '远端分支：' + found,
          '分支 ' + checked.branch + '：' + (checked.branchExists ? '存在 ✓' : '不存在'),
        ]
        children.push(section('checked', el('div', { style: S.title }, T.checkResult),
          checkLines.map((line, index) => muted('c' + index, line)),
          checked.branchExists ? null : row('create',
            btn('createBtn', busyLabel('branch', armBranch ? T.createBranchConfirm : T.createBranch), doCreateBranch, armBranch)),
        ))
      }

      // ④ 状态：最近一次 + 将要做什么
      const statusLines = status ? [
        st.machine ? T.machine + '：' + st.machine : null,
        '分支：' + (form.branch || '（未设置）'),
        T.token + '：' + tokenStateText,
        T.last + '：' + (st.lastAction || T.never) + (st.lastTime ? '（' + st.lastTime + '）' : ''),
        st.lastResult ? '结果：' + st.lastResult : null,
        st.remoteTip ? T.remoteTip + '：' + st.remoteTip : null,
      ].filter(Boolean) : [T.busy]
      children.push(section('status', el('div', { style: S.title }, T.status),
        statusLines.map((line, index) => muted('line' + index, line)),
        el('div', { style: S.title }, T.plan),
        plan ? el('div', { style: S.block }, plan.text || '') : muted('noPlan', T.noPlan)))
      return el('div', { style: S.wrap }, children)
    }

    // ---------- 插件体 ----------
    const inject = ['slots', 'remote']

    function apply(ctx) {
      const holder = { service: null, note: null }
      const panel = makePanel(holder)

      // ① 提交本插件自己的 Host-for-Client 描述符（$mount 异步、卸载可能先到，竞态自己兜）。
      ctx.effect(function () {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async function () {
          try {
            mounted = await ctx.remote.$mount(REMOTE)
          } catch (error) {
            holder.note = messageOf(error)
            console.error('[git-backup] remote.$mount 失败（宿主半边可能还没注册 gitBackup 的 typert invocations）：', error)
          }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return function () {
          unloaded = true
          if (!pending) void (mounted && mounted())
        }
      }, 'git-backup: remote contribution')

      // ② 等命名空间就绪。服务不来就一直空着 —— 组件会走只读降级，页面照常出现。
      ctx.inject(['remote.' + NS], function (scope) {
        holder.service = scope.remote[NS]
        holder.note = null
      })

      // ③ 设置里加一页。list 槽位必填 id（app.asar 内 slots.register：list 只查 id），
      //    且 name 必须与 inject 的 key 完全一致；id 用 patch 的行 id（cordis.patch.yml）。
      ctx.slots.inject(SECTION, function () {
        return ctx.slots.register({
          name: SECTION, id: 'git-backup', order: 250,
          label: function () { return T.nav },   // thunk：每次投影重读
          inject: function () { return { panel: panel } },
        }, GitBackupSection)
      })
    }

    exports.apply = apply
    exports.inject = inject
    return exports
  },
})
