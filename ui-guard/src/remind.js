/**
 * 连续失败熔断（宪法铁律 9 的机械半边，2026-12-05）。
 *
 * 起因：Figma 那次工具连续失败后，模型没上报，自己换路硬搞，交了半成品。
 * 光靠宪法条款不够（"禁令只在上下文里迟早失效"），所以这里做成**机械提醒**：
 * 连续失败 ≥2 次后，**下一次工具调用被拒一次**，拒绝理由就是"先报卡点，不要绕"。
 *
 * 为什么是"拒一次"而不是"注入消息"：
 * - 注入消息要拿 `sessions` 服务的写接口，跨版本容易碎；
 * - 拒一次是 `tools.guard` 已有的能力，模型一定会看到理由；
 * - 只拒一次（`reminded` 标记），不会把工作卡死。
 *
 * 纯函数，便于单测：状态只有 `{ streak, reminded }`。
 */

/** 连续失败几次开始提醒。 */
export const REMIND_AFTER = 2

/**
 * 一条 `tool/result` 的 message 算不算失败。
 *
 * **实测（2026-12-05）**：`pwsh` 非零退出时 `isError` 仍是 `false`，失败只体现在正文的
 * `[exit code: N]` 上。所以两条都认：`isError === true`，或正文里有非零退出码。
 */
export function looksFailed(message) {
  if (!message || typeof message !== 'object') return false
  if (message.isError === true) return true
  const text = Array.isArray(message.content)
    ? message.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join(' ')
    : ''
  return /\[exit code: [1-9]\d*\]/.test(text)
}

/** 一条工具结果进来，更新状态。`isError` 由 `tool/result` 事件的 `message.isError` 给出。 */
export function applyToolResult(state, isError) {
  const streak = isError ? (state?.streak ?? 0) + 1 : 0
  return { streak, reminded: isError ? (state?.reminded ?? false) : false }
}

/**
 * 该不该在**这次**工具调用前提醒。
 *
 * 返回 `{ remind, state }`：`remind=true` 时调用方拒绝这次调用，并把 `state` 写回
 * （`reminded` 置真，于是下一次放行——不会把工作卡死）。
 */
export function takeReminder(state) {
  const streak = state?.streak ?? 0
  if (streak >= REMIND_AFTER && !state?.reminded) {
    return { remind: true, state: { streak, reminded: true } }
  }
  return { remind: false, state: { streak, reminded: state?.reminded ?? false } }
}

/** 拒绝理由：模型看到要立刻改道（先报，不是重试）。 */
export const REMIND_REASON = [
  '先停一下：你刚连续失败 2 次。',
  '',
  '按宪法铁律 9：**先向使用者报告「卡点 + 根因 + 建议」**，不要换方案硬搞、不要静默绕路。',
  '使用者不在时，只做「不碰系统/数据安全」的合理替代，并在结论里标注「这是绕路，根因待修」。',
  '',
  '确认要继续就再调一次工具（这次会放行）。',
].join('\n')
