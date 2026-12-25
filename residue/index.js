/**
 * dsh-plugin-residue — 宿主半边入口。
 *
 * 审计"插件卸载之后留在磁盘上的东西"（断链、孤儿数据目录、旧副本、旧安装日志、空壳目录），
 * 把能证明是垃圾的**搬进隔离区**（可逐字节还原），拿不准的只报告；
 * 清理的**触发方式**可选（手动按按钮 / 定时，后者有界——只清安全档、每次有上限、每次落证据）。
 *
 * 设计说明见仓库 设计文档。
 * 零依赖、免构建：源码即产物（插件规范 第一节）。
 */

import { resolveDshHome } from './src/home.js'
import { registerPanel } from './src/panel.js'
import { startScheduledCleanup } from './src/schedule.js'
import { registerTools } from './src/tools.js'

export const name = 'residue'

/**
 * 只硬依赖 `tools`（要注册审计工具）。
 * 设置页需要的 `typert` 走 `ctx.inject(['typert'], ...)` 那种可选写法，不写进插件级 inject
 * ——写进去就等于"没有它整个插件不工作"，而审计本身不依赖界面（插件规范 第五节第 2 条）。
 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  registerTools(ctx, { dshHome, config })
  registerPanel(ctx, { dshHome, configDefaults: config })
  // 定时清理：定时器包在 ctx.effect 里（禁用/卸载会清掉），并按 globalThis 注册表做到
  // "同一个 DSH_HOME 只有一份" —— HMR 重跑 apply() 时先停旧的再装新的。
  // 默认是**手动**，所以这一行在默认配置下不会清任何东西（判据见 src/schedule.js）。
  startScheduledCleanup(ctx, { dshHome, configDefaults: config })
  ctx.logger?.info?.(`residue: 已注册审计工具、设置页与定时清理调度，DSH_HOME=${dshHome}`)
}
