/**
 * 同步判定「这段 client.js 源码能不能被宿主加载」。
 *
 * 与 `tools/check-client-bundles.mjs` 的 `evaluateBundle()` **同源同判据**，区别只有一条：
 * 这里是**同步**的。原因是 `tools.guard()` 在工具派发前同步执行，不能 await。
 *
 * 判据（对应真实失败形态，见 `tools/check-client-bundles.mjs` 文件头）：
 *   1. 语法编译（`new vm.Script`）；
 *   2. 求值 + `window.__ModuleLoader__.load()`（id 必须等于包名、不许重复注册）；
 *   3. `factory(require)` 真的跑一遍，返回值必须是 function 或 `{ apply }`；
 *   4. `inject` 只许声明宿主真有的服务（否则 fiber 停在 PENDING）；
 *   5. 用最小 ctx stub 真调一次 `apply()`（同步抛错算失败）。
 *
 * **第 5 步的异步失败判不了**（同步闸门等不了 Promise）：`apply()` 返回的 Promise
 * 只挂一个空 catch，避免 unhandled rejection。这类错误仍由提交前的
 * `pnpm run check` 兜住——闸门是"少崩一次"，不是"永不崩"。
 */
import vm from 'node:vm'

/** 从插件对象上取 inject 声明（数组，或 cordis 的 `{ required, optional }`）。 */
function injectNamesOf(plugin) {
  const inject = plugin && (typeof plugin === 'object' || typeof plugin === 'function') ? plugin.inject : undefined
  if (Array.isArray(inject)) return inject.filter((name) => typeof name === 'string')
  if (inject && typeof inject === 'object') {
    const out = []
    for (const key of ['required', 'optional']) {
      if (Array.isArray(inject[key])) out.push(...inject[key].filter((name) => typeof name === 'string'))
    }
    return out
  }
  return []
}

/**
 * @param {string} source 待判定的源码
 * @param {{ filename?: string, expectedId?: string, stubs: object }} options
 *   `stubs` 就是 `tools/client-bundle-stubs.mjs` 的模块命名空间。
 * @returns {{ stage: 'ok'|'syntax'|'load'|'factory'|'apply', error: Error|null }}
 */
export function evaluateClientSource(source, { filename = 'client.js', expectedId, stubs } = {}) {
  if (typeof source !== 'string') return { stage: 'syntax', error: new Error('源码不是字符串') }
  if (!stubs || typeof stubs.makeSandboxGlobals !== 'function') {
    return { stage: 'syntax', error: new Error('缺少 stub 模块（tools/client-bundle-stubs.mjs）') }
  }

  // ---- 1. 语法 ----
  try {
    new vm.Script(source, { filename })
  } catch (error) {
    return { stage: 'syntax', error }
  }

  const {
    HOST_PROVIDED,
    HOST_SERVICES,
    makeCallableStub,
    makeCtxStub,
    makePrimitivesStub,
    makeReactDomStub,
    makeReactStub,
    makeSandboxGlobals,
  } = stubs

  // ---- 2. 求值 + load() ----
  const registrations = new Map()
  let loadError = null
  const load = (definition) => {
    if (!definition || typeof definition !== 'object') {
      loadError = new Error('load() 收到的不是对象')
      return
    }
    const id = definition.id
    if (typeof id !== 'string' || !id) {
      loadError = new Error(`load() 的 id 必须是字符串（收到 ${typeof id}）—— 宿主会报 loaded without registering`)
      return
    }
    if (expectedId && id !== expectedId) {
      loadError = new Error(
        `load() 注册的 id "${id}" 与包名 "${expectedId}" 不一致 —— ` +
        `宿主会报 loaded without registering "${expectedId}" via __ModuleLoader__.load`,
      )
      return
    }
    if (registrations.has(id)) {
      loadError = new Error(`重复注册 id "${id}" —— 宿主会报 duplicate factory registration for "${id}"`)
      return
    }
    registrations.set(id, definition)
  }
  const require = (name) => {
    if (name === 'react') return makeReactStub()
    if (name === 'react-dom' || name === 'react-dom/client') return makeReactDomStub()
    if (name === 'react/jsx-runtime' || name === 'react/jsx-dev-runtime') {
      return { jsx: () => null, jsxs: () => null, jsxDEV: () => null, Fragment: 'Fragment' }
    }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return makePrimitivesStub()
    if (HOST_PROVIDED.has(name)) return makeCallableStub(name)
    throw new Error(`模块表里没有 "${name}" —— 宿主会报 require "${name}" missed the module table`)
  }
  require.asset = (reference) => reference
  require.async = async () => makeCallableStub('async module')

  const sandbox = makeSandboxGlobals({ require, load })
  try {
    vm.runInNewContext(source, sandbox, { filename })
  } catch (error) {
    return { stage: 'load', error }
  }
  if (loadError) return { stage: 'load', error: loadError }
  if (!registrations.size) return { stage: 'load', error: new Error('没有调用 window.__ModuleLoader__.load()') }

  const id = expectedId && registrations.has(expectedId) ? expectedId : [...registrations.keys()][0]
  const registered = registrations.get(id)
  if (typeof registered.factory !== 'function') {
    return { stage: 'load', error: new Error('load() 里没有 factory 函数') }
  }

  // ---- 3. factory() ----
  let plugin
  try {
    plugin = registered.factory(require)
  } catch (error) {
    return { stage: 'factory', error }
  }
  const applicable = typeof plugin === 'function' ||
    (plugin && typeof plugin === 'object' && typeof plugin.apply === 'function')
  if (!applicable) {
    const received = plugin === null ? 'null' : typeof plugin
    return {
      stage: 'factory',
      error: new Error(`invalid plugin, expect function or object with an "apply" method, received ${received}`),
    }
  }

  // ---- 4. inject 只许声明宿主真有的服务 ----
  const injectNames = injectNamesOf(plugin)
  for (const name of injectNames) {
    const base = String(name).split('.')[0]
    if (!HOST_SERVICES.has(base)) {
      return {
        stage: 'factory',
        error: new Error(
          `inject 声明了宿主不提供的服务 "${name}" —— ` +
          `宿主 fiber 会停在 PENDING (waiting for service: ${name})，web boot 报 entry did not activate`,
        ),
      }
    }
  }

  // ---- 5. apply()（只判同步抛错）----
  const apply = typeof plugin === 'function' ? plugin : plugin.apply
  try {
    const result = apply(makeCtxStub(injectNames))
    if (result && typeof result.then === 'function') result.then(undefined, () => {})
  } catch (error) {
    return { stage: 'apply', error }
  }
  return { stage: 'ok', error: null }
}

/**
 * 只做语法编译的降级判据：stub 模块拿不到时用它。
 * 拦不住"语法对、求值错"的半成品，但能拦住最常见的"文件写了一半"。
 */
export function checkSyntax(source, filename = 'client.js') {
  if (typeof source !== 'string') return { stage: 'syntax', error: new Error('源码不是字符串') }
  try {
    new vm.Script(source, { filename })
    return { stage: 'ok', error: null }
  } catch (error) {
    return { stage: 'syntax', error }
  }
}

/** 把错误压成一行，给拒绝理由用。 */
export function describeError(error) {
  const first = String(error?.stack || '').split('\n')[0].trim()
  return first || String(error?.message || error || '未知错误')
}
