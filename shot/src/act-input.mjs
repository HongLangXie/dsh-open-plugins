/**
 * shot/src/act-input.mjs —— `shot_act` 的**输入原语**：把一条动作变成真实的 CDP 输入事件。
 *
 * 为什么单独一层：这些函数只关心"怎么在页面里点 / 打字 / 滚 / 断言 / 截图"，
 * 与"起哪个浏览器、什么时候收尾"无关。拆开之后 `drive.mjs` 只留会话生命周期。
 *
 * 铁律：
 *   - **不用 `element.click()`**（那是 JS 点击，`pointerdown`/`mousedown` 序列不真发，
 *     很多真实交互不触发）—— 坐标取 `getBoundingClientRect()` 的中心，喂**真实鼠标事件**；
 *   - 打字用 `Input.insertText`（不逐键模拟，避免输入法与组合键的干扰）；
 *   - `submit:true` 才发 Enter（默认不发，避免误把消息送出去）；
 *   - 每条动作**不抛**：失败收成 `{ ok:false, detail }`，由调用方继续跑后续步骤。
 *
 * 本文件只 import `act-plan.mjs` / `wait.mjs` 这两个纯函数模块（都不碰文件 / 进程 / 网络），
 * 也**不碰文件 / 进程**：切主题用的是 `wait.mjs` 里那份真机验过的 `themeScript`（不另抄一份，免得漂移）。
 */

import path from 'node:path'

import { delay } from './cdp.mjs'
import { MAX_WAIT_MS, keyOf, textOf } from './act-plan.mjs'
import { themeScript } from './wait.mjs'

/** 一行人话。 */
function messageOf(error) {
  return String(error?.message ?? error ?? '未知错误')
}

function numberOr(value, fallback) {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : fallback
}

/** 在页面里求值（`returnByValue`）；抛错时返回 `{ error }` 而不是抛给调用方。 */
export async function evaluate(cdp, pageSessionId, expression) {
  try {
    const response = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, pageSessionId)
    if (response?.exceptionDetails) {
      const text = response.exceptionDetails.exception?.description ?? response.exceptionDetails.text
      return { error: String(text || '页面里求值出错') }
    }
    return { value: response?.result?.value }
  } catch (error) {
    return { error: messageOf(error) }
  }
}

/** 读当前地址（失败返回 null，不抛）。 */
export async function currentUrl(cdp, pageSessionId) {
  const probe = await evaluate(cdp, pageSessionId, '(() => String(location.href))()')
  return probe.error ? null : String(probe.value ?? '')
}

/**
 * 找一个元素的**视口中心坐标**（并先滚到可见处）。
 * 返回值里带 `tag`，好让 `detail` 写成 `clicked <button>` 这种可读事实。
 */
function rectExpression(selector) {
  return `(() => {
  const sel = ${JSON.stringify(selector)};
  let el = null;
  try { el = document.querySelector(sel); } catch (e) {
    return JSON.stringify({ ok: false, reason: '选择器语法不对：' + String((e && e.message) || e) });
  }
  if (!el) return JSON.stringify({ ok: false, reason: '没找到元素：' + sel });
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
  const r = el.getBoundingClientRect();
  const w = r ? r.width : 0;
  const h = r ? r.height : 0;
  if (!r || w <= 0 || h <= 0) {
    return JSON.stringify({ ok: false, reason: '元素没有可见尺寸（' + sel + '，宽 ' + Math.round(w) + ' 高 ' + Math.round(h) + '，可能被隐藏）' });
  }
  return JSON.stringify({
    ok: true,
    x: Math.round(r.left + w / 2),
    y: Math.round(r.top + h / 2),
    tag: String(el.tagName || '').toLowerCase()
  });
})()`
}

/** 读 rect 表达式的结果；读不到就是这一步失败的原因。 */
async function elementAt(cdp, pageSessionId, selector) {
  const raw = await evaluate(cdp, pageSessionId, rectExpression(selector))
  if (raw.error) return { ok: false, reason: `读元素位置失败：${raw.error}` }
  let parsed
  try {
    parsed = JSON.parse(String(raw.value ?? ''))
  } catch {
    return { ok: false, reason: '读元素位置失败（页面返回的不是 JSON）' }
  }
  if (!parsed || parsed.ok !== true) return { ok: false, reason: String(parsed?.reason || '读不到元素位置') }
  // 滚到可见之后布局可能动一下：等一会儿再读，坐标才准。
  await delay(60)
  return parsed
}

/** 在 (x, y) 上做一次真实左键单击：moved → pressed → released。 */
async function realClick(cdp, pageSessionId, x, y) {
  const base = { x, y, button: 'left', clickCount: 1 }
  await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mouseMoved', buttons: 0 }, pageSessionId)
  await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: 1 }, pageSessionId)
  await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 }, pageSessionId)
}

/** 发一次按键：keyDown（带 text 的键会真的输入）→ keyUp。 */
async function pressKey(cdp, pageSessionId, name) {
  const key = keyOf(name)
  if (!key) return { ok: false, reason: `不认识的键名：${String(name)}` }
  const common = {
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    nativeVirtualKeyCode: key.keyCode,
  }
  await cdp.send(
    'Input.dispatchKeyEvent',
    { type: key.text ? 'keyDown' : 'rawKeyDown', ...common, text: key.text, unmodifiedText: key.text },
    pageSessionId,
  )
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common }, pageSessionId)
  return { ok: true, reason: null }
}

/** scroll：指定元素就滚到它上面，否则滚视口中心。 */
async function scrollAt(cdp, pageSessionId, action, runtime) {
  const deltaY = numberOr(action.deltaY, 0)
  const deltaX = numberOr(action.deltaX, 0)
  if (!deltaY && !deltaX) return { ok: false, detail: 'scroll 需要 deltaY（或 deltaX）非 0' }
  let at = { x: Math.round(runtime.width / 2), y: Math.round(runtime.height / 2) }
  const selector = textOf(action.selector)
  if (selector) {
    const found = await elementAt(cdp, pageSessionId, selector)
    if (!found.ok) return { ok: false, detail: found.reason }
    at = { x: found.x, y: found.y }
  }
  await cdp.send(
    'Input.dispatchMouseEvent',
    { type: 'mouseWheel', x: at.x, y: at.y, deltaX, deltaY, button: 'none', buttons: 0 },
    pageSessionId,
  )
  return { ok: true, detail: `scrolled deltaY=${deltaY}${deltaX ? ` deltaX=${deltaX}` : ''} at (${at.x},${at.y})` }
}

/** expect：选择器 / 正文文本 / 地址三个断言，任一不符就是这步失败（不中断后续）。 */
async function expectAt(cdp, pageSessionId, action) {
  const selector = textOf(action.selector)
  const wantUrl = textOf(action.url)
  const text = textOf(action.text)
  if (!selector && !text && !wantUrl) return { ok: false, detail: 'expect 至少要给 selector / text / url 之一' }
  const misses = []
  if (selector) {
    const found = await elementAt(cdp, pageSessionId, selector)
    if (!found.ok) misses.push(found.reason)
  }
  if (text) {
    const probe = await evaluate(cdp, pageSessionId, '(() => String(document.body ? document.body.innerText : ""))()')
    if (probe.error) misses.push(`读页面文本失败：${probe.error}`)
    else if (!String(probe.value ?? '').includes(text)) misses.push(`页面文本里没有「${text}」`)
  }
  if (wantUrl) {
    const probe = await evaluate(cdp, pageSessionId, '(() => String(location.href))()')
    if (probe.error) misses.push(`读地址失败：${probe.error}`)
    else if (!String(probe.value ?? '').includes(wantUrl)) misses.push(`地址里没有「${wantUrl}」（现在是 ${String(probe.value ?? '')}）`)
  }
  if (misses.length) return { ok: false, detail: `断言没过：${misses.join('；')}` }
  return { ok: true, detail: 'expect ok' }
}

/** screenshot：存一张 PNG，路径进 `runtime.files`。 */
async function shootNow(cdp, pageSessionId, runtime) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, pageSessionId)
  const buffer = Buffer.from(String(shot?.data || ''), 'base64')
  if (buffer.length === 0) return { ok: false, detail: '截图失败：captureScreenshot 返回了空图' }
  runtime.fs.mkdirSync(runtime.outDir, { recursive: true })
  const file = path.join(runtime.outDir, `act-${runtime.stamp}-${String(runtime.stepIndex).padStart(2, '0')}.png`)
  runtime.fs.writeFileSync(file, buffer)
  runtime.files.push(file)
  return { ok: true, detail: `shot ${file} (${buffer.length} bytes)` }
}

/** click / type：先算坐标（选择器或 x,y），再用真实鼠标事件点中；type 再 insertText。 */
async function clickOrType(cdp, pageSessionId, action) {
  const selector = textOf(action.selector)
  let at
  if (selector) {
    const found = await elementAt(cdp, pageSessionId, selector)
    if (!found.ok) return { ok: false, detail: found.reason }
    at = found
  } else if (action.type === 'click') {
    const x = numberOr(action.x, NaN)
    const y = numberOr(action.y, NaN)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, detail: 'click 需要 selector，或者成对的 x / y' }
    at = { x: Math.round(x), y: Math.round(y), tag: null }
  } else {
    return { ok: false, detail: 'type 需要 selector（要先点中那个元素）' }
  }
  await realClick(cdp, pageSessionId, at.x, at.y)
  const where = at.tag ? `<${at.tag}>` : `(${at.x},${at.y})`
  if (action.type === 'click') return { ok: true, detail: `clicked ${where}` }

  const value = typeof action.text === 'string' ? action.text : String(action.text ?? '')
  if (!value) return { ok: false, detail: 'type 的 text 不能为空' }
  await cdp.send('Input.insertText', { text: value }, pageSessionId)
  if (action.submit === true) {
    const sent = await pressKey(cdp, pageSessionId, 'Enter')
    if (!sent.ok) return { ok: false, detail: sent.reason }
    return { ok: true, detail: `typed ${value.length} chars into ${where} and pressed Enter` }
  }
  return { ok: true, detail: `typed ${value.length} chars into ${where}` }
}

/**
 * 执行一条动作。**不抛**：任何失败都收成 `{ ok:false, detail }`。
 *
 * @param {{ send: Function }} cdp 浏览器级 CDP 连接
 * @param {string} pageSessionId 页面会话 id
 * @param {object} action 已归一的一条动作
 * @param {{ width: number, height: number, outDir: string, fs: object, stamp: string,
 *           stepIndex: number, files: string[] }} runtime 本次会话的运行时上下文
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
export async function runOne(cdp, pageSessionId, action, runtime) {
  if (action.type === 'wait') {
    const ms = numberOr(action.ms, -1)
    if (!(ms >= 0) || ms > MAX_WAIT_MS) {
      return { ok: false, detail: `wait 的 ms 要在 0~${MAX_WAIT_MS} 之间，收到 ${JSON.stringify(action.ms)}` }
    }
    await delay(ms)
    return { ok: true, detail: `waited ${Math.round(ms)}ms` }
  }
  if (action.type === 'scroll') return scrollAt(cdp, pageSessionId, action, runtime)
  if (action.type === 'expect') return expectAt(cdp, pageSessionId, action)
  if (action.type === 'screenshot') return shootNow(cdp, pageSessionId, runtime)
  if (action.type === 'press') {
    const sent = await pressKey(cdp, pageSessionId, action.key)
    if (!sent.ok) return { ok: false, detail: sent.reason }
    return { ok: true, detail: `pressed ${textOf(action.key)}` }
  }
  if (action.type === 'click' || action.type === 'type') return clickOrType(cdp, pageSessionId, action)
  if (action.type === 'theme') return themeAt(cdp, pageSessionId, action)
  return { ok: false, detail: `不认识的动作 type=${action.type}` }
}

/**
 * `theme`：切日夜主题（**不是**发 `Emulation.setEmulatedMedia`，那不会换 `--dsw-alias-*` 令牌）。
 * 用来验"这套控件在日夜两档都看得见"：同一个画面拍两张，只差这一个动作。
 */
async function themeAt(cdp, pageSessionId, action) {
  const scheme = textOf(action.scheme)
  if (scheme !== 'light' && scheme !== 'dark') {
    return { ok: false, detail: `theme 的 scheme 只能是 light / dark，收到 ${JSON.stringify(action.scheme)}` }
  }
  const applied = await evaluate(cdp, pageSessionId, themeScript(scheme))
  if (applied.error) return { ok: false, detail: `切主题失败：${applied.error}` }
  if (applied.value !== true) return { ok: false, detail: '切主题失败（页面里没有 document）' }
  return { ok: true, detail: `theme → ${scheme}` }
}
