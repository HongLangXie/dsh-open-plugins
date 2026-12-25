/**
 * settings-groups — 宿主半边入口。
 *
 * 使用者要的是：设置页里那些页（官方的账号/常规/模型…、我们自写的 jira/foxmail/git-backup、
 * 下载的 better-sidebar/remote-ssh…）能按 **官方默认 / 我自己的插件 / 下载的开源插件** 分开看，
 * 好找。所以这个插件只干两件事：
 *
 *   1. 用宿主现成的 `pluginManager.listBundles()` 算分类（`src/classify.js`，纯函数）；
 *   2. 把结果挂成 typert 远程服务 `settingsGroups` 交给客户端（`src/panel.js`）。
 *
 * 它**不读写任何设置值**、不改别人的设置页、不扫磁盘、不联网、不建定时器、不写任何文件。
 * 规范见仓库 `DSH 插件规范`：零依赖、免构建、注册必须可逆。
 */
import { createPanelService, registerPanel } from './src/panel.js'

export const name = 'settings-groups'

/** 只有 tools 是硬依赖（要注册存活探针）；typert / pluginManager 都是软依赖。 */
export const inject = ['tools']

/**
 * 版本号：与 `package.json` 的 `version` 保持一致（改一处就同步改这里）。
 * 不读 package.json 是有意的：宿主半边不为一个字符串去碰文件系统。
 */
const VERSION = '0.2.7'

/**
 * 存活探针 `settings_groups_ping`：能列出这个工具，就说明包装上了、进了 bundles、
 * patch 的 insert 生效了；它还会顺手真跑一遍 `list`，把**四类条数**报出来，
 * 于是"宿主半边活着"和"pluginManager 取得到"两件事一次都能证明。
 *
 * 失败就抛（插件规范第六节第 2 条）：让框架把真实原因报给模型，
 * 比返回一个 `groups: null` 让人自己猜强。
 *
 * @param {object} ctx 宿主 ctx
 */
function registerProbeTool(ctx) {
  ctx.tools.register({
    name: 'settings_groups_ping',
    description: '确认 settings-groups 插件已生效：返回本机已装插件按 官方 / 自写 / 开源 / 未识别 分类的条数。装好插件后想验证时用它；它只读，不改任何设置。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          plugin: { type: 'string' },
          version: { type: 'string' },
          groups: {
            type: 'object',
            properties: {
              official: { type: 'number' },
              own: { type: 'number' },
              thirdparty: { type: 'number' },
              unknown: { type: 'number' },
              bundles: { type: 'number' },
            },
            required: ['official', 'own', 'thirdparty', 'unknown', 'bundles'],
            additionalProperties: false,
          },
        },
        required: ['plugin', 'version', 'groups'],
        additionalProperties: false,
      },
      render(args, value) {
        const groups = value?.groups ?? {}
        const text = `settings-groups ${value?.version} 已就绪：官方 ${groups.official} / 自写 ${groups.own} / 开源 ${groups.thirdparty} / 未识别 ${groups.unknown}（共 ${groups.bundles} 个 bundle）`
        return [{ type: 'text', text }]
      },
    },
    // 返回值必须是 JSON 可序列化的（插件规范第六节）。
    async execute() {
      const result = await createPanelService({ ctx }).list()
      if (!result.ok) throw new Error(`${result.error.code}：${result.error.message}`)
      const { stats } = result.value
      return {
        plugin: name,
        version: VERSION,
        groups: {
          official: stats.official,
          own: stats.own,
          thirdparty: stats.thirdparty,
          unknown: stats.unknown,
          bundles: stats.bundles,
        },
      }
    },
  })
}

/**
 * 插件主体。`config` 目前没有字段（这个插件不需要配置），保留签名以便将来按需扩展。
 *
 * @param {object} ctx 宿主 ctx
 */
export function apply(ctx, config = {}) {
  void config
  registerProbeTool(ctx)
  registerPanel(ctx)
  ctx.logger?.info?.('settings-groups: 已注册 settings_groups_ping 与设置分类服务（settingsGroups/list）')
}
