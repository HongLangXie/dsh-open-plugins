/**
 * dsh-plugin-youdao — host half entry.
 *
 * Puts Youdao Cloud Notes into the harness with **three** access modes:
 *
 *   - local read-only mode (0.4.0, preferred when the client is installed):
 *     read the desktop client's own SQLite databases through `node:sqlite`.
 *     No login, no browser, no cookie - so a second device can never kick the
 *     phone's session off;
 *   - browser session mode (recommended online): the plugin builds a same-origin script
 *     that runs inside the user's own logged-in note.youdao.com tab - handed to
 *     `browser_evaluate`, or executed by the plugin through the local
 *     browser-control bridge. The cookie never reaches this process;
 *   - cookie mode: the browser session cookie is kept in the host credential
 *     store and requests are made directly.
 *
 * All three can list folders and read a note; the two online modes can also -
 * behind two explicit gates - create and append Markdown notes. Local mode is
 * read-only by construction. Protocol, safety argument and the parts that are
 * unverified: docs/设计/youdao.md.
 *
 * Since 0.3.0 there is also the **settings page** (设置 → 有道云笔记): login state,
 * account name + password, a "打开登录窗口" button and a "检测登录" button. The
 * host half of it is `src/panel-service.js`, the page itself `client.js`; the
 * password is only ever used to fill the login form in that window.
 *
 * Zero dependencies, no build step (plugin spec 1): Node's built-in `fetch`,
 * `node:` modules and the host services only.
 */
import { createPanelService, PANEL_METHODS, PANEL_PARAMETERS } from './src/panel-service.js'
import { resolveDshHome } from './src/settings.js'
import { createRuntime } from './src/runtime.js'
import { registerTools, TOOL_NAMES } from './src/tools.js'

export const name = 'youdao'

/**
 * Only `tools` is a hard dependency.
 *
 * `credentials` is deliberately **not** listed: without it the plugin still
 * loads, lists nothing, writes nothing, and reports "cookie 无处存放" through
 * `youdao_status` - a "configure me first" shell is more useful than a plugin
 * that refuses to load (plugin spec 5.2). It is reached through the optional
 * path `ctx.get('credentials')`.
 *
 * `typert` is not listed either: it exists only in profiles with a Web UI and
 * only affects the settings page. Listing it would mean "without it this plugin
 * does not work", which is the wrong semantics.
 */
export const inject = ['tools']

export { TOOL_NAMES }

export const PANEL_NAMESPACE = 'youdao'
export const PANEL_PACKAGE = 'dsh-plugin-youdao'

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
 * eighteen tools.
 */
export function registerPanel(ctx, { dshHome, configDefaults = {} }) {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => scope.typert.register({
      package: PANEL_PACKAGE,
      face: 'host',
      schemas: [],
      invocations: panelInvocations(),
      model: Object.freeze({ services: Object.freeze([]), events: Object.freeze([]), objects: Object.freeze([]) }),
    }), 'youdao: typert invocations')
    // The binding is mandatory: without it the gateway refuses every call before
    // the method runs (see bindPanelService()).
    scope.reflect.provide(PANEL_NAMESPACE, bindPanelService(createPanelService({ ctx, dshHome, config: configDefaults })))
    ctx.logger?.info?.('youdao: 设置页服务已挂载（remote.youdao）；账号密码只进凭据服务，密码只用于登录窗口自动填表')
  })
}

/**
 * @param {object} ctx cordis host context
 * @param {object} [config] the profile's config object; may be undefined
 */
export function apply(ctx, config = {}) {
  const dshHome = resolveDshHome()
  const runtime = createRuntime(ctx, { config, dshHome })
  const register = () => registerTools(ctx, runtime)

  // Every registration must be reversible (plugin spec 5). `ctx.effect` collects
  // the disposer the registration returns, so disable/enable behaves exactly
  // like a host restart. Hosts without `effect` still get the tools.
  if (typeof ctx.effect === 'function') ctx.effect(register, 'youdao: tools')
  else register()

  registerPanel(ctx, { dshHome, configDefaults: config })

  ctx.logger?.info?.(
    `youdao: 已注册 ${TOOL_NAMES.length} 个工具（本地只读 + 浏览器会话 + cookie 三种模式；线上写要 readOnly=false + confirm），`
    + `DSH_HOME=${dshHome}`,
  )
}
