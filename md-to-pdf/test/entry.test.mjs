/**
 * The host half of the user-facing entry: the `convert` remote method.
 *
 * Three things are worth pinning down here:
 *  1. a malformed request is rejected **before** any file or process work;
 *  2. "path not there" / "not markdown" keep their existing failure codes, so
 *     the card can show the same diagnosable text as the tool;
 *  3. a conversion failure's code survives the RPC envelope (it must not turn
 *     into a generic "unknown error" on the other side).
 *
 * The success case uses a **fake converter** on purpose: this test must not run
 * LibreOffice. The real pipeline is covered by convert.test.mjs.
 *
 * Run: node --test test/entry.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ConvertFailure } from '../src/convert.js'
import {
  REMOTE_NAMESPACE,
  REMOTE_PACKAGE,
  bindRemoteService,
  createRemoteService,
  registerRemote,
  remoteInvocations,
} from '../src/remote.js'

const here = path.dirname(fileURLToPath(import.meta.url))

/** Windows 上临时目录可能刚写完还被占用，rm 会抛 EPERM；重试几次再放弃。 */
async function rmWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  // 最后一次仍失败就吞掉：清理失败不该让用例红（临时目录由系统回收）
}

async function tempHome(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'md-to-pdf-entry-'))
  t.after(() => rmWithRetry(dir))
  return dir
}

const FAKE_SUCCESS = {
  ok: true,
  input: 'D:\\docs\\a.md',
  outputPath: 'D:\\docs\\a.pdf',
  docxPath: null,
  bytes: 1024,
  pages: 2,
  durationMs: 1000,
  docxMs: 100,
  pdfMs: 900,
  toc: false,
  title: null,
  missingFonts: [],
  warnings: [],
  backend: 'fake',
  pythonPath: 'python',
  libreofficeCli: 'cli.js',
}

test('参数校验：请求形状不对时在碰文件之前就拒绝（bad-request）', async (t) => {
  const dshHome = await tempHome(t)
  const service = createRemoteService({ dshHome })

  for (const request of [null, undefined, 42, [], {}, { input: '' }, { input: '   ' }, { input: 42 }]) {
    const result = await service.convert(request)
    assert.equal(result.ok, false, `应该拒绝：${JSON.stringify(request)}`)
    assert.equal(result.error.code, 'bad-request')
    assert.equal(typeof result.error.message, 'string')
  }
  for (const request of [{ input: 'a.md', output: 1 }, { input: 'a.md', title: 2 }, { input: 'a.md', toc: 'yes' }]) {
    const result = await service.convert(request)
    assert.equal(result.error.code, 'bad-request', `类型不对也要拒绝：${JSON.stringify(request)}`)
  }
})

test('路径校验沿用转换核心的失败码：不存在 / 不是 .md（不真跑转换）', async (t) => {
  const dshHome = await tempHome(t)
  const service = createRemoteService({ dshHome })

  const missing = await service.convert({ input: path.join(here, 'definitely-not-there.md') })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'input-missing')
  assert.match(missing.error.message, /definitely-not-there\.md/, '错误里要带出问题的路径')

  const notMarkdown = await service.convert({ input: path.join(here, 'entry.test.mjs') })
  assert.equal(notMarkdown.ok, false)
  assert.equal(notMarkdown.error.code, 'input-not-markdown')
  assert.match(notMarkdown.error.message, /\.md/)
})

test('成功路径：用假转换器，确认参数被原样交给核心、返回值进信封', async (t) => {
  const dshHome = await tempHome(t)
  const calls = []
  const service = createRemoteService({
    dshHome,
    convertImpl: async (options) => { calls.push(options); return FAKE_SUCCESS },
  })

  const result = await service.convert({
    input: 'D:\\docs\\a.md',
    output: 'D:\\docs\\out.pdf',
    title: '标题',
    toc: true,
    ignored: '客户端多传的字段不进核心',
  })

  assert.equal(result.ok, true)
  assert.deepEqual(result.value, FAKE_SUCCESS)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].input, 'D:\\docs\\a.md')
  assert.equal(calls[0].output, 'D:\\docs\\out.pdf')
  assert.equal(calls[0].title, '标题')
  assert.equal(calls[0].toc, true)
  assert.equal(calls[0].dshHome, dshHome)
  assert.equal(calls[0].ignored, undefined)
})

test('失败展示：转换失败码必须穿过信封（不能被压成通用错误）', async (t) => {
  const dshHome = await tempHome(t)

  const timeout = createRemoteService({
    dshHome,
    convertImpl: async () => { throw new ConvertFailure('timeout', 'DOCX → PDF 超过时限被中止。') },
  })
  const first = await timeout.convert({ input: 'D:\\docs\\a.md' })
  assert.deepEqual(first, { ok: false, error: { code: 'timeout', message: 'DOCX → PDF 超过时限被中止。' } })

  const broken = createRemoteService({
    dshHome,
    convertImpl: async () => { throw new Error('boom') },
  })
  const second = await broken.convert({ input: 'D:\\docs\\a.md' })
  assert.deepEqual(second, { ok: false, error: { code: 'convert-failed', message: 'boom' } })
})

test('服务器只暴露 convert：设置页的方法不许再挂回网关', async (t) => {
  const dshHome = await tempHome(t)
  const service = createRemoteService({ dshHome })
  assert.deepEqual(Object.keys(service), ['convert'], '多一个方法就是设置页在悄悄复活')
})

// ---------- the link that was dead: the gateway binding ----------

/**
 * The minimum `@deepseek-ai/dsh-api-gateway` asks of a Remote receiver since
 * DSH 0.2.x (`validateBinding()` :1698 / `readBinding()` :1707, called before the
 * business method at :1194): the Service resolved from the descriptor's `service`
 * key must carry a `typertRemote` binding that points back at itself and names
 * the same namespace. Without it every call fails with
 * `gateway/binding-invalid` **before** the method runs.
 */
function assertGatewayBinding(service, serviceKey, namespace) {
  const binding = service.typertRemote
  assert.ok(binding, '服务必须带 typertRemote 绑定（否则网关回 gateway/binding-invalid）')
  assert.equal(binding.service, service, 'binding.service 必须就是被提供的那个对象')
  assert.equal(binding.serviceKey, serviceKey)
  assert.equal(binding.namespace, namespace)
  assert.ok(Object.isFrozen(binding), '绑定必须是冻结的')
}

test('服务带上网关要求的 typertRemote 绑定（不然按钮点了只会得到 binding-invalid）', async (t) => {
  const dshHome = await tempHome(t)
  const service = createRemoteService({ dshHome })
  assert.equal(bindRemoteService(service), service, '原地加绑定，返回同一个对象')
  assertGatewayBinding(service, REMOTE_NAMESPACE, REMOTE_NAMESPACE)
  // Idempotent: a second call must not replace the first binding.
  const binding = service.typertRemote
  assert.equal(bindRemoteService(service).typertRemote, binding)
})

test('registerRemote：描述符进 typert，provide 出去的正是带上绑定的那个服务', async (t) => {
  const dshHome = await tempHome(t)
  const captured = { invocations: null, provided: null, injectKeys: null }
  const scope = {
    effect: (fn) => fn(),
    typert: { register: (contribution) => { captured.invocations = contribution; return () => {} } },
    reflect: { provide: (namespace, service) => { captured.provided = { namespace, service } } },
  }
  const ctx = {
    inject: (keys, callback) => { captured.injectKeys = keys; callback(scope) },
    logger: { info() {} },
  }

  registerRemote(ctx, { dshHome, configDefaults: {} })

  assert.deepEqual(captured.injectKeys, ['typert'], 'typert 是软依赖')
  assert.ok(captured.invocations, '必须向 typert 注册 invocations')
  assert.equal(captured.invocations.face, 'host')
  assert.equal(captured.invocations.package, REMOTE_PACKAGE)
  assert.equal(captured.invocations.invocations.length, remoteInvocations().length)
  assert.deepEqual(captured.invocations.invocations.map((item) => item.method), ['convert'])
  assert.ok(captured.provided, '必须 provide 远程服务')
  assert.equal(captured.provided.namespace, REMOTE_NAMESPACE)
  assertGatewayBinding(captured.provided.service, REMOTE_NAMESPACE, REMOTE_NAMESPACE)
  assert.equal(typeof captured.provided.service.convert, 'function', '这个对象还得真的带业务方法')
})
