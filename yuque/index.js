/**
 * dsh-plugin-yuque — host half entry.
 *
 * Puts **语雀 (Yuque)** into the harness: list knowledge bases and documents,
 * read a document's Markdown body, create / update / delete a document, and
 * search. Authentication is a **personal access token** from the official
 * OpenAPI v2 - no cookie, no browser, and no device slot, which is exactly why
 * this replaced the previous cookie-based note tool.
 *
 * Twelve tools (`yuque_*`: three behind the two write gates, plus a bounded
 * batch import) and a notes tab
 * on the main interface. Protocol, the safety argument and the unverified
 * endpoints: docs/设计/yuque.md.
 *
 * Zero dependencies, no build step (plugin spec 1): Node's built-in `fetch`,
 * `node:` modules, and the host services.
 */

import { PANEL_METHODS, PANEL_PARAMETERS, createPanelService } from './src/panel-service.js'
import { resolveDshHome } from './src/settings.js'
import { registerTools } from './src/tools.js'

export const name = 'yuque'

/**
 * Only `tools` is a hard dependency.
 *
 * `credentials` and `typert` are deliberately **not** listed:
 * - `credentials` holds the personal token; without it the plugin still loads as
 *   a "configure me first" read-only shell that says so;
 * - `typert` exists only in profiles with a Web UI, and only affects the notes
 *   tab. Listing them would mean "without them this plugin does not work", which
 *   is the wrong semantics (plugin spec 5.2).
 */
export const inject = ['tools']

export const PANEL_NAMESPACE = 'yuque'
export const PANEL_PACKAGE = 'dsh-plugin-yuque'

/**
 * Bind a hand-written panel service to the Typert Remote gateway.
 *
 * DSH 0.2.x resolves a Remote receiver as a Cordis Service and then requires it
 * to carry a `typertRemote` binding whose `service` is that very object and whose
 * `serviceKey` / `namespace` name the Remote namespace. Generated services get
 * the binding from `TypertRemoteService`; a plain object handed to
 * `ctx.reflect.provide()` gets nothing, so every call fails with
 * `gateway/binding-invalid` **before** the method runs: the tab renders, the
 * button does nothing, and the host never sends a request.
 *
 * @param {object} service the object passed to `ctx.reflect.provide()`
 * @param {string} [namespace] Remote namespace; defaults to this plugin's one
 * @returns {object} the same object, now carrying the binding
 */
export function bindPanelService(service, namespace = PANEL_NAMESPACE) {
  if (!service || typeof service !== 'object') throw new TypeError('bindPanelService: service must be an object')
  if (service.typertRemote !== undefined) return service
  Object.defineProperty(service, 'typertRemote', {
    value: Object.freeze({ service, serviceKey: namespace, namespace }),
    enumerable: false,
    writable: false,
    configurable: false,
  })
  return service
}

/**
 * Host-side invocation descriptors. **Must match `client.js` one for one**
 * (id, service, namespace, method, parameter names); the contract test compares
 * both lists field by field, so drifting apart fails the suite instead of
 * failing at the user's click.
 */
export function panelInvocations() {
  const descriptor = (method) => Object.freeze({
    id: `${PANEL_PACKAGE}#${PANEL_NAMESPACE}/${method}`,
    service: PANEL_NAMESPACE,
    namespace: PANEL_NAMESPACE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(PANEL_PARAMETERS[method].map((param) => Object.freeze({
      name: param,
      wire: param,
      source: 'json',
      codec: Object.freeze({ mode: 'src-json' }),
    }))),
    result: Object.freeze({ mode: 'src-json' }),
  })
  return Object.freeze(PANEL_METHODS.map(descriptor))
}

/**
 * Mount the notes-tab half. Guarded behind `ctx.inject(['typert'])` because
 * typert only exists where there is a Web UI - a headless host still gets the
 * twelve tools.
 *
 * The tab itself (which slot key it takes on the main interface) is the client
 * half's business; this side only publishes the remote service it calls.
 */
export function registerPanel(ctx, { dshHome, configDefaults = {}, fetchImpl } = {}) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'yuque: typert invocations')
    // The binding is mandatory: without it the gateway refuses every call before
    // the method runs (see bindPanelService()).
    scope.reflect.provide(
      PANEL_NAMESPACE,
      // The outer `ctx` (not the inject scope) is what the service uses to reach
      // the credentials service: `ctx.get('credentials')` is the soft-dependency
      // path, and a scoped context would refuse a service it did not inject.
      bindPanelService(createPanelService({ ctx, dshHome, configDefaults, fetchImpl })),
    )
    ctx.logger?.info?.('yuque: 笔记面板服务已挂载（remote.yuque）；令牌只进凭据服务')
  })
}

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  registerTools(ctx, { config, dshHome })
  registerPanel(ctx, { dshHome, configDefaults: config })
  ctx.logger?.info?.('yuque: 已注册 12 个工具（默认只读；写操作还要 confirm: true），DSH_HOME=' + dshHome)
}
