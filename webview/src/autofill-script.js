/**
 * 「密码本」的**页面那一半**（0.14.0）：在网页里挂一个已保存账户的小面板，点一下把账号与密码一起填进去。
 *
 * 为什么单独一个文件：它会被 `toString()` 之后丢进网页执行（与 `page-scripts.js` 完全同一套做法），
 * 所以函数体**不许引用模块作用域的任何东西**——只能用参数与自己声明的局部量。
 * 这条约束让它天然是一个独立单元；拆出来之后宿主编排（`autofill.js`）也不用跟着它的长度喘气
 * （单文件 600 行硬上限）。
 *
 * 三条不能违反的事：
 *   1. **密码只进输入框**：面板上只渲染账号名；密码关在闭包里，**不放** `window`、DOM 文本、属性、
 *      localStorage / cookie。`window.__dshAutofill` 里只有站点名与计数（页面里任何脚本都读不到密码）。
 *   2. **同一个页面只挂一次**：`window.__dshAutofill` 就是标记，重复注入返回 `already`。
 *   3. **深浅色都看得清**：面板装在 Shadow DOM 里（页面 CSS 进不来、我们的样式也出不去），
 *      `prefers-color-scheme: dark` 另外给一套配色。
 */

/** 页面标记与面板节点的版本（改了页面脚本的形状就 +1，旧注入会被当成"不是这一版"重挂）。 */
export const AUTOFILL_MARKER_VERSION = 1

/** 0.14.1「登录成功后是否保存账号密码」那张卡片的版本（与面板各自独立计数）。 */
export const SAVE_PROMPT_VERSION = 1

/**
 * 保存提示卡片的 CSS（浅色 + 深色两套，与面板同一套做法：`all:initial` 在宿主元素上挡住页面样式）。
 *
 * 卡片本身**只显示账号**，密码一律是字面的 `••••••`：宿主把密码发给页面脚本的唯一场合是
 * "填进登录表单"，这里连发都不发（卡片要的是一个"有密码"的暗示，不是密码本身）。
 */
const PROMPT_CSS = [
  '.card{pointer-events:auto;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;',
  'background:#ffffff;color:#1f2328;border:1px solid rgba(0,0,0,.14);border-radius:12px;',
  'box-shadow:0 10px 28px rgba(0,0,0,.26);padding:12px 14px;min-width:268px;max-width:388px}',
  '.title{font-weight:600;font-size:13px;margin:0 0 7px;line-height:1.45}',
  '.acct{display:flex;align-items:center;gap:10px;font-size:12px;color:#5b6472;margin:0 0 11px;',
  'white-space:nowrap;overflow:hidden}',
  '.user{font-weight:600;color:#1f2328;overflow:hidden;text-overflow:ellipsis}',
  '.dots{letter-spacing:.14em;color:#5b6472}',
  '.btns{display:flex;gap:8px;justify-content:flex-end}',
  'button{font:inherit;font-size:12px;border-radius:8px;padding:6px 14px;cursor:pointer;border:1px solid transparent}',
  '.save{background:#4f46e5;color:#ffffff;border-color:#4f46e5}',
  '.no{background:transparent;color:#5b6472;border-color:rgba(0,0,0,.18)}',
  '@media (prefers-color-scheme: dark){',
  '.card{background:#1f1f22;color:#e8e8ea;border-color:rgba(255,255,255,.16);box-shadow:0 10px 28px rgba(0,0,0,.6)}',
  '.acct{color:#a1a1aa}.user{color:#e8e8ea}.dots{color:#a1a1aa}',
  '.no{color:#c4c4cc;border-color:rgba(255,255,255,.22)}}',
].join('')

/** 面板的 CSS（浅色一套 + 深色一套；`all:initial` 在宿主元素上挡住页面的全局样式）。 */
const PANEL_CSS = [
  '.wrap{font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;',
  'background:#ffffff;color:#1f2328;border:1px solid rgba(0,0,0,.14);border-radius:10px;',
  'box-shadow:0 8px 24px rgba(0,0,0,.28);padding:4px;min-width:200px;max-width:360px;overflow:hidden}',
  '.head{font-size:11px;color:#6b7280;padding:4px 8px 2px;letter-spacing:.02em}',
  '.row{display:flex;align-items:center;gap:8px;padding:8px;border-radius:8px;cursor:pointer;outline:none}',
  '.row:hover,.row:focus{background:#eef2ff}',
  '.avatar{width:22px;height:22px;border-radius:50%;background:#4f46e5;color:#fff;display:flex;',
  'align-items:center;justify-content:center;font-size:12px;font-weight:600;flex:0 0 auto}',
  '.user{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.meta{font-size:11px;color:#6b7280;margin-left:auto;flex:0 0 auto}',
  '@media (prefers-color-scheme: dark){',
  '.wrap{background:#1f1f22;color:#e8e8ea;border-color:rgba(255,255,255,.16);box-shadow:0 8px 24px rgba(0,0,0,.6)}',
  '.head{color:#a1a1aa}.meta{color:#a1a1aa}.row:hover,.row:focus{background:#2f2f35}}',
].join('')

/**
 * 注入面板 + 按需自动填充，返回一份**只有元信息**的结论（绝不回密码）。
 *
 * @param {{rows:Array<{username:string,password:string,site:string}>, fill:boolean, version:number, site:string}} arg
 * @returns {{ok:boolean, already?:boolean, reason?:string, rows?:number, filled?:boolean, hasUser?:boolean}}
 */
export function injectAutofill(arg) {
  try {
    const VERSION = Number(arg && arg.version) || 1
    const HOST_ID = 'dsh-autofill'
    const CSS = String((arg && arg.css) || '')
    const rows = Array.isArray(arg && arg.rows) ? arg.rows : []
    const mark = window.__dshAutofill
    if (mark && mark.version === VERSION) {
      return {
        ok: true,
        already: true,
        version: VERSION,
        rows: Number(mark.rows) || 0,
        filled: mark.filled === true,
        hasPanel: document.getElementById(HOST_ID) !== null,
      }
    }
    if (rows.length === 0) return { ok: false, already: false, reason: 'no-candidate' }

    function visible(el) {
      try { return !!el && el.getClientRects().length > 0 } catch (e) { return false }
    }

    // 是不是登录页：只认"看得见的密码框"这一个证据（与 login / session-resume 同一口径）
    const passwords = []
    const allPasswords = document.querySelectorAll('input[type=password]')
    for (let i = 0; i < allPasswords.length; i++) {
      if (visible(allPasswords[i])) passwords.push(allPasswords[i])
    }
    if (passwords.length === 0) return { ok: false, already: false, reason: 'no-password-field' }
    const passEl = passwords[0]

    /** 账号框：先在同表单里按常见命名找，再退到"文档顺序里密码框之前最近的可见文本框"。 */
    function findUserField() {
      const sels = [
        'input[name*="user" i]', 'input[name*="account" i]', 'input[name*="login" i]', 'input[name*="mail" i]',
        'input[id*="user" i]', 'input[id*="account" i]', 'input[id*="login" i]',
        'input[type="email"]', 'input[type="text"]', 'input:not([type])',
      ]
      const skip = ['password', 'hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'image']
      const scope = passEl.form || document
      for (let s = 0; s < sels.length; s++) {
        let list = null
        try { list = scope.querySelectorAll(sels[s]) } catch (e) { list = null }
        if (!list) continue
        for (let i = 0; i < list.length; i++) {
          const el = list[i]
          if (el === passEl || !visible(el) || el.disabled) continue
          if (skip.indexOf(String(el.type || 'text').toLowerCase()) >= 0) continue
          return el
        }
      }
      const every = document.querySelectorAll('input')
      let last = null
      for (let i = 0; i < every.length; i++) {
        const el = every[i]
        if (el === passEl) break
        if (!visible(el) || el.disabled) continue
        const type = String(el.type || 'text').toLowerCase()
        if (['text', 'email', 'tel', 'search', 'number', ''].indexOf(type) >= 0) last = el
      }
      return last
    }

    const userEl = findUserField()

    /** 写值：走原型 setter（React 自己接管 value 时才收得到），再派发 input / change。 */
    function setValue(el, value) {
      if (!el) return false
      try {
        const proto = String(el.tagName || '').toUpperCase() === 'TEXTAREA'
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype
        const desc = Object.getOwnPropertyDescriptor(proto, 'value')
        if (desc && typeof desc.set === 'function') desc.set.call(el, value)
        else el.value = value
      } catch (e) {
        try { el.value = value } catch (e2) { return false }
      }
      try { el.dispatchEvent(new Event('input', { bubbles: true })) } catch (e) { /* 忽略 */ }
      try { el.dispatchEvent(new Event('change', { bubbles: true })) } catch (e) { /* 忽略 */ }
      return true
    }

    // ---- 面板：宿主 div + Shadow DOM；定位用 fixed（拿的是输入框的视口坐标）
    const host = document.createElement('div')
    host.id = HOST_ID
    host.setAttribute('data-dsh-autofill', String(VERSION))
    host.style.cssText = 'all:initial;position:fixed;left:0;top:0;z-index:2147483600;display:none;'
    let root = host
    try { root = host.attachShadow({ mode: 'open' }) } catch (e) { root = host }

    const esc = function (text) {
      return String(text == null ? '' : text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    }
    const items = rows.map(function (row, index) {
      const user = String(row && row.username ? row.username : '')
      const site = String(row && row.site ? row.site : '')
      return '<div class="row" role="option" tabindex="0" data-dsh-autofill-row="' + index + '">'
        + '<span class="avatar">' + esc((user || '·').slice(0, 1).toUpperCase()) + '</span>'
        + '<span class="user" title="' + esc(user) + '">' + esc(user) + '</span>'
        + (site ? '<span class="meta">' + esc(site) + '</span>' : '')
        + '</div>'
    }).join('')
    root.innerHTML = '<style>' + CSS + '</style><div class="wrap" role="listbox" aria-label="已保存的账户">'
      + '<div class="head">已保存的账户</div>' + items + '</div>'
    const wrap = root.querySelector ? root.querySelector('.wrap') : null
    const rowEls = wrap ? wrap.querySelectorAll('[data-dsh-autofill-row]') : []

    let panelOpen = false
    function place() {
      if (!visible(passEl)) return false
      const rect = passEl.getBoundingClientRect()
      host.style.display = 'block'
      const width = Math.max(200, Math.min(360, Math.round(rect.width) || 240))
      host.style.width = width + 'px'
      const height = Math.max(56, Math.round(host.getBoundingClientRect().height || 0))
      let top = rect.bottom + 6
      if (top + height > window.innerHeight && rect.top > height + 10) top = Math.max(6, rect.top - height - 6)
      let left = rect.left
      if (left + width > window.innerWidth - 8) left = Math.max(8, window.innerWidth - width - 8)
      if (left < 8) left = 8
      host.style.left = Math.round(left) + 'px'
      host.style.top = Math.round(top) + 'px'
      panelOpen = true
      return true
    }
    function hide() {
      panelOpen = false
      host.style.display = 'none'
    }
    function show() {
      if (!rows.length) return
      place()
    }

    /** 点一行：账号与密码**同时**写进两个输入框（不提交）。 */
    function applyRow(index) {
      const row = rows[index]
      if (!row) return false
      const filledUser = userEl ? setValue(userEl, String(row.username || '')) : false
      const filledPass = setValue(passEl, String(row.password || ''))
      if (window.__dshAutofill) window.__dshAutofill.filled = filledUser && filledPass
      hide()
      return filledUser && filledPass
    }

    for (let i = 0; i < rowEls.length; i++) {
      const el = rowEls[i]
      const index = Number(el.getAttribute('data-dsh-autofill-row'))
      // mousedown 先 preventDefault：否则点面板会把输入框的焦点抢走，有的页面在 blur 时清空表单
      el.addEventListener('mousedown', function (event) { event.preventDefault() })
      el.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); applyRow(index) })
      el.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); applyRow(index) }
      })
    }

    const anchors = []
    if (userEl) anchors.push(userEl)
    if (passEl) anchors.push(passEl)
    for (let i = 0; i < anchors.length; i++) {
      anchors[i].addEventListener('focus', show, true)
      anchors[i].addEventListener('click', show, true)
    }
    // 点面板外面关掉：Shadow DOM 会把内部点击的 target 重定向成 host，所以判 `target === host` + contains 就够
    document.addEventListener('mousedown', function (event) {
      if (!panelOpen) return
      const target = event.target
      if (target === host) return
      if (target && typeof host.contains === 'function' && host.contains(target)) return
      hide()
    }, true)
    document.addEventListener('keydown', function (event) {
      if (panelOpen && (event.key === 'Escape' || event.key === 'Esc')) hide()
    }, true)
    window.addEventListener('scroll', function () { if (panelOpen) place() }, true)
    window.addEventListener('resize', function () { if (panelOpen) place() }, true)

    // 标记只放元信息：**绝不放密码**（放进去就等于让页面里任何一个脚本都能读到它）
    window.__dshAutofill = {
      version: VERSION,
      site: String(arg && arg.site ? arg.site : ''),
      rows: rows.length,
      filled: false,
      at: new Date().toISOString(),
    }
    document.documentElement.appendChild(host)

    const filled = arg && arg.fill === true ? applyRow(0) : false
    window.__dshAutofill.filled = filled
    return { ok: true, already: false, version: VERSION, rows: rows.length, filled, hasUser: userEl !== null }
  } catch (error) {
    return { ok: false, already: false, reason: 'inject-error', message: String((error && error.message) || error) }
  }
}

/**
 * 拼一条可直接下发的 `eval` 代码。
 *
 * **为什么把 CSS 当参数传**：`injectAutofill` 一旦 `toString()` 就碰不到模块作用域，
 * 面板样式留在本文件里（好改），执行时从参数进去。
 */
export function buildAutofillCode(arg) {
  const payload = { version: AUTOFILL_MARKER_VERSION, css: PANEL_CSS, ...(arg ?? {}) }
  return '(' + injectAutofill.toString() + ')(' + JSON.stringify(payload) + ')'
}

// ---------------------------------------------------------------- 0.14.1 记住输入值 / 保存提示
//
// 这三段同样是"`toString()` 之后丢进网页执行"，**不许引用模块作用域**。

/**
 * 读两个输入框**现在的值**，交给宿主放进内存（`credential-prompt.js`）。
 *
 * 为什么要这一步：登录成功后要询问是否保存账号密码——而刚输入的值只有页面知道。
 * 宿主每轮登录页 tick 读一次，放在内存里 20 分钟；登录成功那一刻就用它来问。
 *
 * **三条硬约束**：
 *   1. 返回值里**有密码**（宿主需要它才能存），所以宿主那边拿到之后只许放内存、不许进日志 / 文件；
 *      宿主回话失败时也绝不能把这个包原样回显（见 `credential-prompt.js` 的 `scrub`）。
 *   2. 只读"看得见的密码框 + 同表单里的账号框"，与 `injectAutofill` **同一套定位口径**
 *      （两处各写一套迟早分叉，所以定位规则在这里逐字重复一次——页面脚本碰不到模块作用域）。
 *   3. 什么都不碰：不写值、不聚焦、不派发事件。
 *
 * @param {{}} arg 占位（保持"一个参数"的信封形状，与其它页面脚本一致）
 * @returns {{ok:boolean, url?:string, hasUser?:boolean, userLength?:number, passLength?:number, user?:string, pass?:string, reason?:string}}
 */
export function readTypedCredentials(arg) {
  try {
    function visible(el) {
      try { return !!el && el.getClientRects().length > 0 } catch (e) { return false }
    }
    // 只要有可见密码框就说明"还没有登录态"，这一页的值才值得记
    const allPasswords = document.querySelectorAll('input[type=password]')
    const passwords = []
    for (let i = 0; i < allPasswords.length; i++) {
      if (visible(allPasswords[i]) && allPasswords[i].disabled !== true) passwords.push(allPasswords[i])
    }
    if (passwords.length === 0) return { ok: false, reason: 'no-password-field', url: String(location.href || '') }
    const passEl = passwords[0]

    function findUserField() {
      const sels = [
        'input[name*="user" i]', 'input[name*="account" i]', 'input[name*="login" i]', 'input[name*="mail" i]',
        'input[id*="user" i]', 'input[id*="account" i]', 'input[id*="login" i]',
        'input[type="email"]', 'input[type="text"]', 'input:not([type])',
      ]
      const skip = ['password', 'hidden', 'submit', 'button', 'checkbox', 'radio', 'file', 'image']
      const scope = passEl.form || document
      for (let s = 0; s < sels.length; s++) {
        let list = null
        try { list = scope.querySelectorAll(sels[s]) } catch (e) { list = null }
        if (!list) continue
        for (let i = 0; i < list.length; i++) {
          const el = list[i]
          if (el === passEl || !visible(el) || el.disabled) continue
          if (skip.indexOf(String(el.type || 'text').toLowerCase()) >= 0) continue
          return el
        }
      }
      const every = document.querySelectorAll('input')
      let last = null
      for (let i = 0; i < every.length; i++) {
        const el = every[i]
        if (el === passEl) break
        if (!visible(el) || el.disabled) continue
        const type = String(el.type || 'text').toLowerCase()
        if (['text', 'email', 'tel', 'search', 'number', ''].indexOf(type) >= 0) last = el
      }
      return last
    }

    const userEl = findUserField()
    const user = userEl ? String(userEl.value == null ? '' : userEl.value) : ''
    const pass = String(passEl.value == null ? '' : passEl.value)
    return {
      ok: true,
      url: String(location.href || ''),
      user,
      pass,
      hasUser: userEl !== null,
      userLength: user.length,
      passLength: pass.length,
    }
  } catch (error) {
    return { ok: false, reason: 'read-error', message: String((error && error.message) || error) }
  }
}

/**
 * 注入「保存这个站的账号密码？」卡片（0.14.1）。
 *
 * 形状（询问一次、两个选项）：居中偏上的固定小卡片，标题 `保存「<站点>」的账号密码？`，
 * 下面一行账号 + 字面的 `••••••`，右下两个按钮 `保存` / `不用`。
 *
 * 点了按钮只做三件事——写 `window.__dshAutofill.saveAnswer = {choice, at}`、收起卡片、
 * 记进 `window.__dshAutofill.asked`（同一页面重复注入不许再弹）。**真正的保存由宿主做**
 * （`credential-prompt.js` 下一轮 tick 回收答案，再调 `writeSitePassword`）：
 * 页面脚本永远拿不到 `credentials` 服务，这样密码在页面里连"要不要存"都掺不上手。
 *
 * **密码不进这一页**：调用方只传账号（`user`），卡片上密码是常量 `••••••`。
 *
 * @param {{site:string, user:string, version:number, css:string}} arg
 * @returns {{ok:boolean, already?:boolean, reason?:string, site?:string}}
 */
export function promptSave(arg) {
  try {
    const VERSION = Number(arg && arg.version) || 1
    const HOST_ID = 'dsh-autofill-save'
    const CSS = String((arg && arg.css) || '')
    const site = String((arg && arg.site) || '')
    const user = String((arg && arg.user) || '')
    if (!site) return { ok: false, reason: 'no-site' }
    // 文档还在装载（马上会被替换）：这时候插进去等于插进一个将要销毁的文档，卡片"弹了又没了"。
    // 让宿主下一轮再问（**不记"问过"**，否则这一站本进程就再也问不到了）。
    if (document.readyState === 'loading') return { ok: false, reason: 'document-loading', site }

    // 同一页面只弹一次：问过就不再问（哪怕宿主又调一次——这正是"只弹一次"的实现点）
    const mark = window.__dshAutofill || (window.__dshAutofill = {})
    if (mark.asked === true || mark.saveAnswer) return { ok: true, already: true, site }
    if (document.getElementById(HOST_ID) !== null) return { ok: true, already: true, site }

    const host = document.createElement('div')
    host.id = HOST_ID
    host.setAttribute('data-dsh-autofill-prompt', String(VERSION))
    // 居中偏上：`left:50%` + `translateX(-50%)`；`pointer-events:none` 落在宿主上，
    // 卡片自己再打开 `pointer-events:auto`——这样卡片周围那块"看不见的固定层"不会挡住页面点击
    host.style.cssText = 'all:initial;position:fixed;left:50%;top:16px;transform:translateX(-50%);'
      + 'z-index:2147483601;pointer-events:none;'
    let root = host
    try { root = host.attachShadow({ mode: 'open' }) } catch (e) { root = host }

    const esc = function (text) {
      return String(text == null ? '' : text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    }
    root.innerHTML = '<style>' + CSS + '</style>'
      + '<div class="card" role="dialog" aria-label="保存账号密码">'
      + '<div class="title">保存「' + esc(site) + '」的账号密码？</div>'
      + '<div class="acct"><span class="user" title="' + esc(user) + '">' + esc(user || '(未填账号)') + '</span>'
      + '<span class="dots" aria-label="密码已隐藏">••••••</span></div>'
      + '<div class="btns"><button type="button" class="no" data-dsh-autofill-answer="skip">不用</button>'
      + '<button type="button" class="save" data-dsh-autofill-answer="save">保存</button></div>'
      + '</div>'

    /** 收起卡片（幂等）。 */
    function close() {
      try {
        if (host.parentNode) host.parentNode.removeChild(host)
      } catch (e) { /* 忽略 */ }
    }

    /** 把答案写进标记里（宿主下一轮 tick 取走）。**只写 choice / at，不写任何凭据**。 */
    function answer(choice) {
      const state = window.__dshAutofill || (window.__dshAutofill = {})
      if (state.asked !== true) {
        state.asked = true
        state.askedSite = site
      }
      if (!state.saveAnswer) state.saveAnswer = { choice, at: new Date().toISOString() }
      close()
      return state.saveAnswer
    }

    const buttons = root.querySelector ? root.querySelectorAll('[data-dsh-autofill-answer]') : []
    for (let i = 0; i < buttons.length; i++) {
      (function (el) {
        const choice = el.getAttribute('data-dsh-autofill-answer')
        // mousedown 先 preventDefault：点卡片不该把页面输入框的焦点抢走（有的页面在 blur 时清表单）
        el.addEventListener('mousedown', function (event) { event.preventDefault() })
        el.addEventListener('click', function (event) {
          event.preventDefault()
          event.stopPropagation()
          answer(choice === 'save' ? 'save' : 'skip')
        })
      })(buttons[i])
    }

    mark.version = Number(mark.version) || VERSION
    mark.asked = true
    mark.askedSite = site
    mark.askedAt = new Date().toISOString()
    document.documentElement.appendChild(host)
    return { ok: true, already: false, site, version: VERSION }
  } catch (error) {
    return { ok: false, reason: 'prompt-error', message: String((error && error.message) || error) }
  }
}

/** 拼 `promptSave` 的 `eval` 代码（CSS 从参数进去，理由与 `buildAutofillCode` 相同）。 */
export function buildPromptCode(arg) {
  const payload = { version: SAVE_PROMPT_VERSION, css: PROMPT_CSS, ...(arg ?? {}) }
  return '(' + promptSave.toString() + ')(' + JSON.stringify(payload) + ')'
}

/** 拼 `readTypedCredentials` 的 `eval` 代码。 */
export function buildReadTypedCode(arg) {
  return '(' + readTypedCredentials.toString() + ')(' + JSON.stringify(arg ?? {}) + ')'
}

/**
 * 取走页面上的答案（`saveAnswer`），**取完就删**（宿主回收一次就够，不留下第二现场）。
 *
 * 顺带把"这张卡片还在不在"报回来：宿主据此判断"用户还没点"，别在没点的时候反复问。
 *
 * @returns {{ok:boolean, answer?:{choice:string, at:string}|null, cardPresent?:boolean}}
 */
export function takeSaveAnswer() {
  try {
    const mark = window.__dshAutofill
    const cardPresent = document.getElementById('dsh-autofill-save') !== null
    if (!mark || !mark.saveAnswer) return { ok: true, answer: null, cardPresent }
    const raw = mark.saveAnswer
    const choice = String((raw && raw.choice) || '')
    const at = String((raw && raw.at) || '')
    mark.saveAnswer = null
    return { ok: true, answer: { choice, at }, cardPresent }
  } catch (error) {
    return { ok: false, reason: 'take-error', message: String((error && error.message) || error) }
  }
}

/** 拼 `takeSaveAnswer` 的 `eval` 代码。 */
export function buildTakeAnswerCode() {
  return '(' + takeSaveAnswer.toString() + ')()'
}
