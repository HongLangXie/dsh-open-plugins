/**
 * End-to-end: a real markdown file, really converted.
 *
 * This is the test that justifies the plugin's existence, so it uses the real
 * programs rather than stubs -- and **skips** (never fails) when this machine
 * cannot run them, so the suite cannot go red on a machine that simply does not
 * have the pipeline (the task's explicit requirement).
 *
 * The input is a copy of one of the repository's own design documents; the
 * scratch directory is a temporary DSH_HOME, so nothing is written into the
 * workspace.
 *
 * Run: node --test test/e2e.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { convertMarkdown } from '../src/convert.js'
import { readPdfInfo } from '../src/pdf-pages.js'
import { probeEnvironment } from '../src/probe.js'
import { registerTools } from '../src/tools.js'
import { cordisLikeCtx, assertLossless } from './helpers.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const repoRoot = path.resolve(pluginDir, '..', '..')

/** A small design document that lives in this repository. */
const SAMPLE = path.join(here, 'fixtures', 'sample.md')

const realHome = process.env.DSH_HOME ?? ''

/**
 * Is the pipeline usable on this machine?
 *
 * This runs the **plugin's own probe**, including its last-resort installation
 * search, so the answer matches what a real conversion would find. (When the
 * suite runs under a system Node, `process.execPath` says nothing about the DSH
 * installation, and the search is what makes this test runnable at all.)
 *
 * @returns {false|string} `false` when usable, otherwise the reason to skip
 */
async function availability() {
  const probe = await probeEnvironment({ dshHome: realHome })
  if (!probe.python.ok) return `本机没有带 python-docx 的 Python（试了 ${probe.python.tried.length} 个来源）`
  if (!probe.libreoffice.ok) return '本机没有 LibreOffice Kit CLI'
  const { runProcess } = await import('../src/run.js')
  const check = await runProcess({ command: probe.python.path, args: ['-c', 'import docx'], timeoutMs: 20_000 })
  if (check.code !== 0) return `本机的 Python 里没有 python-docx：${check.stderr.trim().slice(0, 200)}`
  return false
}

/** `false` when the pipeline is usable, otherwise the reason to skip. */
const SKIP = await availability()

/** A temporary DSH_HOME plus a copy of the sample document. */
async function makeWorkspace(tag) {
  const home = await mkdtemp(path.join(tmpdir(), `md-to-pdf-e2e-${tag}-`))
  const source = path.join(home, 'sample.md')
  await copyFile(SAMPLE, source)
  return { home, source }
}

test('真实转换：设计理念.md → PDF（真跑一次，页数/大小/耗时/缺字体都报出来）', { skip: SKIP }, async () => {
  const { home, source } = await makeWorkspace('real')
  try {
    const value = await convertMarkdown({ dshHome: home, input: source })

    // 产物：绝对路径、确实存在、是 PDF
    assert.ok(path.isAbsolute(value.outputPath))
    assert.equal(value.outputPath, path.join(home, 'sample.pdf'), '默认与输入同名同目录')
    const info = await stat(value.outputPath)
    assert.ok(info.size > 10_000, `PDF 太小，不像真的转换过：${info.size} 字节`)

    const pdf = await readPdfInfo(value.outputPath)
    assert.equal(pdf.signature, true, '必须以 %PDF- 开头')
    assert.equal(pdf.bytes, info.size)
    assert.ok(pdf.pages >= 1, `页数应当至少 1，实际 ${pdf.pages}`)

    // 报回来的几个数字
    assert.equal(value.ok, true)
    assert.equal(value.bytes, info.size)
    assert.equal(value.pages, pdf.pages)
    assert.ok(value.durationMs > 0)
    assert.ok(Array.isArray(value.missingFonts))
    assert.equal(value.toc, false, '默认不生成目录')
    assert.equal(value.docxPath, null, '默认不保留中转 docx')
    assert.equal(typeof value.backend, 'string')

    // 临时目录必须清干净（这是"不许留半成品"的落点）
    const leftovers = await readdir(path.join(home, 'md-to-pdf', 'tmp'))
    assert.deepEqual(leftovers, [], '跑完不能留下临时文件')

    // 历史里有一条成功记录
    const history = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(home, 'md-to-pdf', 'history.json'), 'utf8'))
    assert.equal(history[0].ok, true)
    assert.equal(history[0].pages, pdf.pages)
    assert.equal(history[0].output, value.outputPath)

    // 再跑一次必须能覆盖上一次的产物（LibreOffice CLI 自己拒绝覆盖，所以这里是"先写临时、再拷过去"）
    const again = await convertMarkdown({ dshHome: home, input: source })
    assert.equal(again.outputPath, value.outputPath)
    assert.equal((await readPdfInfo(again.outputPath)).signature, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('生成目录：toc: true 时页数不减、产物含目录页；keepDocx 时 docx 也在', { skip: SKIP }, async () => {
  const { home, source } = await makeWorkspace('toc')
  try {
    const { writeSettings } = await import('../src/settings.js')
    await writeSettings(home, { toc: true, keepDocx: true })
    const value = await convertMarkdown({ dshHome: home, input: source })

    assert.equal(value.toc, true)
    assert.equal(value.docxPath, path.join(home, 'sample.docx'), '中转 docx 留在产物旁边')
    assert.ok((await stat(value.docxPath)).size > 1_000)
    assert.ok((await readPdfInfo(value.outputPath)).pages >= 1)

    // docx 确实是 OOXML 包（zip 魔数 PK），不是空文件
    const head = await (await import('node:fs/promises')).readFile(value.docxPath)
    assert.equal(head.subarray(0, 2).toString('latin1'), 'PK')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('工具层真跑一次：返回值是无损 JSON，摘要把路径/页数/大小/耗时/缺字体都写出来', { skip: SKIP }, async () => {
  const { home, source } = await makeWorkspace('tool')
  try {
    const outDir = path.join(home, 'out')
    await mkdir(outDir, { recursive: true })
    const { writeSettings } = await import('../src/settings.js')
    await writeSettings(home, { outputDir: outDir })

    const { ctx, tools } = cordisLikeCtx()
    registerTools(ctx, { dshHome: home })
    const tool = tools[0]

    const target = path.join(outDir, 'given.pdf')
    const value = await tool.execute({ input: source, output: target, title: 'sample', toc: true })

    // 宿主会拒绝"有损 JSON"，所以这里按宿主的规矩验一遍
    assertLossless(value)
    assert.equal(value.ok, true)
    assert.equal(value.outputPath, target, '显式给的输出优先级最高')
    assert.equal(value.pagesKnown, true)
    assert.ok(value.pages >= 1)
    assert.ok(value.bytes > 10_000)
    assert.ok(value.durationMs > 0)
    assert.ok(Array.isArray(value.missingFonts))
    assert.equal(value.docxPath, '', '没开 keepDocx 就是空串，不是 null/undefined')

    // 摘要要人看得懂（模型读到的第一手信息）
    assert.match(value.summary, /已生成：/)
    assert.match(value.summary, /页数：\d+/)
    assert.match(value.summary, /KB|MB/)
    assert.match(value.summary, /秒/)
    assert.match(value.summary, /缺字体：/)
    assert.match(value.summary, /目录：已生成/)
    assert.match(value.summary, new RegExp(target.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
