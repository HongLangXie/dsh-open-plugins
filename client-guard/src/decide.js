/**
 * 闸门的判定核心：**纯函数**，不碰宿主、不碰日志，方便单测。
 *
 * 输入一次工具调用（`{ name, arguments }`），输出：
 *   - `{ action: 'allow' }` —— 放行（不是 client bundle、或校验通过、或让工具自己报错）；
 *   - `{ action: 'deny', reason }` —— 拒绝这次写入，`reason` 是模型可见的理由。
 *
 * 三条边界（都是故意的）：
 *   1. **只拦 client bundle**：判据见 `bundle.js`（`exports["./client"]` 指向这个文件）。
 *      普通源码、文档、测试一律不碰。
 *   2. **拿不准就放行**：`old_string` 找不到、`replace_all` 有歧义、读不到当前文件——
 *      这些情况工具自己会报错，闸门再报一次只会让模型看到两条互相矛盾的错误。
 *   3. **内部错误一律放行**：闸门绝不能把工具调用搞崩（delegate 的同一原则）。
 */
import { readFileSync } from 'node:fs'

import { clientBundleOf } from './bundle.js'
import { checkSyntax, describeError, evaluateClientSource } from './validate.js'

/** 会写文件内容的工具名 → 从参数里取"写完之后的内容"。 */
const WRITE_TOOLS = new Set(['write', 'edit'])

/**
 * 用 pwsh/bash 直接写 client.js 的形态：**写动词后面同一句里跟着 client.js**。
 *
 * 为什么不是"命令里出现 client.js 就拦"：那会把 `Add-Content 台账.md -Value "…client.js…"`
 * 这种**只是提到** client.js 的正常写入也拦掉（真机踩过）。判据收紧到"动词 → 路径"。
 * `client.js.bak` 这类备份名不算（`(?![\w.])`）。
 */
const SHELL_WRITE_TO_CLIENT = /\b(Set-Content|Out-File|Add-Content|WriteAllText|WriteAllLines|New-Item)\b[\s(]+(?:-Path\s+|-LiteralPath\s+|-FilePath\s+)?["']?[^\s"';|]*client\.js(?![\w.])/i

/**
 * 会让 **DSH 渲染器**重载/导航的调用（2026-11-24 15:00 真机崩溃的触发点）。
 *
 * 为什么这件事必须拦：渲染器的 boot 清单里每个 bundle 的 `rev` 是**页面加载那一刻**的；
 * 之后只要客户端图形重算过（改了 client.js、装了插件、crash-guard 自愈写了 package.json），
 * 旧 combo URL 就会被宿主按"immutable，rev 不匹配即 404"拒掉
 * （`dsh-client-modules` 源码注释：mismatched revisions are rejected instead of serving newer bytes）→
 * `<script>` 的 error 事件 → `bundle script … failed to load` → 整批 `web boot` 失败
 * （同一 combo 里健康的 bundle 会被"skipped after an earlier failure of this bundle"一起带掉）→
 * 崩溃保护把 profile 的插件全摘掉。
 *
 * 实测（2026-11-24 15:1x）：当时活着的页面，它**自己的** `__DSH_BOOT__` 里就有 1 条 URL 返回 404。
 */
const RENDERER_RELOAD_CALL = /\b(location\s*\.\s*reload\s*\(|window\s*\.\s*location\s*\.\s*reload\s*\(|history\s*\.\s*go\s*\(\s*0\s*\)|Page\s*\.\s*reload\b|Page\s*\.\s*navigate\b)/

/** 这段代码/命令确实在驱动 **DSH 渲染器**（而不是普通网页）。 */
const DSH_RENDERER_MARK = /(cdp-port\.txt|webSocketDebuggerUrl|Runtime\s*\.\s*evaluate|dsh-app:\/\/|__DSH_BOOT__|\bdsh\b)/i

/**
 * 只有**可执行脚本**才按"会不会重载渲染器"拦。
 *
 * 文档里写"禁止 `location.reload()`"是正常的事，按正文拦会把说明文档也挡掉；
 * 而真正能执行 reload 的是 .js/.mjs/.ps1/.sh 这类文件。
 */
const SCRIPT_EXT = /\.(?:js|mjs|cjs|ts|mts|cts|ps1|psm1|sh|bash|py|cmd|bat)$/i

/** 重载/导航的拒绝理由（同一条，命令与脚本两处共用）。 */
export const RELOAD_DENIAL = [
  '拒绝：不要从会话里让 DSH 渲染器重载 / 导航（location.reload / Page.reload / Page.navigate / history.go(0)）。',
  '',
  '原因（2026-11-24 15:00 真机崩溃）：渲染器 boot 清单里每个 bundle 的 rev 是**页面加载那一刻**的；',
  '之后只要客户端图形重算过（改了 client.js、装了插件、crash-guard 自愈写了 package.json），',
  '旧 combo URL 就会被宿主按"rev 不匹配即 404"拒掉 → `bundle script … failed to load` →',
  '整批 web boot 失败（同批健康的 bundle 也会被一起带掉）→ 崩溃保护把 profile 的插件全摘掉。',
  '',
  '要生效请用 `restart_dsh`（跑完当前回合再重启），或请使用者手动重启 DSH。',
  '如果这条命令只是在检索/读文件里的 reload 字样，请改用 read / grep 工具。',
].join('\n')

/**
 * 算出"这次调用写完之后，文件内容会是什么"。
 * @returns {string | undefined} `undefined` = 算不出来（交给工具自己报错）
 */
export function nextContentOf(tool, args, file, readFile = readFileSync) {
  if (tool === 'write') return typeof args?.content === 'string' ? args.content : undefined
  if (tool !== 'edit') return undefined
  const oldString = args?.old_string
  const newString = args?.new_string
  if (typeof oldString !== 'string' || typeof newString !== 'string' || oldString === '') return undefined
  let current
  try {
    current = String(readFile(file, 'utf8'))
  } catch {
    return undefined
  }
  if (!current.includes(oldString)) return undefined
  if (args?.replace_all === true) return current.split(oldString).join(newString)
  // 多处命中且没开 replace_all：工具会报"不唯一"，闸门不抢它的活。
  if (current.split(oldString).length > 2) return undefined
  // 用函数替换，避免 newString 里的 `$&` / `$1` 被当成替换模式。
  return current.replace(oldString, () => newString)
}

/** 拒绝理由：说清"哪一步过不了 + 为什么这很危险 + 该怎么办"。 */
export function denialReason(bundle, result) {
  const stage = {
    syntax: '语法编译',
    load: '求值 / load()',
    factory: 'factory()',
    apply: 'apply()',
  }[result.stage] ?? result.stage
  return [
    `拒绝写入 ${bundle.file}：这个 client.js 在「${stage}」阶段就过不了宿主加载。`,
    `错误：${describeError(result.error)}`,
    '',
    'client.js 是单文件契约：半成品一旦落盘，HMR 会立刻把它拉进渲染器，',
    '整批 web boot 失败 → 崩溃保护把 profile 的插件全摘掉（2026-11-19/20/21/24 四次真机崩溃都是这个机制）。',
    '请一次性写完整文件（或先修好再写），不要分多步留下半成品。',
  ].join('\n')
}

/**
 * @param {{ name?: string, arguments?: object }} exec 宿主传进来的调用
 * @param {{ stubs: object, readFile?: Function }} options
 * @returns {{ action: 'allow' } | { action: 'deny', reason: string, kind: string }}
 */
export function decideWrite(exec, { stubs, readFile = readFileSync } = {}) {
  const tool = exec?.name
  const args = exec?.arguments
  if (typeof tool !== 'string' || !args || typeof args !== 'object') return { action: 'allow' }

  // ---- shell：直接重载渲染器 / 直接写 client.js ----
  if (tool === 'pwsh' || tool === 'bash') {
    const command = typeof args.command === 'string' ? args.command : ''
    if (RENDERER_RELOAD_CALL.test(command)) return { action: 'deny', reason: RELOAD_DENIAL, kind: 'reload' }
    if (SHELL_WRITE_TO_CLIENT.test(command)) {
      return {
        action: 'deny',
        kind: 'shell-client-write',
        reason: [
          '拒绝：不要用 pwsh/bash 直接写 client.js —— 那条路绕过了写盘校验。',
          '请用 write / edit 工具：它们会在落盘前把 client bundle 真跑一遍（load + factory + apply），',
          '半成品到不了磁盘，HMR 也就拉不到。',
        ].join('\n'),
      }
    }
    return { action: 'allow' }
  }

  if (!WRITE_TOOLS.has(tool)) return { action: 'allow' }

  const filePath = typeof args.file_path === 'string' ? args.file_path : ''
  // 算一次"写完之后是什么"：重载闸门与 client bundle 闸门共用（edit 会多读一次文件，可接受）。
  const next = nextContentOf(tool, args, filePath, readFile)

  // ---- 写/改一个"会重载 DSH 渲染器"的脚本：拒绝 ----
  if (
    typeof next === 'string' &&
    SCRIPT_EXT.test(filePath) &&
    RENDERER_RELOAD_CALL.test(next) &&
    DSH_RENDERER_MARK.test(next)
  ) {
    return { action: 'deny', reason: RELOAD_DENIAL, kind: 'reload' }
  }

  if (filePath === '') return { action: 'allow' }
  const bundle = clientBundleOf(filePath)
  if (bundle === null) return { action: 'allow' }
  if (next === undefined) return { action: 'allow' }

  const result = stubs
    ? evaluateClientSource(next, { filename: bundle.file, expectedId: bundle.name, stubs })
    : checkSyntax(next, bundle.file)
  if (result.stage === 'ok') return { action: 'allow' }
  return { action: 'deny', reason: denialReason(bundle, result), kind: 'broken-client' }
}
