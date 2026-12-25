/**
 * `feishu_configure` invariants. The tool is the only place a human hands over the
 * app secret, so what has to hold is not "it saves things" but four rules:
 *   1. non-secret fields land in `settings.json` and read back;
 *   2. the secret goes to the host credentials store as
 *      `modifyRecord('feishu/app-secret', () => ({kind:'api-key', key}))`;
 *   3. a blank secret is refused and nothing else is written;
 *   4. calling it with no argument at all is refused.
 * On top of that: **the tool result must never carry the secret back out**.
 *
 * Offline: a fake `ctx` collects the registered tool specs and a fake credentials
 * service records the writes. Nothing touches the real `<DSH_HOME>`.
 *
 * Measured behaviour note: the implementation reports refusals as
 * `{ ok: false, error: '…' }` values, NOT as thrown errors — the assertions below
 * pin that, because a thrown-vs-returned change flips what the model sees.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { APP_SECRET_CREDENTIAL_KEY, DEFAULT_SCOPES, readSettings } from '../src/settings.js'
import { registerTools } from '../src/tools.js'

/** Fresh throwaway home; `registerTools` never creates it, so the test does. */
async function withHome(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-configure-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * A fake host context. `tools.register` keeps every spec so the test can call
 * `feishu_configure` directly; `get('credentials')` returns the recorder (or
 * nothing, to model a host without the credentials service).
 */
function harness({ withCredentials = true } = {}) {
  const specs = new Map()
  const writes = []
  const credentials = withCredentials
    ? {
        async modifyRecord(key, factory) {
          const record = factory()
          writes.push({ key, record })
          return record
        },
      }
    : undefined
  const ctx = {
    tools: { register(spec) { specs.set(spec.name, spec) } },
    get(name) { return name === 'credentials' ? credentials : undefined },
  }
  return { ctx, specs, writes }
}

/** Register everything and hand back the configure spec (its absence is a failure). */
function configureSpecOf(specs) {
  const spec = specs.get('feishu_configure')
  assert.ok(spec, 'feishu_configure 必须被 registerTools 注册')
  assert.equal(typeof spec.execute, 'function', 'feishu_configure 必须有 execute')
  assert.deepEqual(
    Object.keys(spec.parameters.properties).sort(),
    ['appId', 'appSecret', 'targetFolderToken'],
    '参数表就是这三个',
  )
  assert.deepEqual(spec.parameters.required, [], '三个参数都可选')
  return spec
}

test('feishu_configure：appId + targetFolderToken 落设置文件，且返回值不含密钥', async () => {
  await withHome(async (home) => {
    const { ctx, specs } = harness()
    registerTools(ctx, { dshHome: home })
    const spec = configureSpecOf(specs)

    const result = await spec.execute({ appId: 'cli_demo123', targetFolderToken: 'fldcnTarget' })
    assert.equal(result.ok, true)
    assert.equal(result.appId, 'cli_demo123')
    assert.equal(result.targetFolderToken, 'fldcnTarget')
    assert.equal(result.appSecretSet, false, '这次没给 secret，就别声称写了')

    const read = await readSettings(home)
    assert.equal(read.appId, 'cli_demo123', 'appId 必须读得回来')
    assert.equal(read.targetFolderToken, 'fldcnTarget', '目标文件夹必须读得回来')
    assert.equal('appSecret' in read, false, '设置文件里永远没有 appSecret 这个键')
  })
})

test('feishu_configure：appSecret 走 modifyRecord，返回值不回显原文', async () => {
  await withHome(async (home) => {
    const secret = 'S3cr3t-App-Secret-abcdef'
    const { ctx, specs, writes } = harness()
    registerTools(ctx, { dshHome: home })
    const spec = configureSpecOf(specs)

    const result = await spec.execute({ appSecret: secret })
    assert.equal(result.ok, true)
    assert.equal(result.appSecretSet, true)

    assert.equal(writes.length, 1, '一次调用只写一次凭据')
    assert.equal(writes[0].key, 'feishu/app-secret', '凭据键固定为 feishu/app-secret')
    assert.deepEqual(writes[0].record, { kind: 'api-key', key: secret }, '记录形状就是 kind + key')

    const serialized = JSON.stringify(result)
    assert.equal(serialized.includes(secret), false, '返回值里绝不能出现密钥原文')

    assert.deepEqual((await readSettings(home)).scopes, [...DEFAULT_SCOPES], 'secret 绝不能写进设置文件')
  })
})

test('feishu_configure：空白 appSecret 被拒绝，且不写任何东西', async () => {
  await withHome(async (home) => {
    const { ctx, specs, writes } = harness()
    registerTools(ctx, { dshHome: home })
    const spec = configureSpecOf(specs)

    const result = await spec.execute({ appSecret: '   ' })
    assert.equal(result.ok, false, '空 secret 是拒绝，不是清除')
    assert.equal(result.appSecretSet, false)
    assert.match(String(result.error), /空串|空 secret/, '错误里要说明"空值不等于清除"')
    assert.equal(writes.length, 0, '被拒绝时一个凭据都不许写')

    const read = await readSettings(home)
    assert.deepEqual(read.scopes, [...DEFAULT_SCOPES], '设置文件保持默认')
    assert.equal(read.appId, '', '设置文件里没有 appId')
  })
})

test('feishu_configure：三个参数都不给 → 拒绝并说明', async () => {
  await withHome(async (home) => {
    const { ctx, specs, writes } = harness()
    registerTools(ctx, { dshHome: home })
    const spec = configureSpecOf(specs)

    const result = await spec.execute({})
    assert.equal(result.ok, false)
    assert.equal(result.appSecretSet, false)
    assert.match(String(result.error), /至少给一个参数/)
    assert.equal(writes.length, 0)
  })
})

test('feishu_configure：宿主没有 credentials 服务时如实失败（不静默成功）', async () => {
  await withHome(async (home) => {
    const { ctx, specs } = harness({ withCredentials: false })
    registerTools(ctx, { dshHome: home })
    const spec = configureSpecOf(specs)

    const result = await spec.execute({ appSecret: 'whatever-value' })
    assert.equal(result.ok, false, '写不进凭据就必须说失败')
    assert.equal(result.appSecretSet, false)
    assert.match(String(result.error), /credentials/)
    assert.equal(JSON.stringify(result).includes('whatever-value'), false, '失败也不能回显密钥')
  })
})

/**
 * The host only accepts `<scope>/<id>` where each segment matches
 * `/^[a-z][a-z0-9-]*$/`. A camelCase key (`feishu/appSecret`) is not skipped but
 * thrown on while the `credentials` service loads, which takes the whole profile
 * down at boot. Pin the shape so a rename can never silently reintroduce it.
 */
test('APP_SECRET_CREDENTIAL_KEY：两段都是小写 kebab-case', () => {
  const segments = APP_SECRET_CREDENTIAL_KEY.split('/')
  assert.equal(segments.length, 2, '凭据键必须是 <scope>/<id> 两段')
  for (const segment of segments) {
    assert.match(segment, /^[a-z][a-z0-9-]*$/, `"${segment}" 不符合宿主凭据键语法`)
  }
})
