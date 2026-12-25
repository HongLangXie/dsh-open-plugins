/**
 * 插件自己的设置（0.9.0 起）。
 *
 * 为什么现在才有这个文件：0.8.x 及以前本插件**没有"自己在后台做事"的地方**——每一条行为都由
 * 人或模型触发（点一下、调一次工具）。0.9.0 的自动登录看门狗不一样：它会在后台**主动填账号密码**。
 * 这种"没人叫它也在动"的能力必须有一个正式的关法，所以默认值与规整放在这里，只此一份：
 * `index.js` 读它决定要不要把看门狗拉起来，看门狗自己不解释配置。
 *
 * 两处来源，优先级：`<DSH_HOME>/webview/settings.json`（人写的 / 以后设置页写的）>
 * profile 传进来的 config（`cordis.patch.yml` 与用户的覆盖层）。文件不存在就是默认值——
 * **没有设置页也照样能关**：用编辑器改那个 JSON 即可（这就是"没有设置页也先留着"的落法）。
 */
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'

import { resolveDshHome } from './home.js'
import { LIBRARY_DIR } from './store.js'

/**
 * 默认值。**都写死成字面量**，别处不要再写第二遍。
 *
 * `autoLoginWatchdog` 默认**开**：使用者的需求就是"重启后打开已知站点自动完成登录，
 * 不用他碰任何东西"。关掉它只影响这个后台行为，`page_login` / 会话恢复 / 客户端意图一条不少。
 *
 * `cdpWindowMode`（0.10.0）：CDP 载体的 Chrome 怎么开。使用者定过一条——**不许弹可见的窗口**，
 * 登录 / 验证码都在面板里完成。两种模式：
 *   - `offscreen`（默认）：**真实窗口**但移到屏幕外（`--window-position=-32000,-32000`），
 *     渲染 / 指纹与正常浏览器一致，人看不到；
 *   - `headless`：`--headless=new`，更轻，但更容易被站点的反爬判定成机器人。
 * 也可以用环境变量 `DSH_WEBVIEW_CDP_MODE` 临时改（环境变量优先，见 `cdp-browser.js`）。
 *
 * `autoSaveSession`（0.12.0）默认**开**：扫码 / 人工登录之后没人调 `page_session_save`，
 * 所以 `sessions.json` 里永远只有"账号密码登录成功"的那几个站。开着它之后，后台每 20 秒看一次
 * 当前活动页，发现"没有可见密码框 + 页面自证已登录"就自己存一份（每站 5 分钟最多一次）。
 * 0.12.1 起"自证已登录"不再认 `userToken`：DeepSeek 的登录页没有密码框、还会自己生成 30 字符 token，
 * 认它就等于每 5 分钟拿未登录快照覆盖真快照；现在以 `__appKit_userInfo` 为准（见
 * `session-autosave.js` 的 `loginEvidence`）。
 * 关掉之后只是不再自动存，`page_session_save` / 恢复 / 登录一条不少。
 */
export const DEFAULT_SETTINGS = Object.freeze({
  autoLoginWatchdog: true,
  autoSaveSession: true,
  cdpWindowMode: 'headless',
  cdpBrowser: 'edge',
  // 0.15.0：cookie 仓库（`src/cookie-vault.js`）。默认**开**——它做的是"把 webview 的全部 cookie
  // （**含 httpOnly**）导出到 `<DSH_HOME>/webview/cookies.json`，并在启动 / 导航后写回"，
  // 靠的是 DSH 自己的调试口（`--remote-debugging-port`）。关掉只影响这条后台行为：
  // 页面脚本那一套会话快照（`autoSaveSession`）照旧，`page_*` 工具一条不少。
  // 为什么需要它：httpOnly 的 cookie 页面 JS 永远看不见（OA 的 `JSESSIONID` 就是），
  // 只有走 CDP 的 `Network.getAllCookies` 才读得到、`Network.setCookie` 才写得回。
  cookieVault: true,
})

/** `cdpWindowMode` 的合法值。 */
export const CDP_WINDOW_MODES = Object.freeze(['offscreen', 'headless'])

/**
 * `cdpBrowser` 的合法值（0.13.0）：CDP 载体用哪个浏览器。
 *
 * 默认 **`edge`**：Edge 是 Windows 自带的，不用为了这条能力另外装 Chrome；
 * `edge` 找不到可执行文件时**自动回落 chrome**（回落原因会出现在 `page_cdp_state` 的
 * `browser.fallback` 里，不含糊）。写别的值一律当默认值处理。
 * profile 目录按浏览器分开（`edge-profile` / `chrome-profile`），换了浏览器不会互相污染 cookie 库。
 */
export const CDP_BROWSERS = Object.freeze(['edge', 'chrome'])

/** `<DSH_HOME>/webview/settings.json`（与 `library.json`、`sessions.json` 同一个目录）。 */
export function settingsFile(dshHome = resolveDshHome()) {
  return path.join(dshHome, LIBRARY_DIR, 'settings.json')
}

/**
 * 布尔开关的统一读法：只有几种**明确**的写法算数，其余一律回到默认值。
 *
 * 手写 JSON 的人把 `"autoSaveSession": "no"` 写成别的花样时，宁可回到默认值，也不要
 * 让一个"看起来像关"的值把功能悄悄关掉或悄悄打开。
 *
 * @param {unknown} value
 * @param {boolean} fallback
 * @returns {boolean}
 */
function asSwitch(value, fallback) {
  if (value === false || value === 0 || value === 'false' || value === '0' || value === 'off') return false
  if (value === true || value === 1 || value === 'true' || value === '1' || value === 'on') return true
  return fallback
}

/**
 * 把任意输入抹成一份合法设置：**缺字段用默认值，不认识的字段丢掉**。
 *
 * @param {unknown} raw
 * @returns {{autoLoginWatchdog: boolean, autoSaveSession: boolean, cdpWindowMode: string, cdpBrowser: string}}
 */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  // CDP 模式只认两个字面量；写错（或写了别的花样）就回到默认的 offscreen——**绝不因为一个错值弹窗**
  const mode = typeof input.cdpWindowMode === 'string' ? input.cdpWindowMode.trim().toLowerCase() : ''
  // 浏览器同理：只认 edge / chrome，其余回到默认的 edge（不会因为写错就变成"不启动"）
  const kind = typeof input.cdpBrowser === 'string' ? input.cdpBrowser.trim().toLowerCase() : ''
  return {
    autoLoginWatchdog: asSwitch(input.autoLoginWatchdog, DEFAULT_SETTINGS.autoLoginWatchdog),
    autoSaveSession: asSwitch(input.autoSaveSession, DEFAULT_SETTINGS.autoSaveSession),
    cdpWindowMode: CDP_WINDOW_MODES.includes(mode) ? mode : DEFAULT_SETTINGS.cdpWindowMode,
    cdpBrowser: CDP_BROWSERS.includes(kind) ? kind : DEFAULT_SETTINGS.cdpBrowser,
    cookieVault: asSwitch(input.cookieVault, DEFAULT_SETTINGS.cookieVault),
  }
}

/** 会被"文件优先、config 兜底"的字段（新增设置项时**只改这一处**）。 */
const MERGED_KEYS = Object.freeze(['autoLoginWatchdog', 'autoSaveSession', 'cdpWindowMode', 'cdpBrowser', 'cookieVault'])

/**
 * 合并：文件里**写过的字段**优先，没写的吃 profile 的 config，最后再规整一遍。
 * 与 `git-backup` 的 `mergeConfig` 同一口径：文件是"人改过的证据"，config 只是兜底。
 *
 * @param {unknown} fileSettings 盘上的 settings.json（可能是 null）
 * @param {unknown} configDefaults profile 传进来的 config
 * @returns {{autoLoginWatchdog: boolean, autoSaveSession: boolean, cdpWindowMode: string}}
 */
export function mergeSettings(fileSettings, configDefaults) {
  const fromFile = fileSettings && typeof fileSettings === 'object' ? fileSettings : {}
  const fromConfig = configDefaults && typeof configDefaults === 'object' ? configDefaults : {}
  // 按键**在不在**取值，不按真假值：文件里写 `false` 是"人明确关掉"，文件里没写才轮到 config。
  const picked = {}
  for (const key of MERGED_KEYS) {
    if (key in fromConfig) picked[key] = fromConfig[key]
    if (key in fromFile) picked[key] = fromFile[key]
  }
  return normalizeSettings(picked)
}

/**
 * 读设置。**永远不抛**：文件不存在就是"没写过"，用 config + 默认值；坏 JSON 也照常给默认值，
 * 只把原因带回去（看门狗是后台行为，绝不能因为一个坏设置文件让插件起不来）。
 *
 * @param {string} [dshHome]
 * @param {unknown} [configDefaults] profile 传进来的 config
 * @returns {Promise<{settings: {autoLoginWatchdog: boolean, autoSaveSession: boolean, cdpWindowMode: string}, file: string, reason: string}>}
 */
export async function readSettings(dshHome = resolveDshHome(), configDefaults) {
  const file = settingsFile(dshHome)
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { settings: mergeSettings(null, configDefaults), file, reason: '' }
    return {
      settings: mergeSettings(null, configDefaults),
      file,
      reason: `读不出来（${error?.code ?? 'unknown'}）：${error?.message ?? error}`,
    }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      settings: mergeSettings(null, configDefaults),
      file,
      reason: `${file} 不是合法 JSON（按默认值处理）：${error?.message ?? error}`,
    }
  }
  return { settings: mergeSettings(parsed, configDefaults), file, reason: '' }
}

// ---------------------------------------------------------------------------------------------
// CDP 载体的**浏览器规格**（0.13.0）
//
// 为什么规矩放在这里：用哪个浏览器、profile 目录叫什么、可执行文件在哪、启动参数带什么，
// 全是**配置**——它们不该散在 `cdp-browser.js`（那个文件要留给进程与连接，且有 600 行上限）。
// 放在设置旁边还有个好处：`cdpBrowser` 默认值与"Edge 怎么起"永远在同一屏里，不会互相漂移。
// ---------------------------------------------------------------------------------------------

/** 默认浏览器：Edge（Windows 自带，不用为了 CDP 载体另外装 Chrome）。 */
export const DEFAULT_BROWSER = 'edge'

/** Edge 的可执行文件候选：环境变量优先，其余按安装顺序试（x86 目录在 Windows 上最常见）。 */
const EDGE_CANDIDATES = [
  process.env.DSH_WEBVIEW_EDGE,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
].filter(function (item) { return typeof item === 'string' && item !== '' })

/** Chrome 的可执行文件候选（与 0.10.0 完全一样，没动）。 */
const CHROME_CANDIDATES = [
  process.env.DSH_WEBVIEW_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
].filter(function (item) { return typeof item === 'string' && item !== '' })

/**
 * 两种浏览器：**profile 目录分开**（换了浏览器不会互相污染 cookie 库；
 * `chrome-profile` 是 0.12.x 就在用的那个，原样保留不动）。
 */
export const BROWSERS = Object.freeze({
  edge: Object.freeze({ kind: 'edge', label: 'Microsoft Edge', profile: 'edge-profile', env: 'DSH_WEBVIEW_EDGE', candidates: EDGE_CANDIDATES }),
  chrome: Object.freeze({ kind: 'chrome', label: 'Google Chrome', profile: 'chrome-profile', env: 'DSH_WEBVIEW_CHROME', candidates: CHROME_CANDIDATES }),
})

/**
 * 关掉微软账户 / 同步 / 首启那一簇特性的命令行开关。
 *
 * 前四个是使用者点名要的；后面几个是同一路的（AAD 单点、首启引导、注入式 MSA）。
 * **诚实的边界**：`--disable-features` 里写错的特性名会被 Chromium **静默忽略**（不报错），
 * 所以"每个名字都生效"无法逐个证明；能证明的是**行为**——拉起后浏览器只开 `about:blank`、
 * 跑一段时间也不多出 `edge://welcome` / `msn.com` / `account.microsoft.com` 这类目标，
 * profile 里也没有 `First Run` 标记（首启引导没跑）。实测结论写在 `docs` 之外的会话里，不在这里编。
 */
export const EDGE_ACCOUNT_FEATURES = Object.freeze([
  'msImplicitSignin',
  'msEdgeSync',
  'msEdgeIdentityIntegration',
  'msaInjectCore',
  'msEdgeAADWebSSO',
  'msEdgeFirstRunExperience',
  'msaInjectedUserAgent',
])

/** 某个浏览器该用的 profile 目录（不传就用默认 Edge）。**只动我们自己的目录**。 */
export function profileDir(kind = DEFAULT_BROWSER) {
  const spec = BROWSERS[kind] ?? BROWSERS[DEFAULT_BROWSER]
  return path.join(resolveDshHome(), LIBRARY_DIR, spec.profile)
}

/** 第一个存在的可执行文件；都没有就报**试过哪些路径**（别让人猜）。 */
async function exeFor(kind) {
  const spec = BROWSERS[kind]
  for (const candidate of spec.candidates) {
    try { await access(candidate); return candidate } catch { /* 试下一个 */ }
  }
  throw new Error(`${spec.label} 找不到可执行文件（试过：${spec.candidates.join(' / ') || '一个候选都没有'}）；可用环境变量 ${spec.env} 指定`)
}

/**
 * 想用哪个浏览器：环境变量 `DSH_WEBVIEW_CDP_BROWSER` > 设置文件 `cdpBrowser` > 默认 Edge。
 * 只认 `edge` / `chrome` 两个字面量（写别的花样一律回到默认值，不因为一个错值改变行为）。
 */
export async function browserPreference() {
  const fromEnv = String(process.env.DSH_WEBVIEW_CDP_BROWSER ?? '').trim().toLowerCase()
  if (fromEnv === 'edge' || fromEnv === 'chrome') return { kind: fromEnv, source: '环境变量 DSH_WEBVIEW_CDP_BROWSER' }
  try {
    const read = await readSettings(resolveDshHome())
    return { kind: read.settings.cdpBrowser === 'chrome' ? 'chrome' : DEFAULT_BROWSER, source: read.file }
  } catch {
    return { kind: DEFAULT_BROWSER, source: '默认值（设置文件读不出来）' }
  }
}

/**
 * 解析出"这次用哪个浏览器、哪个 exe"：先试设置的，**找不到可执行文件就自动回落另一个**，
 * 并把回落原因原样带上（`fallback`）——`status()` 与 `page_cdp_state` 都会显示它。
 */
export async function resolveBrowser() {
  const want = await browserPreference()
  const order = want.kind === 'chrome' ? ['chrome', 'edge'] : ['edge', 'chrome']
  const failures = []
  for (const kind of order) {
    try {
      const exe = await exeFor(kind)
      return {
        kind,
        label: BROWSERS[kind].label,
        exe,
        wanted: want.kind,
        source: want.source,
        fallback: kind === want.kind ? null : { wanted: want.kind, used: kind, reason: failures.map(function (item) { return item.reason }).join('；') },
        failures,
      }
    } catch (error) {
      failures.push({ kind, reason: String(error?.message ?? error) })
    }
  }
  throw new Error(`Edge 与 Chrome 都不可用：${failures.map(function (item) { return item.reason }).join(' ｜ ')}`)
}

/**
 * 窗口怎么开（使用者 2026-11-10 定的规矩：**不许弹可见窗口**，登录 / 验证码都在面板里做）。
 *
 *   - `offscreen`（默认）：**真实窗口**，但挪到屏幕外 `(-32000, -32000)`。渲染 / 指纹与正常浏览器
 *     完全一致（对反爬更友好），人看不到；尺寸固定 1280×900，帧的宽高就是它的视口。
 *   - `headless`：`--headless=new`，更轻；但更容易被站点的机器人检测命中，只在屏外模式实测
 *     出问题（掉帧 / 串不出画面）时才退到它——**取舍写在这里，不藏**。
 *
 * 来源优先级：环境变量 `DSH_WEBVIEW_CDP_MODE`（临时试一次用）> 设置文件 `cdpWindowMode` > `offscreen`。
 */
export async function windowMode() {
  const fromEnv = String(process.env.DSH_WEBVIEW_CDP_MODE ?? '').trim().toLowerCase()
  if (fromEnv === 'offscreen' || fromEnv === 'headless') return { mode: fromEnv, source: '环境变量 DSH_WEBVIEW_CDP_MODE' }
  try {
    const read = await readSettings(resolveDshHome())
    return { mode: read.settings.cdpWindowMode === 'offscreen' ? 'offscreen' : 'headless', source: read.file }
  } catch {
    return { mode: 'headless', source: '默认值（设置文件读不出来）' }
  }
}

/** 按模式拼窗口参数：屏外窗口要显式给位置与尺寸，否则 Windows 会把它摆回可见区域。 */
export function windowArgs(mode) {
  if (mode === 'headless') return ['--headless=new', '--window-size=1280,900']
  return ['--window-position=-32000,-32000', '--window-size=1280,900']
}

/**
 * 完整启动参数（顺序固定，便于事后从 `status().launchArgs` 核对）。
 *
 * 前四条是使用者 2026-11-16 点名要的：`--no-first-run`（不跑首启引导）、
 * `--no-default-browser-check`（不问"要不要设为默认"）、`--disable-sync`（不同步）、
 * `--disable-background-networking`（不做后台联网，同步 / 登录探测都起不来）。
 * `about:blank` 放最后：首启引导不许自己开页，我们只要一个空页当第 1 个标签。
 */
export function browserArgs(kind, mode, profile, port) {
  const args = [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-networking',
    ...windowArgs(mode),
    // 窗口被别的窗口挡住 / 在屏幕外时也要继续出帧，否则面板会停在最后一帧（这是"串流"的前提）
    '--disable-backgrounding-occluded-windows',
    '--disable-background-timer-throttling',
    // 2026-11-19：使用者看到"一堆小弹窗 + 打开时闪一下"。这些是 Edge/Chrome 自己的东西
    // （首启引导、诊断上报、优惠券、语言包下载、组件更新、崩溃上报），后台拉起的浏览器不该有。
    '--no-service-autorun',
    '--disable-component-update',
    '--disable-breakpad',
    '--no-pings',
    '--disable-client-side-phishing-detection',
    '--disable-domain-reliability',
    // 关掉"隐藏窗口/后台"的降频：不然串流会停
    '--disable-renderer-backgrounding',
  ]
  // `--disable-features` 只认最后一条（写两条等于把前一条丢了），所以这里**合并成一条**：
  // 通用清理项 + （Edge 才有）账户/首启相关特性。
  const features = ['Translate', 'OptimizationHints', 'MediaRouter', 'DialMediaRouteProvider', 'EdgeCollections']
  if (kind === 'edge') features.push(...EDGE_ACCOUNT_FEATURES)
  args.push(`--disable-features=${features.join(',')}`)
  args.push('about:blank')
  return args
}
