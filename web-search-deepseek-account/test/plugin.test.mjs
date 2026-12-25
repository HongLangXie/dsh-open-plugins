/**
 * 宿主半边的装配测试：注册了什么、撤销得了吗、软依赖怎么取、状态怎么读。
 *
 * 假 ctx 按插件规范第五节做成"会抛错"的：声明之外的服务键一碰就抛
 * `cannot get property "X" without inject`——普通对象会让测试比真宿主宽松。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { apply, configuredSearchProvider, inject, name as pluginName } from '../index.js'
import { SEARCH_PROVIDER_ID } from '../src/backends.js'
import { resolveOptions } from '../src/provider.js'

function cordisLikeCtx({ services = {} } = {}) {
  const provided = new Set(Object.keys(services))
  const target = {
    inject(keys, callback) {
      for (const key of keys) {
        if (!provided.has(key)) throw new Error(`cannot get property "${key}" without inject`)
      }
      return callback(target)
    },
    get(key) {
      return services[key]
    },
  }
  for (const [key, value] of Object.entries(services)) target[key] = value
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop]
      if (typeof prop === 'string' && !provided.has(prop)) {
        throw new Error(`cannot get property "${String(prop)}" without inject`)
      }
      return undefined
    },
  })
}

/** 真宿主里 seam 的 config 只有 get、没有 set —— 假替身也照这个形状做。 */
function fakeServices({ account, credentials, configured = SEARCH_PROVIDER_ID } = {}) {
  const registered = []
  const tools = []
  const web = {
    config: { searchProvider: { get: () => configured } },
    registerSearchProvider(provider) {
      registered.push(provider)
      return () => registered.pop()
    },
  }
  const services = {
    web,
    tools: { register(definition) { tools.push(definition); return () => tools.pop() } },
  }
  if (account !== undefined) services.deepseekAccount = account
  if (credentials !== undefined) services.credentials = credentials
  return { services, registered, tools, web }
}

const toolNamed = (tools, name) => tools.find((tool) => tool.name === name)

test('插件名与目录名一致', () => {
  assert.equal(pluginName, 'web-search-deepseek-account')
  assert.deepEqual(inject, ['web', 'tools'])
})

test('apply 注册一个多后端搜索提供方 + 一个只读状态工具', () => {
  const { services, registered, tools } = fakeServices()
  apply(cordisLikeCtx({ services }), undefined)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, SEARCH_PROVIDER_ID)
  assert.equal(typeof registered[0].search, 'function')
  assert.deepEqual(tools.map((tool) => tool.name), ['web_search_deepseek_status'])
})

test('没有账号服务也照样注册（软依赖不写进 inject）', () => {
  const { services, registered } = fakeServices()
  apply(cordisLikeCtx({ services }), undefined)
  assert.equal(registered.length, 1, '账号服务不在时不该抛，也不该少注册')
})

test('插件不写 seam 的配置：选择是 profile 的事', () => {
  const { services, web } = fakeServices({ configured: 'commandcode' })
  apply(cordisLikeCtx({ services }), undefined)
  assert.equal(web.config.searchProvider.get(), 'commandcode')
})

test('configuredSearchProvider 读不到配置时返回 undefined，不抛', () => {
  assert.equal(configuredSearchProvider({}), undefined)
  const throwing = { config: { get searchProvider() { throw new Error('boom') } } }
  assert.equal(configuredSearchProvider(throwing), undefined)
})

test('状态工具：多后端信息齐全、返回值是 JSON 可序列化的', async () => {
  const { services, tools } = fakeServices({
    account: { resolveToken: async () => 'tok' },
    credentials: { resolve: async (ref) => (ref === 'COMMANDCODE_API_KEY' ? { value: 'cc-key' } : undefined) },
  })
  apply(cordisLikeCtx({ services }), undefined)
  const value = await toolNamed(tools, 'web_search_deepseek_status').execute({})
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, '不许出现 undefined')
  assert.equal(value.provider, SEARCH_PROVIDER_ID)
  assert.equal(value.configured, SEARCH_PROVIDER_ID)
  assert.equal(value.writable, false)
  assert.equal(value.order, 'native → commandcode')
  assert.match(value.backends, /native\[可用=是,凭据=有\]/)
  assert.match(value.backends, /commandcode\[可用=是,凭据=有\]/)
  assert.equal(value.ready, true)
  assert.equal(value.accountService, true)
  for (const key of toolNamed(tools, 'web_search_deepseek_status').output.schema.required) {
    assert.ok(key in value, `schema 要求的字段缺了：${key}`)
  }
})

test('状态工具：后端顺序可配，配置指向别人也如实报', async () => {
  const { services, tools } = fakeServices({ configured: 'commandcode' })
  apply(cordisLikeCtx({ services }), { backends: ['commandcode'] })
  const value = await toolNamed(tools, 'web_search_deepseek_status').execute({})
  assert.equal(value.order, 'commandcode')
  assert.equal(value.configured, 'commandcode')
  assert.match(value.backends, /^commandcode\[/)
})

test('没有凭据服务时 commandcode 后端回落到进程环境', async () => {
  const previous = process.env.COMMANDCODE_API_KEY
  process.env.COMMANDCODE_API_KEY = 'env-key'
  try {
    const { services, tools } = fakeServices()
    apply(cordisLikeCtx({ services }), { backends: ['commandcode'] })
    const value = await toolNamed(tools, 'web_search_deepseek_status').execute({})
    assert.match(value.backends, /commandcode\[可用=是,凭据=有\]/)
  } finally {
    if (previous === undefined) delete process.env.COMMANDCODE_API_KEY
    else process.env.COMMANDCODE_API_KEY = previous
  }
})

test('resolveOptions：后端顺序与 commandcode 端点都有默认值', () => {
  const options = resolveOptions(undefined)
  assert.deepEqual(options.backends, ['native', 'commandcode'])
  assert.equal(options.commandcodeBaseURL, 'https://api.commandcode.ai')
  assert.equal(options.commandcodeKeyEnv, 'COMMANDCODE_API_KEY')
  assert.deepEqual(resolveOptions({ backends: [] }).backends, ['native', 'commandcode'], '空列表回落默认')
  assert.deepEqual(resolveOptions({ backends: ['commandcode'] }).backends, ['commandcode'])
})
