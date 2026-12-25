/**
 * Input validation and the failure branches of `src/convert.js`.
 *
 * The point of this file: every way a conversion can fail must produce a
 * **named, specific** failure -- not a stack trace and not a silent no-op. The
 * cases the user asked about explicitly come first (missing file, not markdown,
 * unreadable, timeout), followed by "the surrounding environment is not what we
 * expect" (no Python, no LibreOffice Kit CLI).
 *
 * The probe is pinned through the `environment` seam so "program not found" is
 * reproducible here instead of depending on what this machine has installed.
 *
 * Run: node --test test/convert.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { ConvertFailure, convertMarkdown, resolveInput, resolveOutput } from '../src/convert.js'
import { DEFAULT_SETTINGS, historyFile, readSettings, writeSettings } from '../src/settings.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'md-to-pdf-convert-'))

/**
 * A probe configuration in which neither program can be found.
 *
 * `discover: false` matters: with the installation search enabled, the probe
 * would go looking on this machine's drives and *find* the real DSH install,
 * which would make "not found" depend on the machine. The search itself is
 * covered in test/probe.test.mjs.
 */
const EMPTY_PROBE = Object.freeze({
  env: {},
  profileDir: '',
  discover: false,
  execPath: path.join(tmpdir(), 'md-to-pdf-no-such-node', 'node.exe'),
})

/** Assert that `run` fails with one specific code, and return the failure. */
async function failsWith(code, run) {
  try {
    await run()
  } catch (error) {
    assert.ok(error instanceof ConvertFailure, `应当是 ConvertFailure，实际是 ${error?.name}`)
    assert.equal(error.code, code, `期望失败码 ${code}，实际 ${error.code}：${error.message}`)
    assert.ok(error.message.length > 0, '失败必须带一句人话')
    return error
  }
  throw new Error(`期望以 ${code} 失败，但它成功了`)
}

test('输入校验：缺参数 / 不存在 / 不是 md / 是目录 —— 四种都报得明确', async () => {
  const home = await makeTmp()
  try {
    await failsWith('input-missing', () => convertMarkdown({ dshHome: home, input: undefined }))
    await failsWith('input-missing', () => convertMarkdown({ dshHome: home, input: '   ' }))

    const missing = await failsWith('input-missing', () => convertMarkdown({ dshHome: home, input: path.join(home, 'nope.md') }))
    assert.match(missing.message, /nope\.md/, '要把出问题的路径写出来')
    assert.ok(!/LibreOffice|Python/.test(missing.message), '输入的问题不该报到转换器头上')

    // 后缀不对（文件确实存在也不行）
    const txt = path.join(home, 'note.txt')
    await writeFile(txt, '# hi\n', 'utf8')
    const notMarkdown = await failsWith('input-not-markdown', () => convertMarkdown({ dshHome: home, input: txt }))
    assert.match(notMarkdown.message, /note\.txt/)
    assert.match(notMarkdown.message, /\.md/, '要说清只接受什么后缀')

    // 目录（即使名字以 .md 结尾）
    const dir = path.join(home, 'folder.md')
    await mkdir(dir, { recursive: true })
    await failsWith('input-not-a-file', () => convertMarkdown({ dshHome: home, input: dir }))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('resolveInput：合法 md 解析成绝对路径；.markdown 与大小写后缀都认', async () => {
  const home = await makeTmp()
  try {
    const long = path.join(home, 'doc.markdown')
    await writeFile(long, '# 标题\n', 'utf8')
    assert.equal(await resolveInput(long), path.resolve(long))
    const upper = path.join(home, 'DOC.MD')
    await writeFile(upper, '# 标题\n', 'utf8')
    assert.equal(await resolveInput(upper), path.resolve(upper))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('输出路径：默认与输入同名同目录；配了默认输出目录就用它；不是 .pdf 就拒绝', async () => {
  const input = path.join('C:', 'docs', '设计.md')
  assert.equal(
    await resolveOutput({ input, output: undefined, settings: DEFAULT_SETTINGS }),
    path.join('C:', 'docs', '设计.pdf'),
  )
  assert.equal(
    await resolveOutput({ input, output: undefined, settings: { ...DEFAULT_SETTINGS, outputDir: path.join('C:', 'out') } }),
    path.join('C:', 'out', '设计.pdf'),
  )
  assert.equal(
    await resolveOutput({ input, output: path.join('C:', 'x', 'given.pdf'), settings: { ...DEFAULT_SETTINGS, outputDir: path.join('C:', 'out') } }),
    path.join('C:', 'x', 'given.pdf'),
    '显式给的输出压过默认目录',
  )
  await failsWith('output-not-pdf', () => resolveOutput({ input, output: 'out.txt', settings: DEFAULT_SETTINGS }))
})

test('环境缺失时报的是**可诊断的**错，而且不会留下半成品', async () => {
  const home = await makeTmp()
  try {
    const source = path.join(home, 'input.md')
    await writeFile(source, '# 标题\n\n正文。\n', 'utf8')

    const noPython = await failsWith('python-missing', () => convertMarkdown({
      dshHome: home, input: source, probeOptions: EMPTY_PROBE,
    }))
    assert.match(noPython.message, /没有找到/)
    assert.match(noPython.message, /已按顺序尝试/)
    assert.ok(Array.isArray(noPython.details) && noPython.details.length > 0, '要把试过的路径作为数据带出来')
    assert.ok(noPython.details.every((item) => typeof item.pattern === 'string'))

    // 让 Python "找到"（存在的任意文件即可），于是失败点挪到 LibreOffice 那边
    const fakePython = path.join(home, 'fake-python.exe')
    await writeFile(fakePython, '', 'utf8')
    await writeSettings(home, { pythonPath: fakePython })
    const noLibreOffice = await failsWith('libreoffice-missing', () => convertMarkdown({
      dshHome: home, input: source, probeOptions: EMPTY_PROBE,
    }))
    assert.match(noLibreOffice.message, /LibreOffice Kit CLI/)

    // 失败也要进历史（0.1.6 起没有界面展示它，但账要留）
    const history = JSON.parse(await readFile(historyFile(home), 'utf8'))
    assert.ok(Array.isArray(history) && history.length >= 1)
    assert.equal(history[0].ok, false)
    assert.equal(history[0].output, null)
    assert.match(history[0].error, /libreoffice-missing/, '记的是失败码，不是一整段堆栈')
    assert.ok(history[0].input.endsWith('input.md'))

    // 失败不该产出 PDF，临时目录也要清干净
    const entries = await readdir(home)
    assert.deepEqual(entries.filter((name) => name.endsWith('.pdf')), [], '失败不该产出 PDF')
    const leftovers = await readdir(path.join(home, 'md-to-pdf', 'tmp')).catch(() => [])
    assert.deepEqual(leftovers, [], '临时目录不许留东西')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('record: false 时不写历史（只读探测用得上）', async () => {
  const home = await makeTmp()
  try {
    const source = path.join(home, 'input.md')
    await writeFile(source, '# x\n', 'utf8')
    await failsWith('python-missing', () => convertMarkdown({
      dshHome: home, input: source, record: false, probeOptions: EMPTY_PROBE,
    }))
    const entries = await readdir(home)
    assert.ok(!entries.includes('md-to-pdf'), '没有记录就不该建任何插件目录')
    assert.deepEqual(await readSettings(home), DEFAULT_SETTINGS)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('同一时间只跑一个：并发发起三个，历史里是三条、且没有互相踩踏', async () => {
  const home = await makeTmp()
  try {
    const source = path.join(home, 'input.md')
    await writeFile(source, '# x\n', 'utf8')
    const failures = await Promise.allSettled([
      convertMarkdown({ dshHome: home, input: source, probeOptions: EMPTY_PROBE }),
      convertMarkdown({ dshHome: home, input: source, probeOptions: EMPTY_PROBE }),
      convertMarkdown({ dshHome: home, input: source, probeOptions: EMPTY_PROBE }),
    ])
    assert.ok(failures.every((item) => item.status === 'rejected'), '三个都该失败（没有转换器）')
    const history = JSON.parse(await readFile(historyFile(home), 'utf8'))
    assert.equal(history.length, 3, '每一次尝试都要留下一条记录（串行队列没把谁丢掉）')
    assert.ok(history.every((record) => record.ok === false))

    // 队列没有被某一次的失败毒住：再来一次还能正常跑完并记账
    await failsWith('python-missing', () => convertMarkdown({ dshHome: home, input: source, probeOptions: EMPTY_PROBE }))
    assert.equal(JSON.parse(await readFile(historyFile(home), 'utf8')).length, 4)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
