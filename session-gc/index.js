/**
 * dsh-plugin-session-gc — 宿主半边入口。
 *
 * 解决的问题：DSH 的 `archivedSessionIds` 只是一个字符串数组，**没有保留期、没有过期删除**；
 * 归档等于"藏起来不看"，会话文件一个字节都不会少。实测本机 172 条归档里 163 条仍在盘上，
 * 占 160.9 MB。同时删会话时 `%TEMP%\dsh-spill-*` 里的临时文件不会跟着走（实测 48 个孤儿 / 10.4 MB）。
 *
 * 本插件做三件事：
 *   1. 按 **3年/2年/1年/6月/3月/1月** 六档保留期，自动删"已归档 + 到点 + 不活 + 不钉住"的会话；
 *   2. 界面上勾选任意会话，强制删除（二次确认）；
 *   3. 删会话时连带清它的 `dsh-spill-*` 临时目录（归属靠 sha256(uuid) 前 12 位，精确匹配）。
 *
 * 删除**不是抹掉**：先进 `<DSH_HOME>/session-gc/trash/<批次>/`，可逐字节还原；
 * 「彻底清空」才不可恢复，且要两个开关同时给。
 *
 * 设计说明见仓库 设计文档。
 * 零依赖、免构建：源码即产物（插件规范 第一节）。
 */

import { resolveDshHome } from './src/home.js'
import { registerPanel } from './src/panel.js'
import { startScheduledCleanup } from './src/schedule.js'
import { registerTools } from './src/tools.js'

export const name = 'session-gc'

/**
 * 只硬依赖 `tools`（要注册三个工具）。
 * 设置页需要的 `typert` 走 `ctx.inject(['typert'], ...)` 那种可选写法，不写进插件级 inject
 * ——写进去就等于"没有它整个插件不工作"，而清理本身不依赖界面（插件规范 第五节第 2 条）。
 *
 * 判活要用的 `sessions` / `agents` / `jobs` / `workspaceRegistry` 一律走 `ctx.get(...)`：
 * 拿不到时必须落向"不删"（`liveness.js` 与 `delete-op.js` 都按这个原则写），
 * 而不是让整个插件加载不起来。
 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()

  registerTools(ctx, { dshHome, config })
  registerPanel(ctx, { dshHome, configDefaults: config })
  // 定时清理：定时器包在 ctx.effect 里（禁用/卸载会清掉）。
  // 默认档位是 `off`，所以这一行在默认配置下**不会删任何东西**（判据见 src/schedule.js）。
  startScheduledCleanup(ctx, { dshHome, configDefaults: config })

  ctx.logger?.info?.(`session-gc: 已注册三个工具、设置页与定时调度，DSH_HOME=${dshHome}`)
}
