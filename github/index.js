/**
 * dsh-plugin-github — host half entry.
 *
 * Puts GitHub into the harness: several PAT aliases, repository / issue / PR /
 * Action reads, and - behind two explicit gates - create an issue and comment.
 * Also mounts the "GitHub" page in Settings, where a PAT is pasted once and
 * lives only in the host credentials service.
 * Design and the safety argument: 设计文档.
 *
 * Zero dependencies, no build step (plugin spec 1): Node's built-in `fetch`,
 * `node:` modules, and the host services.
 */

import { createPanelService, PANEL_METHODS, PANEL_PARAMETERS } from './src/panel-service.js'
import { resolveDshHome } from './src/settings.js'
import { registerTools } from './src/tools.js'

export const name = 'github'

/**
 * Only `tools` is a hard dependency.
 *
 * `credentials` and `typert` are deliberately **not** listed:
 * - `credentials` holds the PATs; without it the plugin still works as a
 *   read-only "tell me what is missing" shell (it is reached through
 *   `ctx.get('credentials')`);
 * - `typert` only exists in profiles with a Web UI, and only affects the
 *   settings page.
 * Listing them would mean "without them this plugin does not work", which is the
 * wrong semantics (plugin spec 5.2).
 */
export const inject = ['tools']

export const PANEL_NAMESPACE = 'github'
export const PANEL_PACKAGE = 'dsh-plugin-github'

/**
 * Bind a hand-written panel service to the Typert Remote gateway.
 *
 * DSH 0.2.x resolves a Remote receiver as a Cordis Service and then requires it
 * to carry a `typertRemote` binding whose `service` is that very object and whose
 * `serviceKey` / `namespace` name the Remote namespace
 * (`@deepseek-ai/dsh-api-gateway` `lib/index.js`, `validateBinding()` at :1698
 * and `readBinding()` at :1707, called before the method runs at :1194).
 * Generated services get the binding from `TypertRemoteService`; a plain object
 * handed to `ctx.reflect.provide()` gets nothing, so every call fails with
 * `gateway/binding-invalid` **before** the method runs: the page renders, the
 * button does nothing, and the host never sends a request.
 *
 * This is the hand-written equivalent of `bindTypertRemote()`; it stays a plain
 * frozen object because the plugin takes no host package dependency.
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
 * (id, service, namespace, method, parameter names); a contract test compares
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
 * Mount the settings-page half. Guarded behind `ctx.inject(['typert'])` because
 * typert only exists where there is a Web UI - a headless host still gets the
 * twelve tools.
 */
export function registerPanel(ctx, { dshHome, configDefaults = {} }) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      // No generated schemas: the panel methods take plain JSON arguments.
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'github: typert invocations')
    // The binding is mandatory: without it the gateway refuses every call before
    // the method runs (see bindPanelService()).
    scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(createPanelService({ ctx, dshHome, configDefaults })))
    ctx.logger?.info?.('github: 设置页服务已挂载（remote.github）；PAT 只进凭据服务')
  })
}

export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  registerTools(ctx, { config })
  registerPanel(ctx, { dshHome, configDefaults: config })
  ctx.logger?.info?.(`github: 已注册 12 个工具（默认只读；PAT 只进凭据服务），DSH_HOME=${dshHome}`)
}
