/**
 * dsh-plugin-git-backup — 宿主半边入口。
 *
 * 把本机 DSH 的「插件清单与来源、工作区注册表、会话正文」备份到 git 仓库的指定分支，
 * 并支持换机恢复；到点还能**自己备份**（运行时间内按间隔 + 每天一次）。设计正文见仓库 docs/设计/远程备份插件.md。
 *
 * 零依赖、免构建：源码即产物（插件规范 第一节）。
 */

import { resolveDshHome } from './src/paths.js'
import { registerPanel } from './src/panel.js'
import { startAutoBackup } from './src/scheduler.js'
import { registerTools } from './src/tools.js'

export const name = 'git-backup'

/**
 * 只硬依赖 `tools`（要注册 agent 工具）。
 *
 * `credentials` 与 `typert` **故意不写在这里**：
 * - `credentials` 只服务于"用令牌访问私有仓库"，没有它公开仓库照样能备份；
 * - `typert` 只在有 Web 界面的 profile 里存在，只影响设置页。
 * 写进 inject 会变成"没有它整个插件就不工作"，那是错的语义（插件规范 第五节第 2 条）。
 * 两处自己处理"服务不在"的情况：token.js 的 describeToken、panel.js 的 ctx.inject(['typert'])。
 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  registerTools(ctx, { dshHome, config })
  registerPanel(ctx, { dshHome, configDefaults: config })
  // 自动备份调度：定时器包在 ctx.effect 里（禁用/卸载会清掉），并按 globalThis 注册表做到
  // "同一个 DSH_HOME 只有一份" —— HMR 重跑 apply() 时先停旧的再装新的。
  startAutoBackup(ctx, { dshHome, configDefaults: config })
  ctx.logger?.info?.(`git-backup: 已注册工具与设置页，DSH_HOME=${dshHome}`)
}
