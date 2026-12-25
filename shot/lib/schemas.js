/**
 * shot/lib/schemas.js —— 五个工具（`shot_session` / `shot_open` / `shot_live` / `shot_act` / `shot_status`）的
 * **参数/输出 schema** 与 `shot_live` 的 `theme` 归一。
 *
 * 为什么单独一个文件：`index.js` 只留"取宿主服务 → 调引擎 → 说人话"的编排，而 schema 是
 * 一大坨声明式数据；全塞进入口会顶到 600 行上限（仓库硬约束），也没人愿意在编排里翻它。
 *
 * 约定（插件规范第六节）：
 *   - **不许出现联合类型**：可空字段只写 `description`，不写 `type`；
 *   - `additionalProperties: false`：多出来的字段宿主会吃掉，所以字段必须与返回值**一一对应**。
 */
import { DEFAULT_HEIGHT, DEFAULT_WAIT_MS, DEFAULT_WIDTH } from './args.js'

/** 一条失败（三个截图工具共用）。 */
export const FAILURE_ITEM = {
  type: 'object',
  properties: {
    scheme: { description: 'string｜失败的那一张；不知道时为 null' },
    error: { description: 'string｜失败原因' },
  },
  additionalProperties: false,
}

const SHOT_ITEM = {
  type: 'object',
  properties: {
    scheme: { description: 'string｜"light" / "dark"；推不出来时为 null' },
    file: { description: 'string｜这张图的绝对路径；引擎没给时为 null' },
    bytes: { description: 'number｜PNG 字节数' },
    width: { description: 'number｜像素宽' },
    height: { description: 'number｜像素高' },
    ready: { type: 'boolean', description: 'true = 拍的时候页面已判就绪（否则图可能不完整）' },
    elapsedMs: { description: 'number｜这一张拍了多久（毫秒）' },
    rounds: { description: 'number｜从页面状态读到的一屏对话轮数；读不到为 null' },
    reason: { description: 'string｜图出来了但没等到就绪时的原因；就绪为 null' },
    state: { description: 'object｜引擎给的原样页面状态（可能为 null）' },
  },
  required: ['ready'],
  additionalProperties: false,
}

export const SHOT_PARAMETERS = {
  type: 'object',
  properties: {
    sessionId: { type: 'string', description: '要拍的会话 id；不给就用发起这次工具调用的会话' },
    theme: {
      type: 'string',
      enum: ['both', 'dark', 'light'],
      description: 'both（默认，日夜各一张）｜dark（只拍夜间）｜light（只拍日间）',
    },
    width: { type: 'number', description: `视口宽（CSS 像素），默认 ${DEFAULT_WIDTH}` },
    height: { type: 'number', description: `视口高（CSS 像素），默认 ${DEFAULT_HEIGHT}` },
    fullPage: { type: 'boolean', description: '整页截图；默认 false（只拍视口）' },
    waitMs: { type: 'number', description: `等页面与会话就绪的上限（毫秒），默认 ${DEFAULT_WAIT_MS}` },
    outDir: { type: 'string', description: '图片输出目录；默认 <DSH_HOME>/shots/<发起会话 id>/（随会话删除）' },
  },
  required: [],
  additionalProperties: false,
}

export const SESSION_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: '全部拍成才为 true；部分失败也是 false（已拍的图照样返回）' },
    summary: { type: 'string', description: '一句话结论：几张、路径、日夜哪种、轮数、用时、失败原因' },
    tool: { description: 'string｜哪个工具拍的（shot_session / shot_open）' },
    theme: { description: 'string｜both / dark / light；出错时可能为 null' },
    sessionId: { description: 'string｜拍的会话 id' },
    origin: { description: 'string｜带本进程令牌的 GUI 地址' },
    outDir: { description: 'string｜图片落在哪个目录' },
    elapsedMs: { type: 'number' },
    queuedMs: { type: 'number', description: '本次在浏览器池里排队等了多久（毫秒）；没排队就是 0' },
    shots: { type: 'array', items: SHOT_ITEM },
    failures: { type: 'array', items: FAILURE_ITEM },
    file: { description: 'string｜第一张图的绝对路径（给人直接打开用）；没拍成为 null' },
  },
  required: ['ok', 'summary', 'shots', 'failures', 'elapsedMs', 'queuedMs'],
  additionalProperties: false,
}

export const STATUS_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'true = 现在能拍（浏览器找到 + GUI 地址与鉴权 URL 都拿到）' },
    summary: { type: 'string' },
    browser: {
      type: 'object',
      properties: {
        path: { description: 'string｜浏览器可执行文件路径；没找到为 null' },
        name: { description: 'string｜浏览器名字（Chrome / Edge / Chromium…）' },
        reason: { description: 'string｜没找到时的原因' },
      },
      additionalProperties: false,
    },
    origin: { description: 'string｜带本进程令牌的 GUI 地址；拿不到为 null' },
    base: { description: 'string｜webServer.getOrigin() 的原始地址；拿不到为 null' },
    guiProblem: { description: 'string｜拿不到 GUI 地址的原因；拿到了为 null' },
    shotsDir: { type: 'string' },
    shotCount: { type: 'number' },
    latestShot: { description: 'object｜{ file, mtimeMs, time }；一张都没有为 null' },
    sessionId: { description: 'string｜发起这次调用的会话 id' },
    engineError: { description: 'string｜引擎加载失败时的原因（正常为 null）' },
  },
  required: ['ok', 'summary', 'browser', 'shotsDir', 'shotCount'],
  additionalProperties: false,
}

/** `shot_live` 的一张图：**没有** `ready`（真渲染器拍到什么就是什么，没有"等没等到"这回事）。 */
export const LIVE_SHOT_ITEM = {
  type: 'object',
  properties: {
    scheme: { description: 'string｜这张是 "light" 还是 "dark"；theme=current 又推不出来时为 null' },
    file: { description: 'string｜这张图的绝对路径；引擎没给时为 null' },
    bytes: { description: 'number｜PNG 字节数' },
    width: { description: 'number｜像素宽' },
    height: { description: 'number｜像素高' },
    sessionId: { description: 'string｜核对过的会话 id；页面上读不到时为 null' },
    themeChanged: { type: 'boolean', description: 'true = 这张之前为了拍它切换过主题（拍完已还原）' },
  },
  required: ['themeChanged'],
  additionalProperties: false,
}

export const LIVE_PARAMETERS = {
  type: 'object',
  properties: {
    sessionId: { type: 'string', description: '要核对的会话 id；不给就用页面当前显示的那个。与当前显示的不一致时直接失败（绝不偷偷切）' },
    theme: {
      type: 'string',
      enum: ['current', 'dark', 'light', 'both'],
      description: 'both（默认，日夜各一张；**当前主题那一张不切换**，另一张切一下，拍完还原）｜'
        + 'current（只拍现在这个主题，完全不碰界面）｜dark｜light（只拍一种，必要时临时切）',
    },
    waitForIdle: {
      type: 'boolean',
      description: '默认 false（立刻拍）。true = 拍之前如果会话正在生成，最多等它安静下来 30 秒（等不到照拍并标注中间态）',
    },
    fullPage: { type: 'boolean', description: '整页截图；默认 false（只拍视口）' },
    outDir: { type: 'string', description: '图片输出目录；默认 <DSH_HOME>/shots/<发起会话 id>/（随会话删除）' },
  },
  required: [],
  additionalProperties: false,
}

export const LIVE_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: '至少拍到一张且没有失败才为 true' },
    summary: { type: 'string', description: '一句话结论：拍到几张、哪张是哪个会话、主题切没切/还原没还原、为什么没拍成' },
    tool: { description: 'string｜固定为 shot_live' },
    theme: { description: 'string｜current / dark / light / both' },
    sessionId: { description: 'string｜拍的是哪个会话（页面当前显示的那个）；读不到为 null' },
    port: { description: 'number｜DSH 自己的调试口端口；没用上为 null' },
    targetCount: { description: 'number｜调试口上找到几个 dsh-app:// 页面（多窗口时取第一个）；没走到那一步为 null' },
    outDir: { description: 'string｜图片落在哪个目录' },
    elapsedMs: { type: 'number' },
    queuedMs: { type: 'number', description: '本次在界面互斥队列里排队等了多久（毫秒）；没排队就是 0（所有 shot_live 都进同一把锁）' },
    shots: { type: 'array', items: LIVE_SHOT_ITEM },
    failures: { type: 'array', items: FAILURE_ITEM },
    file: { description: 'string｜第一张图的绝对路径（给人直接打开用）；没拍成为 null' },
    themeChanged: { type: 'boolean', description: 'true = 本次为了拍图切换过主题（只有 dark/light/both 会）' },
    themeRestored: { description: 'boolean｜true = 拍完已把主题原样还原；false = 没还原成功（原文见 summary）；本次没切过主题为 null' },
  },
  required: ['ok', 'summary', 'shots', 'failures', 'elapsedMs', 'queuedMs', 'themeChanged'],
  additionalProperties: false,
}

// ---------------------------------------------------------------------------
// shot_act：在**自己起的 headless 浏览器**里点 / 打字 / 滚动（完全不碰使用者窗口）
// ---------------------------------------------------------------------------

/**
 * `shot_act` 的默认值。**在 lib/ 里再写一份**是有意的：`lib/` 不许 import `src/`
 * （见本文件开头与 args.js 的边界），而 schema 的 description 里要把默认值写清楚。
 * 两处的值必须一致，改一处就改两处（`src/drive.mjs` 的 `DRIVE_DEFAULTS`）。
 *
 * **为什么高是 900 而 `shot_session` 是 1000（两者不是同一个视口，不用对齐）**：
 *   - `shot_session` 拍的是**使用者的 DSH 真窗口**，1000 取自真机记录的窗口视口（`lib/args.js`
 *     的 `DEFAULT_HEIGHT`），数字必须贴近他那扇窗，否则截图与实际界面不成比例；
 *   - `shot_act` 跑在**它自己起的 headless 浏览器**里（`src/browser.mjs` 的启动参数也按 900 兜底），
 *     900 是这台一次性浏览器的通用桌面视口，与使用者窗口无关。
 *   改这个值 = 改 `shot_act` 的截图尺寸与页面布局（"给了 height 就按给的设"这条契约不受影响）。
 */
const ACT_DRIVE = Object.freeze({ width: 1440, height: 900, timeoutMs: 60000 })

/** `shot_act` 的默认值（导出给 `index.js` 用；与 `src/drive.mjs` 的 `DRIVE_DEFAULTS` 必须一致）。 */
export const ACT_DEFAULTS = ACT_DRIVE

/** 一条动作的参数。`type` 枚举到位，其余字段按 type 取用（缺的那几个由执行侧当步失败）。 */
export const ACT_ACTION = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: ['click', 'type', 'press', 'scroll', 'wait', 'expect', 'screenshot', 'theme'],
      description: '动作类型',
    },
    scheme: {
      type: 'string',
      enum: ['light', 'dark'],
      description: 'theme 用：切到哪一档（只换令牌三件套，不重载页面）',
    },
    selector: { type: 'string', description: 'CSS 选择器（click / type 用它，scroll、expect 可选用）' },
    x: { type: 'number', description: 'click 用：视口坐标 x（与 selector 二选一）' },
    y: { type: 'number', description: 'click 用：视口坐标 y（与 selector 二选一）' },
    text: {
      type: 'string',
      description: 'type 用：要输入的文字（走 Input.insertText）；expect 用：页面正文里应出现的子串',
    },
    submit: {
      type: 'boolean',
      description: 'type 专用：true 才会在输入后按 Enter（**默认不按**，避免误发消息）。'
        + '操作 DSH 界面时必须同时传 confirm:true，否则这一步被闸门挡下',
    },
    key: { type: 'string', description: 'press 用：Enter / Tab / Escape / ArrowDown 这类键名' },
    deltaY: { type: 'number', description: 'scroll 用：纵向滚动量（正数向下）' },
    deltaX: { type: 'number', description: 'scroll 用：横向滚动量' },
    ms: { type: 'number', description: 'wait 用：等多少毫秒（≤10000）' },
    url: { type: 'string', description: 'expect 用：当前地址里应包含的子串' },
  },
  required: ['type'],
  additionalProperties: false,
}

export const ACT_PARAMETERS = {
  type: 'object',
  properties: {
    url: {
      type: 'string',
      description: '要打开的地址（http / https / data / about:blank）；不给就是 about:blank。'
        + '**拒绝 file://**（防止读本地文件）。给了 sessionId 时它被忽略',
    },
    sessionId: {
      type: 'string',
      description: '给了就用 DSH GUI 的地址（`url` 被忽略），在**后台**操作你自己的界面 —— 仍然是另起的 headless 浏览器，'
        + '不会碰你正在看的那一个窗口',
    },
    actions: {
      type: 'array',
      description: '要顺序执行的动作（1–40 条）；失败不中断，每步都会记结果',
      items: ACT_ACTION,
      minItems: 1,
      maxItems: 40,
    },
    width: { type: 'number', description: `视口宽（CSS 像素），默认 ${ACT_DRIVE.width}` },
    height: {
      type: 'number',
      description: `视口高（CSS 像素），默认 ${ACT_DRIVE.height}。这是本工具自己起的 headless 浏览器的视口，`
        + '与 `shot_session` 拍真窗口时的默认高（1000）不同，属有意设计',
    },
    outDir: { type: 'string', description: '截图输出目录；默认 <DSH_HOME>/shots（文件名 act-<时间戳>-<序号>.png）' },
    timeoutMs: { type: 'number', description: `整次调用的上限（毫秒），默认 ${ACT_DRIVE.timeoutMs}` },
    confirm: {
      type: 'boolean',
      description: '会给 DSH 会话发消息的步骤（`type` 带 submit:true、或 `press` Enter）必须显式传 true，否则该步被挡下并进 blocked',
    },
  },
  required: ['actions'],
  additionalProperties: false,
}

/** 一步的结果：**只有这五个字段**（多一个就是形状漂移）；`ok:false` 不中断后续步骤。 */
export const ACT_STEP = {
  type: 'object',
  properties: {
    index: { type: 'number', description: '第几步（从 1 起）' },
    type: { type: 'string', description: '这一步的动作类型' },
    ok: { type: 'boolean', description: '这一步成没成' },
    ms: { type: 'number', description: '这一步用了多久（毫秒；没执行就是 0）' },
    detail: { type: 'string', description: '关键事实或失败原因，例如 "clicked <button>" / "typed 12 chars" / "没找到元素：…"' },
  },
  required: ['index', 'type', 'ok', 'ms', 'detail'],
  additionalProperties: false,
}

/** 被安全闸门挡下的一步（不会去点、不会去发消息）。 */
export const ACT_BLOCKED = {
  type: 'object',
  properties: {
    index: { type: 'number', description: '被挡下的是第几步（从 1 起）' },
    type: { type: 'string', description: '这一步的动作类型' },
    reason: { type: 'string', description: '为什么被挡下（例如「会给 DSH 会话发消息，需显式 confirm:true」）' },
  },
  required: ['index', 'type', 'reason'],
  additionalProperties: false,
}

export const ACT_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: '所有步骤都成且至少有一条动作才为 true（被闸门挡下的也算没成）' },
    summary: { type: 'string', description: '一句话结论：几步成、页面是哪、失败的逐条点名、截图在哪、收尾有没有警示' },
    tool: { description: 'string｜固定为 shot_act' },
    url: { description: 'string｜实际打开的地址（跑完时的页面地址）；没跑起来为 null' },
    title: { description: 'string｜跑完时的页面标题；读不到为 null' },
    origin: { description: 'string｜给了 sessionId 时的 DSH GUI 地址；没给为 null' },
    sessionId: { description: 'string｜给了 sessionId 时那个会话 id；没给为 null' },
    outDir: { description: 'string｜截图往哪个目录写' },
    elapsedMs: { type: 'number', description: '整次调用用了多久（毫秒）' },
    queuedMs: { type: 'number', description: '本次在浏览器池里排队等了多久（毫秒）；没排队就是 0' },
    steps: { type: 'array', items: ACT_STEP },
    blocked: { type: 'array', items: ACT_BLOCKED, description: '被安全闸门挡下的步骤（被挡的那一步一点都不会执行，其余步骤照常跑）' },
    files: { type: 'array', items: { type: 'string' }, description: '这次落盘的截图路径' },
    stepUrls: {
      type: 'array',
      items: { description: 'string｜每步**执行前**的页面地址；读不到为 null' },
      description: '与 steps 一一对应（追溯"每步动之前页面在哪"；step 元素本身只有五个字段）',
    },
    stopReason: { description: 'string｜为什么提前结束（超时 / 起不来）；正常跑完为 null' },
    cleanupWarning: {
      description: 'string｜收尾没干净时的警示（临死 profile 没删掉之类）；干净为 null',
    },
  },
  required: ['ok', 'summary', 'steps', 'blocked', 'files', 'elapsedMs', 'queuedMs'],
  additionalProperties: false,
}

/** `shot_live` 的 `theme` 取值；**默认 `both`**（日夜各一张，一次看全）。 */
export const LIVE_THEMES = Object.freeze(['current', 'dark', 'light', 'both'])

/** `theme` 归一：不认得的（含 undefined）走 `both`。 */
export function liveThemeOf(value) {
  return LIVE_THEMES.includes(value) ? value : 'both'
}
