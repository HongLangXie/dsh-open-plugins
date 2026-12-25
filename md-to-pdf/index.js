/**
 * dsh-plugin-md-to-pdf — host half.
 *
 * Turns a Markdown file into a PDF through the route this machine already has
 * and that was measured working: **md → docx → pdf**, using `python-docx` from
 * the DSH runtime's Python and LibreOffice Kit from DSH's own Node packages.
 * Nothing is installed, and the plugin carries only the one conversion script.
 *
 * Two entries, both live: the model-side tool `md_to_pdf` and the "转成 PDF"
 * button in the file preview header (which needs the small remote service in
 * src/remote.js). **There is no settings page** -- when a program is missing the
 * conversion failure says what to install (src/probe.js `describeProbe()`).
 *
 * Design notes (why a docx leg, the two absolute paths, the three pitfalls and
 * how to verify) are in `设计文档`.
 * Zero dependencies, no build step: the source is the artifact
 * (DSH 插件规范 第一节).
 */

import { resolveDshHome } from './src/home.js'
import { registerRemote } from './src/remote.js'
import { registerTools } from './src/tools.js'

export const name = 'md-to-pdf'

/**
 * Only `tools` is a hard dependency (the tool is the point of the plugin).
 * The remote service needs `typert`, which exists only in a profile with a web
 * UI, so it is requested optionally inside src/remote.js instead of here.
 */
export const inject = ['tools']

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  registerTools(ctx, { dshHome, configDefaults: config })
  registerRemote(ctx, { dshHome, configDefaults: config })
  ctx.logger?.info?.(`md-to-pdf: 已注册工具 md_to_pdf 与预览入口（无设置页），DSH_HOME=${dshHome}`)
}
