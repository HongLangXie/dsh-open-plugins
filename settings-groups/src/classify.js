/**
 * 分类纯函数：把 `pluginManager.listBundles()` 的 `BundleInfo[]` 变成设置页要的 `RESULT`。
 *
 * 为什么单独一个文件、且必须是纯函数：分类规则是这一整个插件的**唯一业务判断**，
 * 而它要判的东西（官方 / 自写 / 开源 / 未识别）很容易随宿主升级漂移。把它做成
 * "输入数组、输出对象"的纯函数，就能用假 `BundleInfo` 把每种判据钉死，不用起真宿主。
 *
 * 本文件**不访问 ctx、不读磁盘、不联网**——`pluginManager` 由 `src/panel.js` 取，
 * 这里只认传进来的数组。
 *
 * 依据（本机 `plugin_manager list_bundles` 实测，2026-11-03）：
 *   官方随安装包来的：availability === 'installation'（`official` 字段**不能用**：
 *     `@deepseek-ai/dsh-base` / `dsh-web-app` 的 `official` 反而是 false，它标的是"可选/按需目录"）
 *   自写插件：availability === 'profile' 且 source 以 `link:` 开头（本项目的 pnpm Junction）
 *   下载的开源插件：source 是 `file:` / `github:` / `git+` / `git:` / `<name>@<range|tag>`
 *     （实测都是带名字的：`dsh-better-sidebar@^0.28.0`、`@caob23/dsh-browser-control@^1.0.17`）
 */

/** 四个分类。客户端只认这四个字符串，别改名。 */
export const KIND = Object.freeze({
  official: 'official',
  own: 'own',
  thirdparty: 'thirdparty',
  unknown: 'unknown',
})

/** 这些前缀表示"从外部来源装进来的"，不是本地目录。 */
const EXTERNAL_PREFIXES = Object.freeze(['file:', 'github:', 'git+', 'git:'])

/** `<name>@<range|tag>`，允许 scope：`@caob23/dsh-browser-control@^1.0.17`。 */
const NAME_AT_RANGE = /^(?:@[^/@\s]+\/)?[^@\s]+@[^@\s]+$/

/**
 * 只有 range/tag、没带包名的 source（例如 `^0.28.0`）。
 * 契约里 `source` 的示例就写过这种形态；本机目前都是带名字的，
 * 两种都认，免得哪天宿主只留 range 就整批掉进"未识别"。
 */
const BARE_RANGE = /^(?:[\^~><=]+\s*)?\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$|^(?:latest|next|canary|beta|alpha|rc)(?:\.\d+)*$/i

const DSH_PLUGIN_PREFIX = 'dsh-plugin-'
const INCLUDE_PREFIX = 'include:'
const DEEPSEEK_SCOPE = '@deepseek-ai/'

/**
 * 官方设置页的 `id` 与包名**毫无关系**：左栏那几页叫 `general` / `models` / `plugins` /
 * `account`，而它们在 loader 里的行叫 `ui-settings-general`（moduleName 是
 * `@deepseek-ai/dsh-client-ui-settings-general`）。客户端是拿**设置页 id 去命中 keys** 的，
 * 所以这两个前缀必须剥掉再补一个键，否则官方那几页会全部掉进「未识别」——
 * 这一条是本机真实 `list_bundles` 输出对照出来的（2026-11-03），不是猜的。
 */
const SETTINGS_PAGE_PREFIXES = Object.freeze(['dsh-client-ui-settings-', 'ui-settings-'])

/** 只接受字符串；`trim()` 之后为空一律当"没有"。 */
function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 去掉 `@scope/` 前缀（`@caob23/dsh-x` → `dsh-x`）；不带 scope 的原样返回。 */
function stripScope(name) {
  const slash = name.indexOf('/')
  if (name.startsWith('@') && slash > 0) return name.slice(slash + 1)
  return name
}

/** 去掉 `dsh-plugin-` 前缀；不带就原样返回。 */
function stripDshPrefix(name) {
  return name.startsWith(DSH_PLUGIN_PREFIX) ? name.slice(DSH_PLUGIN_PREFIX.length) : name
}

/** `moduleName` 的最后一个路径段（`/` 或 `\` 分隔）；拿不到返回空串。 */
function moduleBase(moduleName) {
  const value = text(moduleName)
  if (!value) return ''
  const parts = value.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

/**
 * 这个 `source` 像不像"从外部装进来的"？
 *
 * @param {unknown} source `BundleInfo.source`
 * @returns {boolean}
 */
export function isThirdPartySource(source) {
  const value = text(source)
  if (!value) return false
  // `link:` 是本地目录（自写插件那条路），先排除，不能被后面的规则抢走
  if (value.startsWith('link:')) return false
  if (EXTERNAL_PREFIXES.some((prefix) => value.startsWith(prefix))) return true
  return NAME_AT_RANGE.test(value) || BARE_RANGE.test(value)
}

/**
 * 判一个 bundle 属于哪一类。
 *
 * 顺序不能换：`installation` 先判（那是"随安装包来的"事实），
 * 之后才看 `source` 的形状。
 *
 * @param {object} bundle `BundleInfo`
 * @returns {'official'|'own'|'thirdparty'|'unknown'}
 */
export function classifyKind(bundle) {
  const availability = text(bundle?.availability)
  if (availability === 'installation') return KIND.official

  const source = text(bundle?.source)
  const name = text(bundle?.name)

  if (source.startsWith('link:')) return KIND.own
  if (isThirdPartySource(source)) return KIND.thirdparty

  // source 为空：只剩包名能看。官方包名都是 @deepseek-ai/ 下的。
  if (!source) return name.startsWith(DEEPSEEK_SCOPE) ? KIND.official : KIND.unknown

  // 有 source 但认不出形状：宁可单列"未识别"，也不硬塞进三组里
  return KIND.unknown
}

/**
 * 给一个 bundle + 一行 loader 行生成候选键（**客户端唯一能拿来对齐设置页 `id` 的凭据**）。
 *
 * 设置页的 `id` 由注册方自己起：官方那几页是 `general` / `models` / `plugins`，
 * 第三方通常等于插件名（`jira` / `better-sidebar`）。所以这里把能想到的对齐依据**一次给全**，
 * 客户端拿设置页 id 去命中第一个匹配即可。
 *
 * @param {object} bundle `BundleInfo`
 * @param {object|null} row bundle 的某一行（`rowId` / `entryId` / `moduleName`）；给 null 就只出包名那几项
 * @returns {string[]} 去重后的键（保序、无空串）
 */
export function keysForRow(bundle, row) {
  const keys = []
  const push = (value) => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (!trimmed) return
    if (!keys.includes(trimmed)) keys.push(trimmed)
  }

  /** 剥掉官方设置页那两种前缀，补一个"设置页 id 形状"的键。 */
  const pushPageId = (value) => {
    for (const prefix of SETTINGS_PAGE_PREFIXES) {
      if (value.startsWith(prefix) && value.length > prefix.length) {
        push(value.slice(prefix.length))
        return
      }
    }
  }

  // 1) 行自带的标识：这一行的 rowId 往往就是插件给自己起的名字
  const rowId = text(row?.rowId)
  if (rowId) {
    push(rowId)
    pushPageId(rowId)
  }

  // 2) entryId：`include:tool-plugin-manager` 那种写法的原文与去前缀形式
  const entryId = text(row?.entryId)
  if (entryId) {
    push(entryId)
    if (entryId.startsWith(INCLUDE_PREFIX)) push(entryId.slice(INCLUDE_PREFIX.length))
  }

  // 3) 包名本身，以及去 scope / 去 dsh-plugin- 的两种短形式
  const name = text(bundle?.name)
  if (name) {
    push(name)
    push(stripScope(name))
    push(stripDshPrefix(name))
  }

  // 4) moduleName 末段：loader 真正加载的就是它，通常等于包名末段
  const base = moduleBase(row?.moduleName)
  if (base) {
    push(base)
    push(stripDshPrefix(base))
    push(stripScope(base))
    pushPageId(base)
  }

  return keys
}

/**
 * 把一条 entry 拼出来。`keys` 永远至少包含包名那几项（`keysForRow` 传 null 就是那个效果）。
 *
 * @param {object} bundle
 * @param {object|null} row
 * @param {string} kind
 */
function makeEntry(bundle, row, kind) {
  return {
    kind,
    bundle: text(bundle?.name),
    // 契约：缺省一律 null，绝不留 undefined（undefined 会被网关判成"不是普通 JSON"）
    version: bundle?.version ?? null,
    source: bundle?.source ?? null,
    keys: keysForRow(bundle, row),
  }
}

/**
 * 主入口：`BundleInfo[]` → `RESULT`。
 *
 * 规则（与 `设计文档` 第三节一致）：
 *   1. `availability === 'missing'` 一律跳过——没装的东西不该出现在分类里；
 *   2. `installation` → official；
 *   3. 其余看 `source`：`link:` → own；外部来源 → thirdparty；空 source → 看包名；
 *      认不出 → unknown；
 *   4. 每个 bundle 的每一行 `rows[]` 摊平成一条 entry（客户端按 `keys` 命中第一个即可）；
 *      `rows` 为空或缺失时**仍然产出一条**，否则这个 bundle 会整个从界面上消失。
 *
 * @param {Array<object>} bundles `pluginManager.listBundles()` 的返回
 * @param {{now?: () => Date}} [options] `now` 只为测试可控，默认取当前时间
 * @returns {{entries: Array<object>, stats: {official: number, own: number, thirdparty: number, unknown: number, bundles: number}, generatedAt: string}}
 */
export function classifyBundles(bundles, { now = () => new Date() } = {}) {
  if (!Array.isArray(bundles)) throw new TypeError('classifyBundles: bundles 必须是数组')

  const entries = []
  let participating = 0

  for (const bundle of bundles) {
    if (!bundle || typeof bundle !== 'object') continue
    // 没装：跳过，且**不参与** `stats.bundles`（否则"装了 60 个"会虚高）
    if (text(bundle.availability) === 'missing') continue

    participating += 1
    const kind = classifyKind(bundle)
    const rows = Array.isArray(bundle.rows)
      ? bundle.rows.filter((row) => row && typeof row === 'object')
      : []

    if (rows.length === 0) {
      entries.push(makeEntry(bundle, null, kind))
      continue
    }
    for (const row of rows) entries.push(makeEntry(bundle, row, kind))
  }

  const stats = { official: 0, own: 0, thirdparty: 0, unknown: 0, bundles: participating }
  for (const entry of entries) stats[entry.kind] += 1

  return { entries, stats, generatedAt: now().toISOString() }
}
