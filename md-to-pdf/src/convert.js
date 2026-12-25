/**
 * The conversion itself: markdown -> docx -> pdf.
 *
 * Why a docx leg in the middle (rather than markdown -> pdf directly) is
 * explained in `设计文档`. In short: the machine already has both
 * halves dep-free -- `python-docx` inside the DSH runtime's Python, and
 * LibreOffice Kit inside DSH's Node packages -- so this route needs nothing
 * installed, keeps Chinese text intact, and was measured working end to end.
 *
 * Shape of a run:
 *
 *   <DSH_HOME>/md-to-pdf/tmp/<run>/doc.docx   written by scripts/md_to_docx.py
 *   <DSH_HOME>/md-to-pdf/tmp/<run>/doc.pdf    written by the LibreOffice Kit CLI
 *   -> the pdf is copied to its final path, the scratch directory is removed
 *
 * Nothing half-made is ever left behind: the pdf is only published after it has
 * been checked to be a real PDF, and the scratch directory (`tmp/`) is removed
 * on success **and** on failure. A failure therefore never damages an existing
 * output file, because the copy happens last.
 */
import { access, copyFile, mkdir, rm, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'

import { readPdfInfo } from './pdf-pages.js'
import { LIBREOFFICE_ENV_VAR, PYTHON_ENV_VAR, describeProbe, probeEnvironment } from './probe.js'
import { remainingMs, runProcess, withLock } from './run.js'
import { appendHistory, loadSettings, tmpDir } from './settings.js'

/** Markdown extensions accepted as input. */
export const MARKDOWN_EXTENSIONS = Object.freeze(['.md', '.markdown'])

/** A failure with a stable code, meant to be shown to the user verbatim. */
export class ConvertFailure extends Error {
  constructor(code, message, details = null) {
    super(message)
    this.name = 'ConvertFailure'
    this.code = code
    this.details = details
  }
}

/** The converter script that ships with this plugin. */
export function converterScript() {
  return path.join(import.meta.dirname, '..', 'scripts', 'md_to_docx.py')
}

function isMarkdown(file) {
  return MARKDOWN_EXTENSIONS.includes(path.extname(file).toLowerCase())
}

/** Validate the input path and return its absolute form. */
export async function resolveInput(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new ConvertFailure('input-missing', '必须给输入 md 文件的路径（参数 input）。')
  }
  const absolute = path.resolve(input.trim())
  if (!isMarkdown(absolute)) {
    throw new ConvertFailure(
      'input-not-markdown',
      `输入不是 markdown 文件：${absolute}\n只接受 ${MARKDOWN_EXTENSIONS.join(' / ')} 结尾的文件。`,
    )
  }
  let info
  try {
    info = await stat(absolute)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new ConvertFailure('input-missing', `输入文件不存在：${absolute}`)
    }
    throw new ConvertFailure('input-unreadable', `读不到输入文件：${absolute}\n${error?.message ?? error}`)
  }
  if (!info.isFile()) {
    throw new ConvertFailure('input-not-a-file', `输入不是文件（是目录或别的对象）：${absolute}`)
  }
  try {
    await access(absolute, constants.R_OK)
  } catch {
    throw new ConvertFailure('input-unreadable', `没有读取权限：${absolute}`)
  }
  return absolute
}

/** Work out where the pdf goes. */
export async function resolveOutput({ input, output, settings }) {
  if (typeof output === 'string' && output.trim()) {
    const absolute = path.resolve(output.trim())
    if (path.extname(absolute).toLowerCase() !== '.pdf') {
      throw new ConvertFailure('output-not-pdf', `输出必须是 .pdf 路径：${absolute}`)
    }
    return absolute
  }
  const base = path.basename(input, path.extname(input))
  if (settings.outputDir) {
    return path.join(path.resolve(settings.outputDir), `${base}.pdf`)
  }
  return path.join(path.dirname(input), `${base}.pdf`)
}

/** Turn a failed step into the failure the user should see. */
function stepFailure(kind, label, result) {
  if (result.timedOut) {
    return new ConvertFailure(
      'timeout',
      `${label}超过时限被中止（${kind}）。\n可以调大 <DSH_HOME>/md-to-pdf/settings.json 的 timeoutMs（或 profile 里本插件的 config），或换更小的输入。`,
      { stdout: result.stdout.slice(-2000), stderr: result.stderr.slice(-2000) },
    )
  }
  const tail = (result.stderr || result.stdout || '').trim().slice(-2000)
  return new ConvertFailure(
    kind,
    `${label}失败（退出码 ${result.code ?? '无'}${result.signal ? `，信号 ${result.signal}` : ''}）。${tail ? `\n${tail}` : ''}`,
    { stdout: result.stdout.slice(-2000), stderr: result.stderr.slice(-2000) },
  )
}

/** Parse the single JSON object a step is contracted to print. */
function parseJsonLine(text) {
  const line = String(text ?? '').trim().split('\n').filter(Boolean).pop()
  if (!line) return null
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

/** One unique scratch directory per run. */
function makeRunDir(dshHome, now = Date.now()) {
  const token = `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return path.join(tmpDir(dshHome), token)
}

/**
 * Convert one markdown file to PDF.
 *
 * Serialized internally (see src/run.js), bounded by `settings.timeoutMs`, and
 * recorded in the history whether it succeeds or fails.
 *
 * @returns {Promise<object>} the success record (JSON-serializable, no `undefined`)
 * @throws {ConvertFailure} with a code and a human-readable message
 */
export async function convertMarkdown(options = {}) {
  const {
    dshHome,
    configDefaults = {},
    input,
    output,
    title,
    toc,
    record = true,
    now = () => Date.now(),
    // Where to look for the two external programs. Defaults are right for a
    // real host; tests pin them so that "not found" is reproducible instead of
    // depending on what this machine happens to have installed.
    probeOptions = {},
  } = options

  const settings = await loadSettings(dshHome, configDefaults)
  const startedAt = now()
  const wantedToc = toc === undefined ? settings.toc : toc === true

  return withLock(async () => {
    let runDir = null
    try {
      const absoluteInput = await resolveInput(input)
      const finalPdf = await resolveOutput({ input: absoluteInput, output, settings })

      const program = await probeEnvironment({
        dshHome,
        ...probeOptions,
        // Explicit paths from settings.json win over everything else, but each
        // program has its own: a Python path must never be read as a LibreOffice
        // path.
        pythonPath: settings.pythonPath,
        libreofficeCli: settings.libreofficeCli,
      })
      const python = program.python
      if (!python.ok) {
        throw new ConvertFailure('python-missing', describeProbe('Python（带 python-docx 的那个）', python, PYTHON_ENV_VAR, 'pythonPath'), python.tried)
      }
      const libreoffice = program.libreoffice
      if (!libreoffice.ok) {
        throw new ConvertFailure('libreoffice-missing', describeProbe('LibreOffice Kit CLI', libreoffice, LIBREOFFICE_ENV_VAR, 'libreofficeCli'), libreoffice.tried)
      }

      runDir = makeRunDir(dshHome, startedAt)
      await mkdir(runDir, { recursive: true })
      const scratchDocx = path.join(runDir, 'doc.docx')
      const scratchPdf = path.join(runDir, 'doc.pdf')
      const deadline = startedAt + settings.timeoutMs

      // --- leg 1: markdown -> docx -------------------------------------
      const docxStarted = now()
      const docxArgs = [
        converterScript(),
        '--input', absoluteInput,
        '--output', scratchDocx,
      ]
      if (wantedToc) docxArgs.push('--toc')
      if (typeof title === 'string' && title.trim()) docxArgs.push('--title', title.trim())

      const docxRun = await runProcess({
        command: python.path,
        args: docxArgs,
        label: 'Markdown → DOCX',
        timeoutMs: remainingMs(deadline),
      })
      const docxPayload = parseJsonLine(docxRun.stdout)
      if (docxRun.spawnError) {
        throw new ConvertFailure('python-spawn-failed', `启动 Python 失败：${python.path}\n${docxRun.spawnError}`)
      }
      if (docxRun.timedOut || docxRun.code !== 0 || !docxPayload?.ok) {
        if (docxPayload?.error) {
          throw new ConvertFailure(
            docxPayload.error.code ?? 'docx-failed',
            `Markdown → DOCX 失败：${docxPayload.error.message}`,
            docxPayload.error,
          )
        }
        throw stepFailure('docx-failed', 'Markdown → DOCX', docxRun)
      }
      const docxMs = now() - docxStarted

      // --- leg 2: docx -> pdf ------------------------------------------
      const pdfStarted = now()
      const pdfRun = await runProcess({
        command: process.execPath,
        args: [libreoffice.path, 'convert', '--input', scratchDocx, '--output', scratchPdf],
        label: 'DOCX → PDF',
        timeoutMs: remainingMs(deadline),
      })
      const pdfPayload = parseJsonLine(pdfRun.stdout)
      if (pdfRun.spawnError) {
        throw new ConvertFailure('libreoffice-spawn-failed', `启动 LibreOffice Kit 失败：${process.execPath}\n${pdfRun.spawnError}`)
      }
      if (pdfRun.timedOut || pdfRun.code !== 0 || pdfPayload?.error) {
        if (pdfPayload?.error) {
          throw new ConvertFailure('pdf-failed', `DOCX → PDF 失败（${pdfPayload.code ?? 'failed'}）：${pdfPayload.error}`)
        }
        throw stepFailure('pdf-failed', 'DOCX → PDF', pdfRun)
      }
      const pdfMs = now() - pdfStarted

      // --- publish -----------------------------------------------------
      let info
      try {
        info = await readPdfInfo(scratchPdf)
      } catch (error) {
        throw new ConvertFailure('output-invalid', `转换没有产出可读的 PDF：${error?.message ?? error}`)
      }
      if (!info.signature || info.bytes <= 0) {
        throw new ConvertFailure('output-invalid', '转换产出的文件不是有效的 PDF（缺少 %PDF- 签名或为空）。')
      }

      const keptDocx = settings.keepDocx
        ? path.join(path.dirname(finalPdf), `${path.basename(finalPdf, '.pdf')}.docx`)
        : null

      try {
        await mkdir(path.dirname(finalPdf), { recursive: true })
        await copyFile(scratchPdf, finalPdf)
        if (keptDocx) await copyFile(scratchDocx, keptDocx)
      } catch (error) {
        throw new ConvertFailure('output-unwritable', `写不了输出文件：${finalPdf}\n${error?.message ?? error}`)
      }

      const missingFonts = Array.isArray(pdfPayload.missingFonts) ? pdfPayload.missingFonts : []
      const warnings = []
      if (missingFonts.length) {
        warnings.push(`转换器报告缺字体：${missingFonts.join('、')}（会用品替字体顶上，字形可能与预期不同）`)
      }
      if (info.pages === null) warnings.push('数不出页数（PDF 结构不是平铺的），只报了大小')

      const value = {
        ok: true,
        input: absoluteInput,
        outputPath: finalPdf,
        docxPath: keptDocx,
        bytes: info.bytes,
        pages: info.pages,
        durationMs: now() - startedAt,
        docxMs,
        pdfMs,
        toc: Boolean(docxPayload.toc),
        title: typeof title === 'string' && title.trim() ? title.trim() : null,
        missingFonts,
        warnings,
        backend: typeof pdfPayload.backend === 'string' ? pdfPayload.backend : null,
        pythonPath: python.path,
        libreofficeCli: libreoffice.path,
      }
      if (record) await appendHistory(dshHome, historyRecord(value), settings.historyLimit)
      return value
    } catch (error) {
      const failure = error instanceof ConvertFailure
        ? error
        : new ConvertFailure('convert-failed', String(error?.message ?? error))
      if (record) {
        await appendHistory(dshHome, {
          at: new Date(now()).toISOString(),
          input: typeof input === 'string' ? path.resolve(input) : null,
          output: null,
          durationMs: now() - startedAt,
          ok: false,
          pages: null,
          bytes: null,
          missingFonts: [],
          error: `${failure.code}: ${failure.message.split('\n')[0]}`,
        }, settings.historyLimit).catch(() => {})
      }
      throw failure
    } finally {
      // Scratch space never survives a run -- success, failure or timeout.
      if (runDir) await rm(runDir, { recursive: true, force: true }).catch(() => {})
    }
  })
}

/** Trim a success value down to the fields the history keeps. */
function historyRecord(value) {
  return {
    at: new Date().toISOString(),
    input: value.input,
    output: value.outputPath,
    durationMs: value.durationMs,
    ok: true,
    pages: value.pages,
    bytes: value.bytes,
    missingFonts: value.missingFonts,
    error: null,
  }
}
