/**
 * dsh-plugin-preface — 宿主半边入口。
 *
 * **它解决的是"同一个要求说第 N 遍"**：使用者反复讲的工作方式（先拆任务、开子智能体并行、
 * 直接做不要反复确认、报数字），不该靠每次新会话重新口述。所以 preface 只做一件事：
 * 往**系统提示词**里注册一段"常设指令"，正文来自 `<DSH_HOME>/preface/instructions.md`。
 *
 * 为什么是系统提示词段，而不是往会话里塞一条消息：
 *   - **位置最硬**——`section.text()` 进的是每个请求的系统提示词，不是历史里的一条 user 消息；
 *   - **不依赖时机**——不需要"赶在第一轮之前注入"（那正是 charter 失效的地方：
 *     `followup` 只能进下一轮，单轮会话等于从没被读到）；
 *   - **无需记账**——没有账本、没有 `cap`、没有"只注入一次"；它在就该在；
 *   - **改内容不用动代码**——`text` 可以是函数，每次组装求值，改那个 md 文件即可生效。
 *
 * 边界（docs/设计/preface常设指令.md 第二节）：
 *   - 只读，不写任何文件、不改配置、不碰会话事件；
 *   - **绝不抛**——组装期抛异常会打死每个请求，所有路径都返回字符串；
 *   - 子智能体默认跳过（它们没有委派能力，给它们讲"派子智能体"是噪音）。
 */

import fs from 'node:fs'

import { applyLevels, createInstructionsReader, createSectionText } from './src/instructions.js'
import { SECTION_NAME, normalizeSettings } from './src/settings.js'
import { createModeReader, levelOf } from './src/session-mode.js'

export const name = 'preface'

/**
 * 硬依赖 `systemPrompt`：没有它这段文本无处安放，插件存在也没有意义。
 * 声明依赖（而不是 `ctx.get` 软取）让 Cordis 保证服务就绪后才调 `apply`——
 * 软取在这里会退化成"偶尔静默不生效"，那正是要根除的毛病（插件规范 第五节）。
 */
export const inject = ['systemPrompt']

export function apply(ctx, config = {}) {
  const settings = normalizeSettings(config)
  if (!settings.enabled) {
    ctx.logger?.info?.('preface: 已关闭（配置 enabled: false）')
    return
  }
  if (typeof ctx.systemPrompt?.section !== 'function') {
    ctx.logger?.warn?.('preface: 宿主没有提供 systemPrompt.section()，本插件不生效（不算错误，只跳过）')
    return
  }

  const read = createInstructionsReader({
    file: settings.instructionsFile,
    maxChars: settings.maxChars,
    logger: ctx.logger,
    io: fs,
  })
  const text = createSectionText({ settings, read })
  // **会话级档次**（真相在 `delegate` 写的 `<DSH_HOME>/delegate/sessions.json`）：
  // 关闭 → 并行段换成一句"不适用"；加速 / 加急 → 各自保留对应措辞。
  const modes = createModeReader({ file: settings.modesFile, logger: ctx.logger })
  const sectionText = (context) => applyLevels(text(context), levelOf(context, modes))

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: settings.order,
        // 正文里的人话不许被当成模板：出现 `{{…}}` 就按字面保留，
        // 否则一次变量解析失败会让所有请求组装报错（dsh-system-prompt 的严格插值规则）。
        interpolate: false,
        text: sectionText,
      }),
    'preface: 常设指令（系统提示词段）',
  )

  ctx.logger?.info?.(
    `preface: 已挂载系统提示词段「${SECTION_NAME}」（order=${settings.order}，` +
    `正文 ${settings.instructionsFile}，子智能体跳过=${settings.skipSubagents}；` +
    `并行段按会话档次（off/speed/rush）裁剪，档次文件 ${modes.file}）`,
  )
}
