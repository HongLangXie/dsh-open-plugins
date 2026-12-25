/**
 * agent 工具层：把"备份/固化/预览/恢复/配置"暴露成模型可调用的工具。
 *
 * 本文件只做两件事：**解析参数** 与 **把结果翻译成人话**。真正的动作全在 `operations.js`——
 * 因为设置页（`panel.js`）也要用同一批动作，两份各写一遍必然分叉
 * （例如"恢复默认只出计划"这条规则只在一处生效）。
 *
 * 恢复刻意**默认只出计划**：它会写用户的真实 DSH_HOME，这种操作不该由模型"顺手"完成。
 */
import { resolveDshHome } from './paths.js'
import {
  SETTING_KEYS,
  checkRemote,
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

/** 所有工具统一返回这个形状，界面与模型都好读。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    details: {},
  },
  required: ['ok', 'summary'],
  additionalProperties: false,
}

function render(_args, value) {
  const lines = [String(value?.summary ?? '(没有输出)')]
  if (value?.details !== undefined) {
    lines.push('', '```json', JSON.stringify(value.details, null, 2), '```')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 工具返回值必须能过**无损 JSON**往返（宿主拿它渲染、记账、做类型校验）。
 *
 * `undefined` 字段会让 `JSON.stringify` 直接把它丢掉，于是宿主判"这不是无损 JSON"，
 * 使用者看到的是一次**莫名其妙的失败**：备份真的做完了，工具却回
 * `tool returned invalid output: value is not lossless JSON`（2026-10-20 真机踩到）。
 * 所以边界上统一抹一遍：undefined → null，其余原样。抹不成（循环引用等）就原样返回，
 * 让真实的错误暴露出来，而不是假装成功。
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function jsonSafe(value) {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return value
  }
}

/**
 * 把 operations 的**信封**翻译成工具结果。
 * @param {{ok:boolean, value?:any, error?:{code:string,message:string}}} envelope
 * @param {(value:any)=>{summary:string, details?:any}} format
 */
function toResult(envelope, format) {
  if (!envelope?.ok) {
    return { ok: false, summary: `操作失败（${envelope?.error?.code ?? '未知'}）：${envelope?.error?.message ?? '没有更多信息'}` }
  }
  const { summary, details } = format(envelope.value)
  return { ok: true, summary, ...(details === undefined ? {} : { details: jsonSafe(details) }) }
}

/** 统一的工具包装：省掉重复的 output 描述与异常收口。 */
function register(ctx, { name, description, parameters, run }) {
  ctx.tools.register({
    name,
    description,
    parameters,
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args) {
      try {
        return await run(args ?? {})
      } catch (error) {
        // 工具不该把异常扔给框架：把失败说清楚，模型才能自己纠正
        return { ok: false, summary: `操作失败：${error?.message ?? error}` }
      }
    },
  })
}

const EMPTY = { type: 'object', properties: {}, required: [], additionalProperties: false }

/** 自动备份"现在为什么跑/不跑"的人话（状态与配置两处都要说这句话，放一处免得两种口径）。 */
const AUTO_REASON = {
  daily: '每日一次到点（现在就该跑）',
  interval: '间隔到点（现在就该跑）',
  'daily-due': '每日一次到点（现在就该跑）',
  'interval-due': '间隔到点（现在就该跑）',
  'not-due': '还没到点',
  'min-gap': '距上一次自动备份不足最短间隔（10 分钟）',
  disabled: '总开关是关的（只手动备份）',
  'not-configured': '还没配好仓库地址 / 分支',
  paused: '已暂停（连续失败到上限）',
  busy: '上一次自动备份还在跑',
  'no-trigger': '两条触发条件都关着（间隔 0 + 每日关）',
}

/** 自动备份概况 → 人话（工具输出与查看配置时共用）。 */
function describeAutoLine(auto, { verbose = false } = {}) {
  if (!auto) return '（读不到自动备份状态）'
  const when = auto.enabled
    ? [
      auto.intervalMinutes > 0 ? `每 ${auto.intervalMinutes} 分钟（**按运行时间计**，进程重启从零算）` : '间隔触发：**关**',
      `每日一次：${auto.daily ? '开' : '关'}`,
    ].join('；')
    : '总开关：**关**（只手动备份）'
  const result = { ok: '成功', skipped: '跳过（内容没变）', failed: '失败' }[auto.lastResult] ?? null
  const lines = [
    `自动备份：${when}；方式：${auto.mode === 'pin' ? '固化快照' : '覆盖式'}${auto.skipUnchanged ? '；内容没变就跳过' : ''}`,
    `现在：${AUTO_REASON[auto.reason] ?? auto.reason ?? '未知'}${auto.due ? ' —— 等下一次检查（最多 1 分钟）就会动手' : ''}`,
  ]
  if (auto.paused) lines.push(`⚠ **已暂停**：${auto.pausedReason ?? '（没写原因）'}——修好之后用 git_backup_auto action=resume 恢复`)
  lines.push(`最近一次：${auto.lastRunAt ?? '从未'}${auto.lastKind ? `（${auto.lastKind === 'daily' ? '每日第一次' : '间隔'}）` : ''}${result ? ` → ${result}` : ''}`)
  if (auto.lastMessage) lines.push(`  结果：${auto.lastMessage}`)
  if (verbose) {
    lines.push(`累计：自动备份 ${auto.runs} 次、跳过 ${auto.skips} 次；连续失败 ${auto.consecutiveFailures} 次（连错 ${auto.maxConsecutiveFailures} 次暂停）`)
    lines.push(`下次到点：${auto.nextDueAt ?? '（没有排定）'}（每 ${auto.minGapMinutes} 分钟最多一次）`)
    lines.push(`状态文件：${auto.stateFile}`)
  }
  return lines.join('\n')
}

/**
 * 注册全部工具。
 * @param {object} ctx 宿主上下文（需要 ctx.tools；令牌功能还需要 ctx.credentials）
 * @param {{ dshHome?: string, config?: object }} options
 */
export function registerTools(ctx, options = {}) {
  const dshHome = options.dshHome ?? resolveDshHome()
  const configDefaults = options.config ?? {}
  const scope = { dshHome, configDefaults }

  register(ctx, {
    name: 'git_backup_status',
    description:
      '看远程备份的当前状态：仓库地址、分支、令牌是否已设置、本机有多少工作区与会话、远端有多少条提交、最近一次备份来自哪台机器。备份或恢复之前先看这个。',
    parameters: EMPTY,
    async run() {
      return toResult(await getStatus(ctx, scope), (value) => ({
        summary: [
          `仓库：${value.repo || '（未配置）'}`,
          `分支：${value.effectiveBranch || value.branch || '（未配置）'}${value.scene ? `（配置 ${value.branch} / 场景「${value.scene.name}」${value.scene.id}，只备份当前场景）` : ''}`,
          `令牌：${value.tokenSet ? '已设置' : '未设置（公开仓库或本机已有 git 凭据时可以不用）'}`,
          `本机：${value.local.workspaces} 个工作区、${value.local.sessions} 个会话`,
          value.remoteError
            ? `远端：读取失败 —— ${value.remoteError}`
            : value.remote
              ? `远端：${value.remote.commits} 条提交，最近一次备份 ${value.remote.time ?? '未知时间'}（来自 ${value.remote.machine ?? '未知机器'}）`
              : '远端：未查询',
          value.lastAction ? `最近一次动作：${value.lastAction}（${value.lastResult ?? ''} @ ${value.lastTime ?? ''}）` : '',
          '',
          describeAutoLine(value.auto),
          value.configured ? '' : `\n⚠ ${value.configMessage}`,
        ].filter(Boolean).join('\n'),
        details: value,
      }))
    },
  })

  register(ctx, {
    name: 'git_backup_config',
    description:
      '配置远程备份：设置 git 仓库地址与分支、要不要带上 settings.yaml / skills / 本仓库插件源码，以及**自动备份的触发条件**（总开关、运行时间内每多少分钟一次、本地日期变了是否备一次、用哪种远端提交方式、内容没变是否跳过）。不传参数就只是查看当前配置。令牌不在这里设置（令牌请让用户在设置页填写，避免出现在对话记录里）。',
    parameters: {
      type: 'object',
      properties: {
        repoUrl: { type: 'string', description: 'git 远端地址，例如 https://gitee.com/用户名/仓库名.git' },
        branch: { type: 'string', description: '备份要推送到哪个分支，例如 main 或 office' },
        profile: { type: 'string', description: '只备份哪个 profile（默认全部）' },
        includeSettings: { type: 'boolean', description: '是否带上 settings.yaml（默认带）' },
        includeSkills: { type: 'boolean', description: '是否带上 <DSH_HOME>/skills（默认带，不存在则忽略）' },
        includeRepoPlugins: { type: 'boolean', description: '是否把本仓库 plugins/ 下的插件源码也备份进去（默认不带）' },
        includeSessions: {
          type: 'boolean',
          description: '是否备份**会话正文**（默认 true）。会话是备份里唯一的大头（本机实测 189 个文件 / 54.9 MB，其余不到 1 MB）：不打算换机搬会话就设 false，备份只剩几百 KB',
        },
        includeCredentials: {
          type: 'boolean',
          description: '是否把 <DSH_HOME>/.credentials.yaml 一并备份（默认 false）。该文件是**明文密钥**（API key、站点密码、OAuth 令牌）——不打算换机搬密钥就别打开',
        },
        includeWebview: {
          type: 'boolean',
          description: '是否把 <DSH_HOME>/webview/ 的运行数据一并备份（默认 false）：sessions.json 是各站**会话快照（明文 cookie + localStorage）**、library.json 是站点/历史/收藏。相当于"Edge 账户同步"，只该推到私有仓库',
        },
        autoBackup: { type: 'boolean', description: '自动备份总开关（默认开）。关掉就是"只手动备份"' },
        autoIntervalMinutes: {
          type: 'number',
          description: '自动备份的间隔（分钟，默认 60）：按**运行时间**计时，每运行这么久备一次；0 = 关掉间隔触发；有效范围 5~1440',
        },
        autoDaily: { type: 'boolean', description: '本地日期变了就备一次（每天最多一次，默认开）' },
        autoMode: { type: 'string', enum: ['rolling', 'pin'], description: '自动备份的远端提交方式：rolling=覆盖式（默认，提交数不涨）；pin=固化快照（每次加一条历史）' },
        autoSkipUnchanged: { type: 'boolean', description: '内容与远端逐文件一致时跳过推送（默认开，省掉无意义的强推）' },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args) {
      const patch = {}
      for (const key of SETTING_KEYS) {
        if (args[key] !== undefined) patch[key] = args[key]
      }
      if (!Object.keys(patch).length) {
        return toResult(await getStatus(ctx, scope), (value) => ({
          summary: [
            '当前配置（没有传参数，所以什么都没改）：',
        `  仓库：${value.repo || '（未配置）'}；分支：${value.effectiveBranch || value.branch || '（未配置）'}${value.scene ? `（场景：${value.scene.name}）` : ''}`,
            describeAutoLine(value.auto),
          ].join('\n'),
          details: {
            repoUrl: value.repo, branch: value.branch, profile: value.profile,
            includeSettings: value.includeSettings, includeSkills: value.includeSkills,
            includeRepoPlugins: value.includeRepoPlugins, includeSessions: value.includeSessions,
            includeCredentials: value.includeCredentials,
            includeWebview: value.includeWebview,
            tokenSet: value.tokenSet,
            auto: value.auto,
          },
        }))
      }
      return toResult(await saveConfig(dshHome, patch), (value) => ({
        summary: value.message,
        details: value.settings,
      }))
    },
  })

  register(ctx, {
    name: 'git_backup_auto',
    description:
      '看/改**自动备份**的状态（不涉及仓库与分支的配置）：status 看它到点条件与最近一次结果、为什么没跑；pause 暂停自动备份；resume 解除暂停并清零失败计数。自动备份连错 3 次会自己暂停——那是"不无声地一直推"的有界设计，修好原因后用 resume 恢复。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'pause', 'resume'], description: '要做什么，默认 status' },
        reason: { type: 'string', description: 'action=pause 时的原因（记进状态文件，便于以后看"当时为什么停的"）' },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args) {
      const action = args.action ?? 'status'
      if (action === 'resume') {
        return toResult(await resumeAuto({ dshHome }), (value) => ({ summary: value.message, details: value.state }))
      }
      if (action === 'pause') {
        return toResult(await suspendAuto({ dshHome, reason: args.reason }), (value) => ({ summary: value.message, details: value.state }))
      }
      return toResult(await getStatus(ctx, scope), (value) => ({
        summary: describeAutoLine(value.auto, { verbose: true }),
        details: value.auto,
      }))
    },
  })

  register(ctx, {
    name: 'git_backup_push',
    description:
      '把本机 DSH 的配置环境、工作区注册表与会话正文备份到远端分支（会话正文默认不带，可用 git_backup_config 的 includeSessions 打开）。mode=rolling 是「覆盖式」：改写那个滚动提交并强推，远端提交数不增长；mode=pin 是「固化快照」：新增一条提交，这次状态被永久留下。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['rolling', 'pin'], description: 'rolling=覆盖式（默认）；pin=固化一个新快照' },
        message: { type: 'string', description: '提交信息（默认自动生成，含机器名与时间）' },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args) {
      const mode = args.mode === 'pin' ? 'pin' : 'rolling'
      return toResult(await pushBackup(ctx, { ...scope, mode, message: args.message }), (value) => ({
        summary: [
          value.mode === 'pin'
            ? '已固化一个快照：**当前这一份**被永久留在历史里，远端提交数 +1。'
            : `已覆盖式备份（提交 ${String(value.commit ?? '').slice(0, 8)}）`,
          `本次写入 ${value.written} 个文件、删除 ${value.deleted.length} 个、未变 ${value.unchanged} 个`,
          `统计：${value.stats.workspaces} 个工作区、${value.stats.sessions} 个会话、共 ${value.stats.files} 个文件`,
          `远端分支现在有 ${value.commits} 条提交`,
          value.deleted.length ? `删除的文件：${value.deleted.slice(0, 10).join(', ')}${value.deleted.length > 10 ? ' …' : ''}` : '',
          value.manualFollowUps.length ? `⚠ ${value.manualFollowUps.length} 个插件是本机路径来源（换机后要人工处理）：${value.manualFollowUps.map((item) => item.name).join(', ')}` : '',
        ].filter(Boolean).join('\n'),
        details: value,
      }))
    },
  })

  register(ctx, {
    name: 'git_backup_preview',
    description:
      '只预览、不改动任何东西：远端备份里有什么（哪台机器、什么时候、多少会话），本机将备份出去多少，以及两边各有哪些会话只在一侧。决定要不要推送之前先看它。',
    parameters: EMPTY,
    async run() {
      return toResult(await previewBackup(ctx, scope), (value) => ({
        summary: [
          `远端：${value.remoteManifest ? `${value.remoteManifest.machine} 于 ${value.remoteManifest.createdAt} 备份，${value.remoteManifest.sessions ?? '?'} 个会话` : '还没有我们的备份（或格式不认识）'}`,
          `本机将要备份：${value.localStats.workspaces} 个工作区、${value.localStats.sessions} 个会话、${value.localStats.files} 个文件（${(value.localStats.totalBytes / 1024).toFixed(1)} KB）${value.includeSessions === false || value.localStats.sessions === 0 ? '——**不含会话正文**' : ''}`,
          `只在远端有：${value.onlyRemote.length} 个会话；只在本机有：${value.onlyLocal.length} 个会话`,
          value.visibility ? `远端可见性：${value.visibility.verdict}（${value.visibility.detail}）` : '',
          value.pushAllowed === false ? `🛑 不会允许推送：${String(value.pushWarning).split('\n')[0]}` : '',
          value.pushAllowed !== false && value.pushWarning ? value.pushWarning : '',
          value.remoteMissing.length ? `⚠ 远端清单里有 ${value.remoteMissing.length} 个文件实际取不到（备份可能不完整）` : '',
          value.manualFollowUps.length ? `⚠ ${value.manualFollowUps.length} 个插件是本机路径来源，换机后需要人工处理` : '',
        ].filter(Boolean).join('\n'),
        details: value,
      }))
    },
  })

  register(ctx, {
    name: 'git_backup_restore',
    description:
      '从远端备份恢复本机。默认只出计划不动手（apply 必须显式给 true）。工作区模式：rebuild=按原路径重建；repath=把所有会话归到 targetPath 这一个工作区（需要给 targetPath）；merge=同路径就并进去、不同路径新建。会话按 id 只增不改。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['rebuild', 'repath', 'merge'], description: '工作区恢复模式，默认 merge' },
        targetPath: { type: 'string', description: 'mode=repath 时的目标工作区路径' },
        profileOnly: { type: 'boolean', description: '只恢复插件与配置，不碰工作区与会话' },
        overwriteSessions: { type: 'boolean', description: '允许覆盖已存在的同名会话（默认不允许，只增不改）' },
        apply: { type: 'boolean', description: '必须显式 true 才真的写盘；默认 false 只出计划' },
        installPlugins: {
          type: 'boolean',
          description:
            '恢复之后顺便在 profile 里跑一次安装（用宿主自带的 pnpm），把第三方插件真正装上。默认 false：写回 package.json 只是"声明"，不装的话新机器上会出现"配置都在、插件都不工作"',
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(args) {
      const options = {
        mode: args.mode,
        targetPath: args.targetPath,
        profileOnly: args.profileOnly === true,
        overwriteSessions: args.overwriteSessions === true,
        apply: args.apply === true,
        installPlugins: args.installPlugins === true,
      }
      return toResult(await restoreBackup(ctx, { ...scope, ...options }), (value) => {
        if (!value.applied) {
          return {
            summary: [
              '这是**计划**，还没有动任何文件（要真的执行，请再调用一次并带上 apply: true）。',
              '',
              describePlan(value.plan),
              '',
              `将恢复这些 profile：${(value.profiles ?? []).join(', ') || '（无）'}`,
              value.profiles?.length
                ? '⚠ 注意：写回 `package.json` / 锁文件只是**声明**，插件还没装上。加 `installPlugins: true` 可以顺便装。'
                : '',
            ].filter(Boolean).join('\n'),
            details: value,
          }
        }
        const installLines = value.installs?.length
          ? [
            '',
            '安装结果：',
            ...value.installs.map((item) => `  ${item.profile}：${item.ok ? '成功' : `失败（退出码 ${item.code}）`}  用${item.usedBundled ? '宿主自带' : 'PATH 上的'} pnpm`),
          ]
          : [
            '',
            '⚠ **插件还没装**：上面只写回了声明。要装就在调用时加 `installPlugins: true`，或在 profile 里手工跑一次 `pnpm install`。',
          ]
        return {
          summary: [
            '恢复完成。',
            '',
            describePlan(value.plan),
            '',
            `实际写入 ${value.result?.applied?.length ?? '?'} 项，跳过 ${value.result?.skipped?.length ?? '?'} 项。`,
            ...installLines,
          ].join('\n'),
          details: value,
        }
      })
    },
  })

  register(ctx, {
    name: 'git_backup_check',
    description:
      '检测备份仓库与分支（**只读**）：仓库连不连得上、谁能读（公开/私有）、远端有哪些分支、要用的那个分支存不存在。配好仓库后先用它确认一遍，比等到推送失败再看 git 的原始错误清楚得多。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    async run() {
      return toResult(await checkRemote(ctx, scope), (value) => ({
        summary: [
          `仓库：${value.repoUrl}`,
          `可见性：${value.visibility.verdict}（${value.visibility.detail}）`,
          `远端分支：${value.branches.length ? value.branches.join('、') : '（一个都没有）'}`,
          `要用的分支 ${value.branch}：${value.branchExists ? '**存在** ✓' : '**不存在**'}`,
          value.advice ?? '',
        ].filter(Boolean).join('\n'),
        details: value,
      }))
    },
  })

  register(ctx, {
    name: 'git_backup_token',
    description:
      '管理 git 令牌（存在 DSH 的凭据服务里，不落盘、不进备份）。set 会把令牌写进本会话记录，**不推荐**——推荐让用户在设置页里填。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['set', 'clear', 'status'], description: '要做什么' },
        token: { type: 'string', description: 'action=set 时的令牌值' },
        repoUrl: { type: 'string', description: '针对哪个仓库（默认用当前配置的仓库）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async run(args) {
      if (args.action === 'status') {
        return toResult(await getStatus(ctx, scope), (value) => ({
          summary: `仓库 ${value.repo || '（未配置）'} 的令牌：${value.tokenSet ? '已设置' : '未设置'}${value.tokenKey ? `（凭据键 ${value.tokenKey}）` : ''}`,
          details: { repo: value.repo, tokenSet: value.tokenSet, tokenKey: value.tokenKey },
        }))
      }
      if (args.action === 'clear') {
        return toResult(await removeToken(ctx, dshHome, args.repoUrl), (value) => ({ summary: value.message }))
      }
      if (!args.token) {
        return { ok: false, summary: 'action=set 需要同时给 token。' }
      }
      return toResult(await setToken(ctx, dshHome, args.repoUrl, args.token), (value) => ({
        summary: `${value.message}\n⚠ 令牌已出现在本次会话记录里，建议改用设置页填写。`,
      }))
    },
  })
}
