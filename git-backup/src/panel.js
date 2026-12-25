/**
 * 设置页的宿主半边：把 operations 暴露成**客户端能远程调用**的服务。
 *
 * 机制（照本机一个工作正常的插件 `dsh-simple-sync` 的写法，不是猜的）：
 *   宿主：`ctx.typert.register({ package, face:'host', invocations, model })` 声明接口，
 *         `ctx.reflect.provide('gitBackup', service)` 把实现挂上去；
 *   客户端：`ctx.remote.$mount(REMOTE)` 后 `ctx.inject(['remote.gitBackup'])` 拿到它。
 *
 * 两侧的描述符必须**一一对应**（id / service / namespace / method / 参数名）。
 * 客户端的 codec 是 `strict`（`$mount` 要求），宿主的 codec 是 `src-json`——
 * 这不是不一致：线上就是普通 JSON，客户端那边只做透传校验（见 client.js 顶部注释）。
 * **改了一边必须同时改另一边**。
 */
import {
  SETTING_KEYS,
  checkRemote,
  createBranch,
  describePlan,
  getStatus,
  previewBackup,
  pushBackup,
  removeToken,
  resumeAuto,
  restoreBackup,
  saveConfig,
  setToken,
  suspendAuto,
} from './operations.js'
// 信封要过网关的 `src-json` 编解码：返回值里混一个 `undefined` 字段，宿主就判"不是普通 JSON"，
// 页面上的按钮会变成一句看不懂的失败。边界上抹一遍（实现与 agent 工具共用同一份，见 tools.js）。
import { jsonSafe } from './tools.js'

/** 远程命名空间：客户端 `client.js` 里的 NS 必须与它一致。 */
export const PANEL_NAMESPACE = 'gitBackup'

/** 包名：描述符 id 的前缀。 */
export const PANEL_PACKAGE = 'dsh-plugin-git-backup'

/**
 * Bind a hand-written panel service to the Typert Remote gateway.
 *
 * DSH 0.2.x resolves a Remote receiver as a Cordis Service and then requires it
 * to carry a `typertRemote` binding whose `service` is that very object and whose
 * `serviceKey` / `namespace` name the Remote namespace
 * (`@deepseek-ai/dsh-api-gateway` `lib/index.js`, `validateBinding()` at :1698
 * and `readBinding()` at :1707, called before the method runs at :1194).
 * Generated services get the binding from `TypertRemoteService`; a plain object
 * handed to `ctx.reflect.provide()` gets nothing, so every call fails with
 * `gateway/binding-invalid` **before** the method runs: the page renders, the
 * button does nothing, and the host never touches the repository.
 *
 * This is the hand-written equivalent of `bindTypertRemote()`; it stays a plain
 * frozen object because the plugin takes no host package dependency.
 *
 * @param {object} service the object passed to `ctx.reflect.provide()`
 * @param {string} [namespace] Remote namespace; defaults to this plugin's one
 * @returns {object} the same object, now carrying the binding
 */
export function bindPanelService(service, namespace = PANEL_NAMESPACE) {
  if (!service || typeof service !== 'object') throw new TypeError('bindPanelService: service must be an object')
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return service
}

/**
 * 宿主侧的调用描述符。**与 client.js 的 REMOTE.descriptors 一一对应**：
 * status / saveConfig / setToken / clearToken / check / createBranch / preview /
 * backup / snapshot / restore / resumeAuto / suspendAuto。
 * @returns {readonly object[]}
 */
export function panelInvocations() {
  const descriptor = (method, parameters, cancellation) => Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${method}`,
    service: PANEL_NAMESPACE,
    namespace: PANEL_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters.map((name) => Object.freeze({
      name,
      wire: name,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    ...(cancellation ? { cancellation: Object.freeze({ parameter: 'signal' }) } : {}),
    result: Object.freeze({ mode: 'src-json' }),
  })

  return Object.freeze([
    descriptor('status', []),
    descriptor('saveConfig', ['config']),
    descriptor('setToken', ['token']),
    descriptor('clearToken', []),
    descriptor('check', [], true),
    descriptor('createBranch', ['message'], true),
    descriptor('preview', ['action'], true),
    descriptor('backup', [], true),
    descriptor('snapshot', [], true),
    descriptor('restore', [], true),
    // 自动备份的暂停/恢复（很短，没必要带 cancellation）
    descriptor('resumeAuto', []),
    descriptor('suspendAuto', []),
  ])
}

/**
 * 拆 `operations.js` 的信封：成功交业务值，失败转成带 `code` 的 Error。
 * 面板方法一律走它——**信封只能由网关加，宿主半边绝不能再包一层**（见下）。
 *
 * @param {{ok:boolean, value?:any, error?:{code:string,message:string}}} envelope
 * @returns {any} 业务值
 */
function valueOf(envelope) {
  if (!envelope || envelope.ok !== true) {
    const error = new Error(envelope?.error?.message ?? '宿主操作失败')
    error.code = envelope?.error?.code ?? 'unknown'
    throw error
  }
  return envelope.value
}

/**
 * 造面板服务对象。
 *
 * **契约**（与 `plugins/jira/src/panel-service.js` 顶部那段一致，网关定的）：
 * 方法返回**裸的业务值**，失败就 **throw 一个带 `code` 的 Error**。
 * 信封 `{ok:true,value}` / `{ok:false,error:{code,message}}` 由**网关**加，
 * 客户端 `client.js` 的 `unwrap()` 只剥这一层。
 *
 * 真机事故：这里曾经自己又包了一层信封，于是页面上拿到的是内层 `{ok,value}`——
 * `s.repo === undefined`，输入框永远空，"保存成功但字段全空"。**别再把信封加回来。**
 */
export function createPanelService({ ctx, dshHome, configDefaults = {} }) {
  /** 最近一次动作，供状态页显示。 */
  let last = null

  const record = (action, result) => {
    last = { action, result, time: new Date().toISOString() }
    return last
  }

  /** 统一收口：成功交裸值，失败记一笔再 throw（带 `code`，网关据此填 `error.code`）。 */
  const guard = (action, fn) => async (...args) => {
    try {
      const value = await fn(...args)
      record(action, '成功')
      // 过网关的值必须是普通 JSON：undefined 字段会被整个丢掉，宿主判"不是无损 JSON"
      return jsonSafe(value)
    } catch (error) {
      const message = String(error?.message ?? error)
      record(action, `失败：${message}`)
      if (typeof error?.code === 'string' && error.code) throw error
      const failure = new Error(message)
      failure.code = 'exception'
      throw failure
    }
  }

  return {
    /**
     * 设置页的状态：**只读本地**（`deep: false`）。
     * 页面每次打开都会调它，而 `deep: true` 会 `git fetch` 整个备份分支（真机 37 MB）+ 扫全部会话，
     * 结果是输入框全空、页面停在"读取中…"，使用者以为"退出去再进来内容全丢了"。
     * 远端交给「检测」按钮（`check`）与备份/预览去做——那是用户明确要求"现在去连一下"的时候。
     */
    status: guard('status', async () => valueOf(
      await getStatus(ctx, { dshHome, configDefaults, lastAction: last, deep: false }),
    )),

    /**
     * 检测仓库与分支（**只读**）。界面上那个「检测」按钮走这里。
     * 分支不存在不是错误，而是"要不要现在创建"的问句——所以这里把 `branchExists` 原样交给界面。
     */
    check: guard('check', async () => {
      const value = valueOf(await checkRemote(ctx, { dshHome, configDefaults }))
      return {
        ...value,
        message: [
          `仓库：${value.repoUrl}`,
          `可见性：${value.visibility.verdict}（${value.visibility.detail}）`,
          `远端分支：${value.branches.length ? value.branches.join('、') : '（一个都没有）'}`,
          value.branchExists
            ? `分支 ${value.branch}：**存在** ✓`
            : `分支 ${value.branch}：**不存在**`,
        ].join('\n'),
      }
    }),

    /**
     * 创建那个还不存在的分支（用第一次覆盖式备份）。界面会先问一句再调它。
     * 这里默认 `apply: true`——界面已经问过了；工具那条路默认只出计划。
     */
    createBranch: guard('createBranch', async (message) => {
      const value = valueOf(await createBranch(ctx, { dshHome, configDefaults, apply: true, message }))
      return { message: value.message, branch: value.branch, commits: value.commits }
    }),

    /**
     * 保存配置。**边界上要宽容**：界面用的字段名是 `repo`（与 status 返回的字段呼应），
     * 而 settings 层用的是 `repoUrl`，两个都收——不然界面上的自动保存会静默什么都不改。
     */
    saveConfig: guard('saveConfig', async (config) => {
      const input = config ?? {}
      const patch = {}
      if (input.repo !== undefined) patch.repoUrl = input.repo
      for (const key of SETTING_KEYS) {
        // `repo` 是界面上的别名（见上），已单独处理；`repoUrl` 两个写法都收
        if (key === 'repoUrl' && patch.repoUrl !== undefined) continue
        if (input[key] !== undefined) patch[key] = input[key]
      }
      if (!Object.keys(patch).length) return { message: '没有要保存的字段。' }
      return valueOf(await saveConfig(dshHome, patch))
    }),

    setToken: guard('setToken', async (token) => valueOf(await setToken(ctx, dshHome, undefined, token))),
    clearToken: guard('clearToken', async () => valueOf(await removeToken(ctx, dshHome, undefined))),

    /**
     * 预览：先说清"将要做什么"，再让用户点第二次真的执行。
     * @param {'backup'|'snapshot'|'restore'} action
     */
    preview: guard('preview', async (action) => {
      const which = action === 'restore' ? 'restore' : action === 'snapshot' ? 'snapshot' : 'backup'
      if (which === 'restore') {
        const planned = valueOf(await restoreBackup(ctx, { dshHome, configDefaults, mode: 'merge', apply: false }))
        return {
          action: which,
          text: [
            '将要从远端恢复（同路径的工作区会把会话并进去；已存在的会话不覆盖）：',
            '',
            describePlan(planned.plan),
          ].join('\n'),
        }
      }
      const value = valueOf(await previewBackup(ctx, { dshHome, configDefaults }))
      const lines = [
        which === 'snapshot' ? '将要**固化一个新快照**（远端提交数 +1）：' : '将要**覆盖式推送**（改写那个滚动提交，远端提交数不变）：',
        `  本机：${value.localStats.workspaces} 个工作区、${value.localStats.sessions} 个会话、${value.localStats.files} 个文件（${(value.localStats.totalBytes / 1024).toFixed(1)} KB）`,
        `  远端最近一次：${value.remoteManifest ? `${value.remoteManifest.machine} 于 ${value.remoteManifest.createdAt}` : '还没有我们的备份'}`,
      ]
      if (value.onlyLocal.length) lines.push(`  只在本机有：${value.onlyLocal.length} 个会话（推送后会进远端）`)
      if (value.onlyRemote.length) lines.push(`  只在远端有：${value.onlyRemote.length} 个会话（推送**不会**删掉远端已有的，覆盖式只改那一个提交）`)
      if (value.manualFollowUps.length) lines.push(`  ⚠ ${value.manualFollowUps.length} 个插件是本机路径来源，换机后需要人工处理`)
      // 公开仓库必须先说清楚：这份备份里有会话正文
      if (value.visibility) lines.push(`  远端可见性：${value.visibility.verdict}（${value.visibility.detail}）`)
      if (value.pushAllowed === false) {
        lines.push('', '🛑 **不会允许推送**：这个远端匿名可读（公开仓库），而备份里有你的会话正文。')
        lines.push('   请改用私有仓库；确实要推公开仓库，就在下面显式打开「允许公开仓库」。')
      } else if (value.pushWarning) {
        lines.push('', value.pushWarning)
      }
      return { action: which, text: lines.join('\n') }
    }),

    /** 界面上动作按钮只读 `value.message`，所以这里必须给出人话，不能只回原始结构。 */
    backup: guard('backup', async () => {
      const value = valueOf(await pushBackup(ctx, { dshHome, configDefaults, mode: 'rolling' }))
      return {
        ...value,
        message: `已覆盖式备份：写入 ${value.written} 个文件、删除 ${value.deleted.length} 个；远端分支仍是 ${value.commits} 条提交（覆盖式不增长）。`,
      }
    }),

    snapshot: guard('snapshot', async () => {
      const value = valueOf(await pushBackup(ctx, { dshHome, configDefaults, mode: 'pin' }))
      return {
        ...value,
        message: `已固化一个快照：当前这一份被永久留在历史里；远端分支现有 ${value.commits} 条提交。`,
      }
    }),

    /** 界面上的"恢复"= 合并模式 + 真的执行（用户已经在预览里看过计划了）。 */
    restore: guard('restore', async () => {
      const value = valueOf(await restoreBackup(ctx, { dshHome, configDefaults, mode: 'merge', apply: true }))
      const applied = value.result
      return {
        message: [
          '恢复完成。',
          describePlan(value.plan),
          `实际写入 ${applied?.applied?.length ?? '?'} 项，跳过 ${applied?.skipped?.length ?? '?'} 项。`,
          '',
          '⚠ **插件还没装**：上面只把 `package.json` 与锁文件写回去了，那是"声明"。',
          '要真正装上，请在 profile 目录里跑一次 `pnpm install`（或让助手用带 `installPlugins: true` 的方式重跑恢复）。',
        ].join('\n'),
      }
    }),
    /** 界面上的「重新启用」：连错到上限自己停下之后，只有人明确说一句才恢复。 */
    resumeAuto: guard('resumeAuto', async () => valueOf(await resumeAuto({ dshHome }))),

    /** 界面上的「暂停自动备份」：不改触发条件的设置，只让调度器停下来。 */
    suspendAuto: guard('suspendAuto', async () => valueOf(await suspendAuto({ dshHome }))),
  }
}

/**
 * 注册面板：先声明接口，再把实现挂上去。
 *
 * 用 `ctx.inject(['typert'], ...)` 而不是写进插件级 `inject`：`typert` 只在有 Web 界面的
 * profile 里存在，而备份功能本身不依赖界面——没有它就不注册面板，其余照常。
 */
export function registerPanel(ctx, { dshHome, configDefaults = {} }) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'git-backup: typert invocations')
    // The binding is mandatory: without it the gateway refuses every call before
    // the method runs (see bindPanelService()).
    scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(createPanelService({ ctx, dshHome, configDefaults })))
    ctx.logger?.info?.('git-backup: 设置页服务已挂载（remote.gitBackup）')
  })
}
