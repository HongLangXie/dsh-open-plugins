/**
 * The host half: plugin entry, tool registration and the tool's failure policy.
 *
 * What this pins down:
 *
 * 1. **The plugin entry is what the spec says**: `name` equals the directory
 *    name, `inject` declares the hard dependency (`tools`) and no soft one, and
 *    `apply` registers exactly one tool.
 * 2. **The tool's parameter surface is narrow** (`additionalProperties: false`)
 *    and `input` is the only required field.
 * 3. **`isConcurrencySafe()` is false.** Conversions write files and are
 *    serialized internally; claiming safety here would let two runs overlap.
 * 4. **A failed conversion throws**, with the failure code visible in the
 *    message. Returning `ok: false` would let the model read a missing file as
 *    a finished job.
 * 5. **`typert` is a soft dependency.** A profile without a web UI must still
 *    load the plugin and register the tool.
 *
 * The fake context is a Proxy that throws on undeclared services and only runs
 * an `inject` callback when its keys are ready, so a plugin that reaches for a
 * service it never declared fails here rather than on a real machine
 * (DSH 插件规范 第五节).
 *
 * Run: node --test test/tools.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as plugin from '../index.js'
import { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from '../src/settings.js'
import { cordisLikeCtx } from './helpers.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')

/** Run `body` with DSH_HOME pointed at `home`, restoring it afterwards. */
function withDshHome(home, body) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    return body()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

/** Boot the host half and return the registered tool plus the fake context. */
function boot(home, config = {}) {
  const fake = cordisLikeCtx()
  withDshHome(home, () => plugin.apply(fake.ctx, config))
  return fake
}

test('插件入口：name 与目录名一致，只硬依赖 tools', () => {
  assert.equal(plugin.name, path.basename(pluginDir), 'name 必须等于目录名')
  assert.deepEqual(plugin.inject, ['tools'], '只声明真正硬依赖的那一个服务')
  assert.equal(typeof plugin.apply, 'function')
  // 硬依赖写进了 inject，apply 里就不该再判空（插件规范 第五节 纪律 1）
  assert.ok(!/if\s*\(\s*!ctx\.tools/.test(plugin.apply.toString()))
})

test('工具 md_to_pdf：参数面窄、只 required input、并发不安全、有外层超时', () => {
  const { tools } = boot(tmpdir())
  assert.equal(tools.length, 1, '宿主半边应当只注册一个工具')
  const tool = tools[0]

  assert.equal(tool.name, 'md_to_pdf')
  assert.match(tool.description, /Markdown/)
  assert.match(tool.description, /PDF/)
  assert.match(tool.description, /串行/, '说明里要写清边界：同一时间只跑一个')
  assert.match(tool.description, /超时/, '说明里要写清有超时上限')

  const { parameters } = tool
  assert.equal(parameters.type, 'object')
  assert.deepEqual(Object.keys(parameters.properties).sort(), ['input', 'output', 'title', 'toc'])
  assert.deepEqual(parameters.required, ['input'], '只有输入是必填')
  assert.equal(parameters.additionalProperties, false, '参数面要窄')

  const types = { input: 'string', output: 'string', title: 'string', toc: 'boolean' }
  for (const [key, type] of Object.entries(types)) {
    assert.equal(parameters.properties[key].type, type, `${key} 的类型`)
    assert.ok(parameters.properties[key].description, `${key} 要有说明`)
  }

  assert.equal(tool.isConcurrencySafe(), false, '写文件的工具有副作用，不许并发')
  assert.ok(tool.timeoutMs > DEFAULT_TIMEOUT_MS, '外层超时要大于内层，好让内层先给出干净的错误')
  assert.ok(tool.timeoutMs > MAX_TIMEOUT_MS, '内层上限可配到 10 分钟，外层必须比它更宽')

  // 返回值的形状：产物路径 / 页数 / 大小 / 耗时 / 缺字体
  const props = tool.output.schema.properties
  for (const key of ['outputPath', 'pages', 'bytes', 'durationMs', 'missingFonts', 'summary']) {
    assert.ok(props[key], `返回值里必须有 ${key}`)
  }
  for (const key of ['ok', 'summary', 'outputPath', 'bytes', 'pages', 'durationMs', 'missingFonts']) {
    assert.ok(tool.output.schema.required.includes(key), `${key} 必须声明为必填`)
  }
  assert.equal(typeof tool.output.render, 'function')
  assert.match(tool.output.render({}, { summary: 'S' })[0].text, /S/)
})

test('输入不存在 → **抛错**（不是返回 ok:false 假装成功），且错误里带得出失败码', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'md-to-pdf-tools-'))
  try {
    const { tools } = boot(home)
    const tool = tools[0]
    await assert.rejects(
      () => tool.execute({ input: path.join(home, 'nope.md') }),
      (error) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /\[input-missing\]/, '失败码要写在最前面，模型才分得清是输入的问题还是引擎的问题')
        assert.match(error.message, /nope\.md/, '要带上出问题的路径')
        return true
      },
    )

    await assert.rejects(() => tool.execute({ input: 'not-markdown.txt' }), /\[input-not-markdown\]/)
    await assert.rejects(() => tool.execute({}), /\[input-missing\]/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('有 typert 的 profile：描述符注册到 typert，服务挂到 reflect，且真能调（只剩 convert）', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'md-to-pdf-tools-'))
  try {
    const registered = []
    const fake = cordisLikeCtx({
      typert: { register: (contribution) => { registered.push(contribution); return () => {} } },
      reflect: { provide: (namespace, service) => { registered.push({ namespace, service }) } },
    })
    withDshHome(home, () => plugin.apply(fake.ctx, {}))

    const registration = registered.find((item) => item.package === 'dsh-plugin-md-to-pdf')
    assert.ok(registration, '要往 typert 注册本插件的调用描述符')
    assert.equal(registration.face, 'host')
    assert.deepEqual(registration.invocations.map((item) => item.method), ['convert'], '设置页拆掉后只剩预览按钮用的 convert')
    assert.equal(fake.tools.length, 1, '挂远程服务不影响注册工具')

    const provided = registered.find((item) => item.namespace === 'md-to-pdf')
    assert.ok(provided, '要把服务挂到 reflect 上，客户端才拿得到')
    assert.deepEqual(Object.keys(provided.service), ['convert'], '多一个方法就是设置页在悄悄复活')
    assert.ok(provided.service.typertRemote, '网关要求 typertRemote 绑定，否则每次都是 binding-invalid')

    // 失败走信封，而不是把异常丢过边界
    const rejected = await provided.service.convert({ input: 42 })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'bad-request')

    const missing = await provided.service.convert({ input: path.join(home, 'nope.md') })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'input-missing')
    assert.match(missing.error.message, /nope\.md/, '错误里要带出问题的路径')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('没有 typert 的 profile：插件照常装载（工具在，软依赖不写进 inject）', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'md-to-pdf-tools-'))
  try {
    const { tools } = boot(home)
    assert.equal(tools.length, 1, '工具不受影响')
    // 这条同时证明 apply 没有直接碰 ctx.typert：碰了这里就会因没 inject 而抛错
    assert.ok(!plugin.inject.includes('typert'), 'typert 是软依赖，不许写进 inject')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('profile 传进来的 config 只当兜底默认值', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'md-to-pdf-tools-'))
  try {
    // apply 收下这份 config（不该因此崩），实际生效值由 loadSettings 决定
    boot(home, { toc: true, timeoutMs: 30_000 })
    const { loadSettings, writeSettings } = await import('../src/settings.js')

    // 盘上没有设置时，profile 的兜底就是生效值
    assert.equal((await loadSettings(home, { toc: true, timeoutMs: 30_000 })).timeoutMs, 30_000)
    // 盘上有设置时，它压过 profile 的兜底（连值为 false 的也算数）
    await writeSettings(home, { toc: false })
    assert.equal((await loadSettings(home, { toc: true })).toc, false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
