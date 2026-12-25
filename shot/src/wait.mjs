/**
 * shot/src/wait.mjs —— "页面到哪一步了 / 怎么点进目标会话 / 怎么切主题"的**纯函数**。
 *
 * 负责四件事，全部只生成字符串或判读对象，不碰网络、不碰进程、不读文件：
 *   1. `buildStateExpression()`：读页面渲染状态，返回 JSON 字符串；
 *   2. `readinessOf(state, sessionId)`：判"能不能出图了"，并给出人话原因；
 *   3. `sidebarExpression()` / `pickSessionScript(sessionId)`：等侧栏、点目标会话行；
 *   4. `themeScript(scheme)`：切日夜主题（真机验证过的三件套）。
 *
 * 边界：本文件不引用任何别的模块（单测可以直接 import），顶层没有任何副作用。
 *
 * 真机依据（2026-11-25，DSH Web GUI 实测，两条都是被验证过的）：
 *   - **选会话只能靠点侧栏**：`localStorage['dsh.sessions.current']` 会被应用自己在 boot 时
 *     覆盖成"最近/空白"的那个会话；用 `Page.addScriptToEvaluateOnNewDocument` 抢先写它**不生效**，
 *     配合 `waitForDebuggerOnStart` 还会把页面卡在 `phase: hero`。所以主路径是：
 *     等 `[role="treeitem"][data-row-key^="session:"]` 出现（实测约 8.8 秒）
 *     → 找到 `data-row-key="session:<id>"` → 必要时展开折叠的工作区 → `click()`。
 *   - **主题真正生效的是三件套**：`html[data-ds-theme-source]`、`html.style.colorScheme`、
 *     `body[data-ds-dark-theme]`。只设前两个、或只调 `Emulation.setEmulatedMedia`，
 *     `--dsw-alias-*` 令牌不会换（日夜两张会一样）。新 profile 默认就是 dark，light 必须靠这两个 toggle。
 */

/** 侧栏会话行的选择器前缀（`data-row-key="session:<id>"`）。 */
export const SESSION_ROW_PREFIX = 'session:'

/** 工作区行的选择器前缀（折叠/展开用）。 */
export const WORKSPACE_ROW_PREFIX = 'workspace:'

/** 主题轮换：`light` / `dark`，其它一律按 light 处理。 */
export function normalizeScheme(scheme) {
  return scheme === 'dark' ? 'dark' : 'light'
}

/**
 * 生成"读页面状态"的表达式（`(()=>{...})()` 形态，返回 JSON 字符串）。
 *
 * 字段：
 *   - `contentBound`：`[data-conversation-content]` 上的 `data-conversation-session`（主判据）
 *   - `bound`：`[data-conversation-region="chat"]` 上的同名字段（旧 DOM 兜底）
 *   - `phase`：`data-content-phase`，取值 `settling | hero | active`
 *   - `turns`：`[data-chat-turn]` 数量
 *   - `sidebarRows` / `targetRow`：侧栏会话行总数、目标行在不在
 *   - `title` / `url`：标题与来源（url 只留 origin+pathname，**不带 token**）
 *   - `scheme` / `src` / `dark` / `bg` / `fg`：主题三件套的落地结果（bg/fg 是计算色）
 *   - `generating`：输入区主按钮 `aria-label` 是不是「停止生成」
 *   - `bootReady`：宿主有没有注入 `__DSH_BOOT_READY__`
 *
 * @param {string} [sessionId] 给了就顺便报"目标行在不在侧栏里"
 * @returns {string} 交给 `Runtime.evaluate` 的表达式
 */
export function buildStateExpression(sessionId) {
  // 注意：这段是**字符串**，在页面里跑；内部只用单引号与 + 拼接，不用反引号。
  const target = JSON.stringify(`${SESSION_ROW_PREFIX}${String(sessionId ?? '')}`)
  return `(() => {
  try {
    const content = document.querySelector('[data-conversation-content]');
    const region = document.querySelector('[data-conversation-region="chat"]');
    const body = document.body;
    const docEl = document.documentElement;
    let generating = false;
    let composerLabel = '';
    const composer = document.querySelector('[data-composer-input="true"]');
    if (composer) {
      const scope = composer.closest('form') || composer.parentElement || document;
      const buttons = scope.querySelectorAll('button, [role="button"]');
      for (const node of buttons) {
        const label = String(node.getAttribute('aria-label') || '').trim();
        if (!label) continue;
        if (label === '停止生成' || /stop[\\s_-]*generat/i.test(label) || /停止/.test(label)) {
          generating = true;
          composerLabel = label;
          break;
        }
      }
    }
    const bodyStyle = body ? getComputedStyle(body) : null;
    const rows = document.querySelectorAll('[role="treeitem"][data-row-key^="${SESSION_ROW_PREFIX}"]');
    const targetKey = ${target};
    const state = {
      bound: region ? String(region.getAttribute('data-conversation-session') || '') : '',
      contentBound: content ? String(content.getAttribute('data-conversation-session') || '') : '',
      phase: content ? String(content.getAttribute('data-content-phase') || '') : '',
      turns: document.querySelectorAll('[data-chat-turn]').length,
      sidebarRows: rows.length,
      targetRow: !!document.querySelector('[role="treeitem"][data-row-key="' + targetKey + '"]'),
      // 判"是不是根本没进界面"（401 / 白屏）：有对话区就说明界面起来了。
      chatRoot: !!region,
      snippet: (() => {
        try { return String((body && body.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 160); } catch (e) { return ''; }
      })(),
      title: String(document.title || ''),
      url: (() => { try { return location.origin + location.pathname; } catch (e) { return ''; } })(),
      scheme: docEl && docEl.style ? String(docEl.style.colorScheme || '') : '',
      src: docEl ? String(docEl.getAttribute('data-ds-theme-source') || '') : '',
      dark: body ? body.hasAttribute('data-ds-dark-theme') : false,
      bg: bodyStyle ? String(bodyStyle.backgroundColor || '') : '',
      fg: bodyStyle ? String(bodyStyle.color || '') : '',
      generating: generating,
      composerLabel: composerLabel,
      bootReady: !!(globalThis.__DSH_BOOT_READY__ && globalThis.__DSH_BOOT_READY__.promise),
    };
    return JSON.stringify(state);
  } catch (error) {
    return JSON.stringify({ error: String((error && error.message) || error) });
  }
})()`
}

/**
 * 判"这个页面现在能不能出图"。
 *
 * 硬条件（任一不满足就继续等）：
 *   1. 有状态可读；
 *   2. 渲染的确实是目标会话（`[data-conversation-content]` 优先，旧 DOM 退到 chat region）；
 *   3. 阶段是 `active`（`hero` = 空白页、`settling` = 打开中，都不算）；
 *   4. 已经有消息节点（`[data-chat-turn]` > 0）；
 *   5. 输入区不在生成中。
 *
 * 说明：空白会话本来就是 0 条消息，第 4 条会让它一直等到超时、并在结果里 `ready:false`。
 * 这是**故意**的：宁可如实标注"没等稳"，也不拿一张空会话的图冒充目标会话。
 *
 * @param {object | null | undefined} state `buildStateExpression()` 解析出来的对象
 * @param {string} sessionId 目标会话 id
 * @returns {{ ready: boolean, reason: string }}
 */
export function readinessOf(state, sessionId) {
  if (!state || typeof state !== 'object') {
    return { ready: false, reason: '还没读到页面状态（页面可能仍在加载）' }
  }
  if (state.error) {
    return { ready: false, reason: `读到页面状态时页面报错：${String(state.error)}` }
  }
  const target = typeof sessionId === 'string' ? sessionId : ''
  if (!target) {
    return { ready: false, reason: '没有给目标会话 id' }
  }

  const actual = String(state.contentBound || state.bound || '').trim()
  if (actual !== target) {
    return {
      ready: false,
      reason: actual
        ? `当前渲染的是 ${actual}，不是 ${target}`
        : `页面还没绑定任何会话（目标 ${target}）`,
    }
  }

  const phase = String(state.phase || '').trim()
  if (phase === 'hero') {
    return { ready: false, reason: '会话还停在空白页（hero），没有进入对话' }
  }
  if (phase === 'settling') {
    return { ready: false, reason: '会话正在打开（settling），渲染还没稳定' }
  }
  if (phase && phase !== 'active') {
    return { ready: false, reason: `会话渲染阶段不是 active（当前 ${phase}）` }
  }

  const turns = Number(state.turns)
  if (!Number.isFinite(turns) || turns <= 0) {
    return { ready: false, reason: '还没有消息节点' }
  }

  if (state.generating === true) {
    return { ready: false, reason: '会话仍在生成' }
  }
  return { ready: true, reason: '' }
}

/**
 * 判"这张页面到底进没进界面"——用来把两种完全不同的坏情况分开：
 *   - **没拿到登录态**（401 / 白屏）：带 token 的地址没能换来 cookie，界面根本没起来；
 *   - **界面起来了但没等到目标会话**：侧栏/对话区都在，只是还没渲染好。
 *
 * 判据（都不依赖哈希类名）：有对话区 `[data-conversation-region="chat"]`、或侧栏有会话行，
 * 就算"登录态是好的"；两样都没有再看页面文字里有没有 401 / 未登录 / token 的痕迹。
 *
 * @param {object | null | undefined} state `buildStateExpression()` 解析出来的对象
 * @returns {{ loggedIn: boolean, reason: string }}
 */
export function loginStateOf(state) {
  if (!state || typeof state !== 'object' || state.error) {
    return { loggedIn: false, reason: '还没读到页面状态（页面可能仍在加载）' }
  }
  const sidebarRows = Number(state.sidebarRows)
  if (state.chatRoot === true || (Number.isFinite(sidebarRows) && sidebarRows > 0)) {
    return { loggedIn: true, reason: '' }
  }
  const snippet = String(state.snippet || '')
  const title = String(state.title || '')
  if (/401|unauthori[sz]ed|invalid\s*token|authentication\s+required|auth\s+required|登录态|鉴权/i.test(`${title} ${snippet}`)) {
    return { loggedIn: false, reason: `没拿到登录态（页面像是 401）：${(snippet || title).slice(0, 140)}` }
  }
  return { loggedIn: false, reason: `界面还没起来（没有对话区、也没有侧栏会话行）：${(snippet || title).slice(0, 140) || '页面是空的'}` }
}

/**
 * 侧栏有没有出会话行（实测要等约 8.8 秒才出来）。
 * @returns {string} 返回**数字**的表达式
 */
export function sidebarExpression() {
  return `(() => {
  try {
    return document.querySelectorAll('[role="treeitem"][data-row-key^="${SESSION_ROW_PREFIX}"]').length;
  } catch (error) {
    return 0;
  }
})()`
}

/**
 * "找到目标会话行并点它"的脚本（异步，需要 `awaitPromise: true`）。
 *
 * 顺序（真机验证过）：
 *   1. 先找 `[role="treeitem"][data-row-key="session:<id>"]`；
 *   2. 找不到就遍历 `[role="treeitem"][data-row-key^="workspace:"]`，对没展开的
 *      点它内部的箭头（`svg[class*=arrow]`，取不到就点行本身），等 ~900ms 再来；
 *   3. 最多 ${8} 轮；找到后 `scrollIntoView` + `click()`。
 *   4. 返回 JSON 字符串：`{ ok, round, rows, reason }` —— 找不到时 `reason` 说清试了几轮。
 *
 * @param {string} sessionId
 * @param {{ maxRounds?: number, waitMs?: number, deadlineMs?: number }} [options]
 * @returns {string} 返回 Promise<JSON 字符串> 的表达式
 */
export function pickSessionScript(sessionId, { maxRounds = 8, waitMs = 900, deadlineMs = 20000 } = {}) {
  const key = JSON.stringify(`${SESSION_ROW_PREFIX}${String(sessionId ?? '')}`)
  const rounds = Math.max(1, Math.round(Number(maxRounds) || 8))
  const step = Math.max(50, Math.round(Number(waitMs) || 900))
  const budget = Math.max(step, Math.round(Number(deadlineMs) || 20000))
  return `(async () => {
  const key = ${key};
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const find = () => document.querySelector('[role="treeitem"][data-row-key="' + key + '"]');
  const countRows = () => document.querySelectorAll('[role="treeitem"][data-row-key^="${SESSION_ROW_PREFIX}"]').length;
  const expandCollapsed = () => {
    let clicked = 0;
    const rows = document.querySelectorAll('[role="treeitem"][data-row-key^="${WORKSPACE_ROW_PREFIX}"]');
    for (const row of rows) {
      if (row.getAttribute('aria-expanded') === 'true') continue;
      const arrow = row.querySelector('svg[class*=arrow]') || row;
      try { arrow.dispatchEvent(new MouseEvent('click', { bubbles: true })); clicked += 1; } catch (e) { /* 点不动就算了 */ }
    }
    return clicked;
  };
  const deadline = Date.now() + ${budget};
  let round = 0;
  let expandedEver = 0;
  for (;;) {
    const row = find();
    if (row) {
      try { row.scrollIntoView({ block: 'center' }); } catch (e) { /* 忽略 */ }
      try { row.click(); } catch (e) { try { row.dispatchEvent(new MouseEvent('click', { bubbles: true })); } catch (e2) { /* 忽略 */ } }
      return JSON.stringify({ ok: true, round: round, rows: countRows(), expanded: expandedEver });
    }
    if (Date.now() > deadline || round >= ${rounds}) {
      return JSON.stringify({ ok: false, round: round, rows: countRows(), expanded: expandedEver, reason: '侧栏里找不到会话 ' + key });
    }
    expandedEver += expandCollapsed();
    round += 1;
    await sleep(${step});
  }
})()`
}

/**
 * 把主题切到 `scheme` 的脚本（加载后 `Runtime.evaluate` 执行；可以重复执行）。
 *
 * 三件套（真机验证：dark → body 背景 rgb(21,21,23) / 文字 rgb(249,250,251)；
 * light → rgb(255,255,255) / rgb(15,17,21)）：
 *   - `html[data-ds-theme-source]`：宿主/前端自检读的标记；
 *   - `html.style.colorScheme`：原生控件与滚动条跟着变（也让 `prefers-color-scheme` 之外的部分一致）；
 *   - `body[data-ds-dark-theme]`：**真正切 `--dsw-alias-*` 令牌的开关**。
 * 不再设 `body.style.backgroundColor`：令牌已经给了正确的底色，内联色只会盖掉它。
 *
 * @param {'light' | 'dark'} scheme
 * @returns {string} 可求值的脚本
 */
export function themeScript(scheme) {
  const value = normalizeScheme(scheme)
  return `(() => {
  try {
    const scheme = ${JSON.stringify(value)};
    const dark = scheme === 'dark';
    const root = document.documentElement;
    const body = document.body;
    if (root) {
      root.setAttribute('data-ds-theme-source', scheme);
      root.style.colorScheme = scheme;
    }
    if (body) body.toggleAttribute('data-ds-dark-theme', dark);
    return true;
  } catch (error) {
    return false;
  }
})()`
}

/**
 * 读"现在显示的是哪个会话 / 什么阶段 / 什么主题"的表达式（返回 JSON 字符串）。**实拍用**。
 *
 * 主判据与 `buildStateExpression()` 一致：`[data-conversation-content]` 上的
 * `data-conversation-session` 与 `data-content-phase`；没有 content 时退回 chat region
 * 的同名属性（旧 DOM），两个都读不到就是空（不拿侧栏猜）。
 *
 * @returns {string} 交给 `Runtime.evaluate` 的表达式（返回 JSON 字符串）
 */
export function conversationExpression() {
  return `(() => {
  try {
    const content = document.querySelector('[data-conversation-content]');
    const region = document.querySelector('[data-conversation-region="chat"]');
    const root = document.documentElement;
    const body = document.body;
    const bound = content ? String(content.getAttribute('data-conversation-session') || '') : '';
    const fallback = region ? String(region.getAttribute('data-conversation-session') || '') : '';
    return JSON.stringify({
      session: bound || fallback,
      fromContent: !!bound,
      phase: content ? String(content.getAttribute('data-content-phase') || '') : '',
      hasRegion: !!(content || region),
      theme: {
        src: root ? String(root.getAttribute('data-ds-theme-source') || '') : '',
        colorScheme: root && root.style ? String(root.style.colorScheme || '') : '',
        dark: body ? body.hasAttribute('data-ds-dark-theme') : false,
      },
    });
  } catch (error) {
    return JSON.stringify({ error: String((error && error.message) || error) });
  }
})()`
}

/**
 * 判"现在是不是还在生成"的表达式（返回布尔）。**只读，不点、不打断**。
 *
 * 判据（与使用者/测试约定的原文）：`[data-composer-input="true"]` 所在容器里有
 * `aria-label === '停止生成'` 的按钮，**或**页面里存在 `[data-running="true"]`。
 *
 * @returns {string} 交给 `Runtime.evaluate` 的表达式（返回布尔）
 */
export function generatingExpression() {
  return `(() => {
  try {
    if (document.querySelector('[data-running="true"]')) return true;
    const composer = document.querySelector('[data-composer-input="true"]');
    if (!composer) return false;
    const scope = composer.closest('form') || composer.parentElement || document;
    const buttons = scope.querySelectorAll('button, [role="button"]');
    for (const node of buttons) {
      if (String(node.getAttribute('aria-label') || '').trim() === '停止生成') return true;
    }
    return false;
  } catch (error) {
    return false;
  }
})()`
}

/**
 * 判"现在到底是哪种主题"（从三件套读数里推，**不猜**）。
 *
 * 优先 `body[data-ds-dark-theme]`（真正切 `--dsw-alias-*` 令牌的那一位），
 * 再 `html.style.colorScheme`，最后 `html[data-ds-theme-source]`；都读不到返回 null。
 *
 * @param {{ src?: string, colorScheme?: string, dark?: boolean } | null | undefined} theme
 * @returns {'light' | 'dark' | null}
 */
export function schemeOfTheme(theme) {
  if (!theme || typeof theme !== 'object') return null
  if (theme.dark === true) return 'dark'
  for (const key of ['colorScheme', 'src']) {
    const value = String(theme[key] ?? '').toLowerCase()
    if (value === 'dark' || value === 'light') return value
  }
  // 三件套都在、但 dark 明确为 false 且没有 source：按 light 认（真机 light 就是这个形状）。
  if (theme.dark === false && typeof theme.src === 'string' && theme.src === '') return 'light'
  return null
}

/**
 * 一次实拍要拍哪几种主题、哪几张需要**先切**（`shot_live` 用）。
 *
 * 规则：**当前主题优先**（它 0 次切换），于是"去 + 回"只要两次切换，闪一下的窗口最短：
 *   - `current`：只拍现在这个，不切（`currentScheme` 推不出来时 scheme 就是 null）；
 *   - `dark` / `light`：与当前一致就不切，不一致才切一次；
 *   - `both`：先拍当前那种，再切另一种；当前推不出来时按 `light → dark` 的固定顺序各切一次。
 *
 * @param {'current' | 'dark' | 'light' | 'both'} theme
 * @param {'light' | 'dark' | null} currentScheme
 * @returns {Array<{ scheme: 'light' | 'dark' | null, switchTheme: boolean }>}
 */
export function liveThemePlan(theme, currentScheme) {
  const known = currentScheme === 'dark' || currentScheme === 'light' ? currentScheme : null
  if (theme === 'current') return [{ scheme: known, switchTheme: false }]
  if (theme === 'both') {
    if (!known) return [{ scheme: 'light', switchTheme: true }, { scheme: 'dark', switchTheme: true }]
    return [
      { scheme: known, switchTheme: false },
      { scheme: known === 'dark' ? 'light' : 'dark', switchTheme: true },
    ]
  }
  const wanted = theme === 'dark' ? 'dark' : 'light'
  return [{ scheme: wanted, switchTheme: known !== wanted }]
}

/**
 * 把主题**原样写回**的脚本（只在本次切过主题时用）。
 *
 * 逐项还原三件套：`html[data-ds-theme-source]`、`html.style.colorScheme`、
 * `body[data-ds-dark-theme]`；拍之前**没有**的项要删掉（写 `''` 会留下一个空属性，
 * 那也算改了界面）。
 *
 * @param {{ src?: string, colorScheme?: string, dark?: boolean }} before 拍之前记下的读数
 * @returns {string} 可求值的脚本（返回 true = 写回动作完成了，不代表值已经核对过）
 */
export function restoreThemeScript(before) {
  const snapshot = {
    src: String(before?.src ?? ''),
    colorScheme: String(before?.colorScheme ?? ''),
    dark: before?.dark === true,
  }
  return `(() => {
  try {
    const want = ${JSON.stringify(snapshot)};
    const root = document.documentElement;
    const body = document.body;
    if (root) {
      if (want.src) root.setAttribute('data-ds-theme-source', want.src);
      else root.removeAttribute('data-ds-theme-source');
      if (want.colorScheme) root.style.colorScheme = want.colorScheme;
      else { root.style.removeProperty('color-scheme'); root.style.removeProperty('colorScheme'); }
    }
    if (body) {
      if (want.dark) body.setAttribute('data-ds-dark-theme', '');
      else body.removeAttribute('data-ds-dark-theme');
    }
    return true;
  } catch (error) {
    return false;
  }
})()`
}

/**
 * 把"当前会话"写进 localStorage 的脚本 —— **不是主路径**。
 *
 * 真机实测：这个键会被应用在 boot 时覆盖回"最近/空白会话"，所以靠注入它选会话**不生效**；
 * 选会话请用 `pickSessionScript()`。这里保留导出只作单测与"读值核对"用途，
 * 不要拿它当选择手段（更不要配合 `waitForDebuggerOnStart` 用，那会把页面卡在 hero）。
 *
 * @param {string} sessionId
 * @returns {string} 返回布尔的脚本；失败只返回 false，不抛
 */
export function readinessScript(sessionId) {
  const value = JSON.stringify(JSON.stringify({ sessionId: String(sessionId ?? '') }))
  return `(() => {
  try {
    localStorage.setItem('dsh.sessions.current', ${value});
    return true;
  } catch (error) {
    return false;
  }
})()`
}
