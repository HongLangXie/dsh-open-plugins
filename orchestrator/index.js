/**
 * 会话编排（orchestrator）：把宿主本来就有的「建会话 / 列会话 / 给会话发消息」接成 agent 工具。
 *
 * 为什么需要：会话与工作区是绑定的，一个工作区里的对话没法直接去另一个工作区干活；
 * 而宿主已有正式能力（sessionController.create / sessionController.list / agents.resume），
 * 只是没暴露成工具。这里只做"接线"，不读写会话日志、不碰磁盘。
 */
import { registerTools } from './src/tools.js'

export const name = 'orchestrator'

// tools 是硬依赖；sessionController / workspaceController / agents 走调用时的 ctx.get（软依赖），
// 缺了只让对应工具如实报错，而不是让整个插件装不上。
export const inject = ['tools']

export function apply(ctx, config = {}) {
  registerTools(ctx, {
    defaultLimit: Number.isFinite(config?.defaultLimit) ? config.defaultLimit : 20,
    maxLimit: Number.isFinite(config?.maxLimit) ? config.maxLimit : 50,
    maxPromptChars: Number.isFinite(config?.maxPromptChars) ? config.maxPromptChars : 20000,
  })
}
