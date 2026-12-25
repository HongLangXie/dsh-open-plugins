/**
 * The model-facing tool: `md_to_pdf`.
 *
 * Failure policy (DSH 插件规范 第六节 第 2 条): a failed conversion
 * **throws**. Returning a success-shaped value with `ok: false` would invite the
 * model to treat a missing file as a finished job.
 *
 * A missing Python / LibreOffice Kit is reported by the failure itself, with the
 * paths that were tried and how to fix it -- this plugin has no settings page, and
 * a session that gets this message can install exactly what it names.
 *
 * Every attempt is recorded in the history file (`<DSH_HOME>/md-to-pdf/history.json`).
 */
import path from 'node:path'

import { ConvertFailure, convertMarkdown } from './convert.js'

/** Outer bound; the internal per-command deadline (default 120s) fires first. */
const TOOL_TIMEOUT_MS = 660_000

/** Page/size numbers are always present, so nothing is `null` in the result. */
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    summary: { type: 'string' },
    outputPath: { type: 'string' },
    bytes: { type: 'number' },
    pages: { type: 'number' },
    pagesKnown: { type: 'boolean' },
    durationMs: { type: 'number' },
    missingFonts: { type: 'array', items: { type: 'string' } },
    docxPath: { type: 'string' },
    details: {},
  },
  required: ['ok', 'summary', 'outputPath', 'bytes', 'pages', 'pagesKnown',
    'durationMs', 'missingFonts', 'docxPath'],
  additionalProperties: false,
}

function formatBytes(bytes) {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function render(_args, value) {
  return [{ type: 'text', text: String(value?.summary ?? '(没有输出)') }]
}

/**
 * Register the tool.
 * @param {object} ctx host context (needs ctx.tools)
 * @param {{ dshHome: string, configDefaults?: object }} options
 */
export function registerTools(ctx, options = {}) {
  const { dshHome, configDefaults = {} } = options

  ctx.tools.register({
    name: 'md_to_pdf',
    description:
      '把 Markdown（.md）转成 PDF。零安装：走本机已有的 md → docx → pdf 链路（DSH 运行时自带的 python-docx 与 LibreOffice Kit）。'
      + '适合"把某篇设计文档/说明交给别人看"这种需要 PDF 的场合。'
      + '输入路径必填；输出默认与输入同名同目录。转换是串行的，默认 120 秒上限'
      + '（<DSH_HOME>/md-to-pdf/settings.json 的 timeoutMs 可调），临时文件放 <DSH_HOME>/md-to-pdf/tmp/ 并在结束时清理。'
      + '失败会明确报错（输入不存在、不是 md、没权限、超时等）；缺 Python / LibreOffice Kit 时报错里会列出找过的路径，'
      + '并说明是让 dsh 装、还是设环境变量指向现成程序。',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', description: '输入 Markdown 文件的路径（必填，.md / .markdown）' },
        output: { type: 'string', description: '输出 PDF 路径；不给就与输入同名同目录（settings.json 里配了默认输出目录时用它）' },
        title: { type: 'string', description: '文档标题，写进 docx/PDF 的标题属性；不给就不写' },
        toc: { type: 'boolean', description: '是否生成目录；不给就用 settings.json 里的默认值' },
      },
      required: ['input'],
      additionalProperties: false,
    },
    output: { schema: OUTPUT_SCHEMA, render },
    timeoutMs: TOOL_TIMEOUT_MS,
    // Writes files into the user's directories: never safe to run concurrently.
    isConcurrencySafe() {
      return false
    },
    async execute(args) {
      try {
        const value = await convertMarkdown({
          dshHome,
          configDefaults,
          input: args?.input,
          output: args?.output,
          title: args?.title,
          toc: args?.toc,
        })
        const known = value.pages !== null
        const lines = [
          `已生成：${value.outputPath}`,
          `页数：${known ? value.pages : '数不出来（PDF 结构不是平铺的）'}｜大小：${formatBytes(value.bytes)}｜耗时：${(value.durationMs / 1000).toFixed(1)} 秒`
          + `（md→docx ${(value.docxMs / 1000).toFixed(1)}s，docx→pdf ${(value.pdfMs / 1000).toFixed(1)}s）`,
          `目录：${value.toc ? '已生成（无页码，见设计文档）' : '未生成'}`,
          value.docxPath ? `中转 docx 已保留：${value.docxPath}` : null,
          `缺字体：${value.missingFonts.length ? value.missingFonts.join('、') : '无'}`,
          ...value.warnings.map((warning) => `⚠ ${warning}`),
        ].filter(Boolean)
        return {
          ok: true,
          summary: lines.join('\n'),
          outputPath: value.outputPath,
          bytes: value.bytes,
          pages: known ? value.pages : 0,
          pagesKnown: known,
          durationMs: value.durationMs,
          missingFonts: value.missingFonts,
          docxPath: value.docxPath ?? '',
          details: {
            input: value.input,
            backend: value.backend,
            toc: value.toc,
            title: value.title,
            pythonPath: value.pythonPath,
            libreofficeCli: value.libreofficeCli,
            warnings: value.warnings,
          },
        }
      } catch (error) {
        if (error instanceof ConvertFailure) {
          // Prefix the code so the model can tell "bad input" from "engine broke".
          throw new Error(`[${error.code}] ${error.message}`)
        }
        throw error
      }
    },
  })

  ctx.logger?.info?.(`md-to-pdf: 工具 md_to_pdf 已注册，DSH_HOME=${path.resolve(dshHome)}`)
}
