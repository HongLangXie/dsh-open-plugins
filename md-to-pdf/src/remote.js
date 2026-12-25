/**
 * The one remote method behind the client half's entry: the "转成 PDF" button in
 * the file preview header.
 *
 * **This plugin has no settings page** (removed 2026-11-19). It has nothing worth
 * configuring up front, and when one of the two programs it drives is missing the
 * conversion failure itself says what is missing and how to get it installed
 * (`describeProbe()` in src/probe.js). A settings page was only a second, weaker
 * copy of that message -- and it showed up in the settings list for nothing.
 * Settings still live on disk (`<DSH_HOME>/md-to-pdf/settings.json`) for the few
 * cases that need them; that is a file, not a page.
 *
 * The mechanism is the one already verified on this machine by
 *  and :
 *   host   : `ctx.typert.register({ package, face: 'host', invocations, model })`
 *            plus `ctx.reflect.provide('md-to-pdf', service)`
 *   client : `ctx.remote.$mount(REMOTE)` then `ctx.inject(['remote.md-to-pdf'])`
 *
 * The descriptors on the two sides must correspond one to one (id, service,
 * namespace, method, parameter names): **change one side, change the other**.
 * The client half is `client.js`, and `test/client.test.mjs` asserts the two
 * lists match so the button cannot silently lose its backing call.
 *
 * Every method returns an envelope -- `{ ok: true, value }` or
 * `{ ok: false, error }`. Exceptions must not cross the boundary, because the
 * other side only ever sees "unknown error" when one does.
 */
import { ConvertFailure, convertMarkdown } from './convert.js'

/** Remote namespace; must equal `NS` in client.js. */
export const REMOTE_NAMESPACE = 'md-to-pdf'

/** Package name; the prefix of every descriptor id. */
export const REMOTE_PACKAGE = 'dsh-plugin-md-to-pdf'

/**
 * Bind a hand-written remote service to the Typert Remote gateway.
 *
 * DSH 0.2.x resolves a Remote receiver as a Cordis Service and then requires it
 * to carry a `typertRemote` binding whose `service` is that very object and whose
 * `serviceKey` / `namespace` name the Remote namespace
 * (`@deepseek-ai/dsh-api-gateway` `lib/index.js`, `validateBinding()` at :1698
 * and `readBinding()` at :1707, called before the method runs at :1194).
 * Generated services get the binding from `TypertRemoteService`; a plain object
 * handed to `ctx.reflect.provide()` gets nothing, so every call fails with
 * `gateway/binding-invalid` **before** the method runs: the button looks fine,
 * does nothing when clicked, and the host never touches the disk.
 *
 * This is the hand-written equivalent of `bindTypertRemote()`; it stays a plain
 * frozen object because the plugin takes no host package dependency.
 *
 * @param {object} service the object passed to `ctx.reflect.provide()`
 * @param {string} [namespace] Remote namespace; defaults to this plugin's one
 * @returns {object} the same object, now carrying the binding
 */
export function bindRemoteService(service, namespace = REMOTE_NAMESPACE) {
  if (!service || typeof service !== 'object') throw new TypeError('bindRemoteService: service must be an object')
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return service
}

/** Methods, in the order both sides declare them. */
export const REMOTE_METHODS = Object.freeze([
  // The user-facing entry (document preview header) converts one open file.
  Object.freeze({ method: 'convert', parameters: Object.freeze(['request']) }),
])

/**
 * Host-side invocation descriptors -- one to one with `REMOTE.descriptors` in
 * client.js.
 * @returns {readonly object[]}
 */
export function remoteInvocations() {
  return Object.freeze(REMOTE_METHODS.map(({ method, parameters }) => Object.freeze({
    id: `${REMOTE_PACKAGE}#${REMOTE_NAMESPACE}/${method}`,
    service: REMOTE_NAMESPACE,
    namespace: REMOTE_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters.map((name) => Object.freeze({
      name,
      wire: name,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    result: Object.freeze({ mode: 'src-json' }),
  })))
}

/**
 * Reject a malformed request before any file or process work happens.
 *
 * The path itself (does it exist, is it a `.md`, can it be read) is checked by
 * `resolveInput` in src/convert.js -- one validator, not two. This only guards
 * the wire shape, so a number or an array never reaches `path.resolve`.
 *
 * @returns {{ code: string, message: string } | null}
 */
function validateConvertRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return { code: 'bad-request', message: '转换请求必须是对象：{ input, output?, title?, toc? }。' }
  }
  if (typeof request.input !== 'string' || !request.input.trim()) {
    return { code: 'bad-request', message: 'input 必须是非空字符串（要转的 md 文件路径）。' }
  }
  if (request.output !== undefined && typeof request.output !== 'string') {
    return { code: 'bad-request', message: 'output 若是给了，必须是字符串（.pdf 路径）。' }
  }
  if (request.title !== undefined && typeof request.title !== 'string') {
    return { code: 'bad-request', message: 'title 若是给了，必须是字符串。' }
  }
  if (request.toc !== undefined && typeof request.toc !== 'boolean') {
    return { code: 'bad-request', message: 'toc 若是给了，必须是 true/false。' }
  }
  return null
}

/**
 * Build the remote service.
 *
 * One conversion for the user-facing entry. It runs on the host, bounded by the
 * same 120-second deadline as the tool, and reuses src/convert.js -- no second
 * copy of the pipeline. The client awaits it and keeps its own "converting"
 * state, so the page is never blocked by this call.
 *
 * @param {{ dshHome: string, configDefaults?: object, convertImpl?: Function }} options
 */
export function createRemoteService({ dshHome, configDefaults = {}, convertImpl = convertMarkdown }) {
  const convert = async (request) => {
    const invalid = validateConvertRequest(request)
    if (invalid) return { ok: false, error: invalid }
    try {
      const value = await convertImpl({
        dshHome,
        configDefaults,
        input: request.input,
        output: request.output,
        title: request.title,
        toc: request.toc,
      })
      return { ok: true, value }
    } catch (error) {
      if (error instanceof ConvertFailure) {
        return { ok: false, error: { code: error.code, message: error.message } }
      }
      return { ok: false, error: { code: 'convert-failed', message: String(error?.message ?? error) } }
    }
  }

  return { convert }
}

/**
 * Register the remote service.
 *
 * `typert` is requested through `ctx.inject(['typert'], ...)` rather than the
 * plugin-level `inject`: it only exists in a profile that has a web UI, and
 * converting markdown does not depend on a web UI (插件规范 第五节 第 2 条).
 */
export function registerRemote(ctx, { dshHome, configDefaults = {} }) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: REMOTE_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: remoteInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'md-to-pdf: typert invocations')
    // The binding is mandatory: without it the gateway refuses every call before
    // the method runs (see bindRemoteService()).
    scope.reflect.provide(REMOTE_NAMESPACE, bindRemoteService(createRemoteService({ dshHome, configDefaults })))
    ctx.logger?.info?.('md-to-pdf: 预览入口的远程服务已挂载（remote.md-to-pdf）')
  })
}
