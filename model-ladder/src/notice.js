/**
 * 静态系统提示词段：把"本插件按难度选模型"这件事告诉模型（拆自 `index.js`）。
 *
 * ⚠️ 这段进 system prompt，prompt caching 的前提是请求前缀**逐字节相同**：
 *   - 正文必须是静态文案（不许占位符、不许随轮次变化的数字）；
 *   - 也不写价格（价格会变，写死就成假话）；具体数字只在 `model_ladder` 的返回值里；
 *   - 注册在**全局层**，每个 agent（父与子）看到的正文完全相同，谁都不会因此掉缓存。
 */
import { NOTICE_SECTION } from './settings.js'
import { describe } from './util.js'

export function registerNotice(ctx, { settings, warnOnce }) {
  if (settings.notice === false) return undefined
  const prompt = ctx.get('systemPrompt')
  if (!prompt || typeof prompt.section !== 'function') {
    warnOnce('no-system-prompt', '宿主没有提供 systemPrompt.section()，本次不注入提示词段（选模型不受影响）')
    return undefined
  }
  try {
    return prompt.section({
      name: NOTICE_SECTION,
      order: settings.noticeOrder,
      // 正文里没有模板占位符；保留 interpolate:false 只是别让宿主把它当模板解释。
      interpolate: false,
      // 恒等函数：每次都必须返回同一个字符串 —— 这正是前缀缓存的前提。
      text: () => settings.noticeText,
    })
  } catch (error) {
    warnOnce('notice-failed', `注入提示词段失败（选模型不受影响）：${describe(error)}`)
    return undefined
  }
}
