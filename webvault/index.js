/**
 * dsh-plugin-webvault — 宿主半边入口。
 *
 * 解决的问题：「网页这边只要我给账号密码，你就应该能帮我看内容、帮我点固定按钮」。
 * 做法是两件事，都不靠插件自己上网：
 *
 *   1. **站点**：短名 + 登录页 + 账号 + 密码。密码只进 DSH 凭据服务
 *      （`webvault/<site>`），设置文件里一个字节都没有。
 *   2. **配方**：一条「固定操作」的有序步骤 + 成功判据。**它不是脚本引擎**——
 *      插件从不点任何东西，是 agent 拿到步骤后用 `browser_*` 工具去做。
 *
 * 设计说明见仓库 `设计文档`。零依赖、免构建（插件规范 第一节）。
 */

import { resolveDshHome } from './src/settings.js'
import { TOOL_NAMES, registerTools } from './src/tools.js'

export const name = 'webvault'

/**
 * Only `tools` is a hard dependency.
 *
 * `credentials` is deliberately **not** listed: without it the plugin still
 * lists sites and recipes and reports "no password stored", which is a usable
 * degraded mode. Invoking `ctx.credentials` on a host that never injected it
 * throws, so the optional path always goes through `ctx.get('credentials')`
 * (plugin spec 5).
 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()

  // Every registration is reversible (plugin spec 5): `registerTools` returns one
  // disposer, and the framework's effect registry runs it on unload / HMR. A host
  // without `ctx.effect` still gets the tools - only the auto-cleanup is lost.
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => registerTools(ctx, { dshHome, config }), 'webvault: tools')
  } else {
    registerTools(ctx, { dshHome, config })
  }

  ctx.logger?.info?.(
    `webvault: 已注册 ${TOOL_NAMES.length} 个工具（密码只进凭据服务，键名 webvault/<site>），DSH_HOME=${dshHome}`,
  )
}
