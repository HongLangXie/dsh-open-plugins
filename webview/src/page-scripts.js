/**
 * 页面脚本：在 guest 页面里跑的五段代码（`text` / `snapshot` / `click` / `type` / `press`）。
 *
 * 为什么放在**宿主**这一半：这些脚本是"页面语义"（什么算可交互元素、怎么让 React 认字符、
 * 回车怎么提交），与 `src/commands.js` 的契约一一对应，必须一起改。放这里，页面语义只有一份；
 * 客户端半边只剩下"外壳 + 把这个字符串丢进 executeJavaScript"，也就不会跟着契约漂移。
 * （客户端半边按平台契约只能是**一个文件**——`dsh.client` 没有多入口字段——单文件塞不下
 * 外壳 + 10 条命令，所以按"超了就拆文件"把页面语义拆到这里。）
 *
 * 下发方式：`(fn.toString())(JSON.stringify(args))` 随命令一起走（信封字段 `script`）。
 * 因此这些函数里**不许引用模块作用域**，只能用参数和自己声明的局部量；
 * 它们运行在网页里，碰不到宿主的任何变量。
 *
 * 关于"等渲染"（2026-11-03 真机缺陷）：SPA 在 `did-finish-load` 之后才渲染首屏，
 * 那一刻 `document.body.innerText` 还是空串、可交互元素还是 0。此时直接读，
 * 报出来的就是"正文共 0 字符"这种**看起来像页面真的空**的假象（现场：泛微 OA 1021）。
 * 所以 `text` / `snapshot` 自带一段**有界**的短轮询：最多约 5 秒，等正文出现就立刻继续；
 * 等不到就**如实返回空**，只加一个 `waitedMs` 说明等过多久——空不是错误，空就是空。
 * 轮询走 Promise + setTimeout（**没有同步 sleep**）：等待期间页面主线程照常跑渲染，
 * 否则等的是自己把渲染卡死的 5 秒。客户端侧是 `await executeJavaScript(...)`，
 * 所以脚本返回 Promise 时它会真的等到结果。
 *
 * 关于同源 iframe（0.16.0）：很多 OA / 统一认证 / 银行把登录表单放在 `iframe` 里，
 * 只扫顶层等于"页面上什么都没有"。所以 `snapshot` / `click` / `type` 都**跨同源 iframe**
 * （深度 ≤3、最多 12 个文档）。跨域的那一层读不到 `contentDocument`，忽略即可——
 * 跨域表单本来也不许脚本操作，只能靠人。
 */

/**
 * 列出"可以操作的文档"：[顶层, 各同源 iframe …]。
 * 放在每个脚本里各写一份（页面脚本不许引用模块作用域），所以刻意写得短。
 */
function docsSource() {
  return 'function docs(){var out=[document];'
    + 'var walk=function(d,dep){if(dep>3||out.length>=12)return;var fs=[];try{fs=d.querySelectorAll("iframe,frame")}catch(e){fs=[]};'
    + 'for(var i=0;i<fs.length&&out.length<12;i++){var cd=null;try{cd=fs[i].contentDocument}catch(e){cd=null};'
    + 'if(cd&&cd.documentElement){out.push(cd);walk(cd,dep+1)}}};walk(document,0);return out}'
}

/**
 * 按 `ref` / `selector` 找元素：先顶层，再同源 iframe。
 * `ref` 带 `f{k}` 前缀时**只去第 k 个文档找**（避免两层里出现同名 ref 时点错）。
 */
function findSource() {
  return 'function find(sel,ref){var list=docs();var i,j;'
    + 'if(ref){var attr="[data-dsh-ref=\\""+ref+"\\"]";var m=/^f(\\d+)e\\d+$/.exec(ref);'
    + 'if(m){var doc=list[Number(m[1])];if(!doc)return null;try{return doc.querySelector(attr)}catch(e){return null}}'
    + 'for(i=0;i<list.length;i++){try{var el=list[i].querySelector(attr);if(el)return el}catch(e){}}}'
    + 'for(j=0;j<list.length;j++){try{var hit=list[j].querySelector(sel);if(hit)return hit}catch(e){}}'
    + 'return null}'
}

/** 拼一段"在页面里跑"的代码：`docs()` + `find()` + 这段主体。 */
function wrap(body) {
  return '(function(){' + docsSource() + findSource() + body + '})()'
}

export const PAGE_SCRIPTS = Object.freeze({
  /** `document.body.innerText` 切片；`total` / `truncated` 让调用方知道后面还有没有。 */
  text: async (arg) => {
    const WAIT_MS = 5000
    const STEP_MS = 200
    /** 正文是否还是空（`document.body` 本身也可能还没建出来）。 */
    function blank() {
      return !(document.body && String(document.body.innerText || '').trim().length > 0)
    }
    // 有界等待：一开始就非空则一次都不等。判据用**真实时间**而不是次数——
    // 浏览器会把定时器合并/推迟（实测 50ms 的 setTimeout 落地 238ms），按次数算会等成 10 秒以上，
    // 而 value 里的 waitedMs 会是假的。这样 waitedMs 是实际等过的毫秒数。
    const began = Date.now()
    while (Date.now() - began < WAIT_MS && blank()) {
      await new Promise(function (resolve) { setTimeout(resolve, STEP_MS) })
    }
    const waitedMs = Date.now() - began
    const full = document.body ? (document.body.innerText || '') : ''
    const total = full.length
    const offset = Math.max(0, Math.min(Number(arg.offset) || 0, total))
    const text = full.slice(offset, offset + Math.max(0, Number(arg.limit) || 0))
    return { text, offset, total, truncated: offset + text.length < total, waitedMs }
  },

  /**
   * 扫描可交互元素，打上 `data-dsh-ref="eN"` 并编号；**每次重排**，旧 ref 立即失效。
   *
   * 0.16.0 起**跨同源 iframe**：顶层用 `eN`，第 k 个文档用 `f{k}eN`（k 从 1 起，0 是顶层）。
   * 前缀只是为了"点回同一个元素"，`click` / `type` 会按前缀去对应文档里找；
   * 每一条多带一个 `frame` 字段，排障时"这个按钮在哪一层"是第一条线索。
   */
  snapshot: async () => {
    const SEL = 'a,button,input,textarea,select,[role=button],[onclick]'
    /** 扫一遍：元素为 0 且正文也为空时，调用方会等一轮再扫（见下面的等待）。 */
    function scan() {
      const list = docs()
      for (const doc of list) {
        try { doc.querySelectorAll('[data-dsh-ref]').forEach(function (el) { el.removeAttribute('data-dsh-ref') }) } catch (e) { /* 忽略 */ }
      }
      const items = []
      for (let d = 0; d < list.length; d++) {
        const prefix = d === 0 ? 'e' : ('f' + d + 'e')
        let found = []
        try { found = list[d].querySelectorAll(SEL) } catch (e) { found = [] }
        for (const el of found) {
          if (items.length >= 400) break
          if (!el.isConnected) continue
          const ref = prefix + (items.length + 1)
          el.setAttribute('data-dsh-ref', ref)
          const tag = el.tagName.toLowerCase()
          const name = String(el.getAttribute('aria-label') || el.innerText || el.value
            || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '')
            .replace(/\s+/g, ' ').trim().slice(0, 120)
          items.push({
            ref,
            tag,
            frame: d === 0 ? '' : ('#' + d),
            role: el.getAttribute('role') || '',
            name,
            href: tag === 'a' ? (el.getAttribute('href') || '') : '',
            disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'),
          })
        }
      }
      return items
    }
    function blank() {
      return !(document.body && String(document.body.innerText || '').trim().length > 0)
    }
    const WAIT_MS = 5000
    const STEP_MS = 200
    let items = scan()
    let waitedMs = 0
    // 与 `text` 同一套规则：什么都没扫到 + 正文也空 = 多半还没渲染，等一轮再扫（有界，按真实时间）
    if (items.length === 0 && blank()) {
      const began = Date.now()
      while (Date.now() - began < WAIT_MS && blank()) {
        await new Promise(function (resolve) { setTimeout(resolve, STEP_MS) })
      }
      waitedMs = Date.now() - began
      if (waitedMs > 0) items = scan()
    }
    return { items, count: items.length, waitedMs }
  },

  /** 找元素 → 滚进视野 → 聚焦 → `.click()`（真实 click 事件，框架的监听器照常触发）。 */
  click: (arg) => {
    const sel = arg.ref ? '' : (arg.selector || '')
    const el = find(sel, arg.ref || '')
    if (!el) {
      return {
        ok: false,
        ref: arg.ref || '',
        matched: '',
        reason: '页面上没有匹配的元素：' + (arg.ref || sel || '（没给 ref / selector）') + '（顶层与同源 iframe 都找过了）',
      }
    }
    el.scrollIntoView({ block: 'center', inline: 'center' })
    try { el.focus({ preventScroll: true }) } catch (e) { /* 有些元素不能聚焦 */ }
    el.click()
    return { ok: true, ref: arg.ref || (el.getAttribute('data-dsh-ref') || ''), matched: arg.ref || sel, reason: '' }
  },

  /** 填值：走原型 setter（React 自己接管 value 时才收得到）+ 派发 input/change；`submit` 时回车。 */
  type: (arg) => {
    const sel = arg.ref ? '' : (arg.selector || '')
    const el = find(sel, arg.ref || '')
    if (!el) {
      return {
        ok: false,
        ref: arg.ref || '',
        matched: '',
        reason: '页面上没有匹配的元素：' + (arg.ref || sel || '（没给 ref / selector）') + '（顶层与同源 iframe 都找过了）',
      }
    }
    const text = arg.text === undefined || arg.text === null ? '' : String(arg.text)
    el.scrollIntoView({ block: 'center' })
    try { el.focus() } catch (e) { /* 忽略 */ }
    const tag = el.tagName.toLowerCase()
    try {
      if (tag === 'input' || tag === 'textarea') {
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text)
      } else if (el.isContentEditable) {
        el.textContent = text
      } else {
        el.value = text
      }
    } catch (e) {
      el.value = text
    }
    function fire(kind) {
      try { el.dispatchEvent(new InputEvent(kind, { bubbles: true, data: text, inputType: 'insertText' })) }
      catch (e) { el.dispatchEvent(new Event(kind, { bubbles: true })) }
    }
    fire('input')
    fire('change')
    if (arg.submit) {
      const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true }
      const notCancelled = el.dispatchEvent(new KeyboardEvent('keydown', init))
      el.dispatchEvent(new KeyboardEvent('keyup', init))
      // 合成按键不会触发浏览器的默认提交；普通表单要自己补一刀（框架的 onSubmit 已拦掉时不会重复）
      if (notCancelled && el.form && typeof el.form.requestSubmit === 'function') {
        try { el.form.requestSubmit() } catch (e) { /* 表单校验没过就算了 */ }
      }
    }
    return { ok: true, ref: arg.ref || (el.getAttribute('data-dsh-ref') || ''), matched: arg.ref || sel, reason: '' }
  },

  /** 在焦点元素上派发 keydown/keypress/keyup（带 keyCode，老式页面才认）。 */
  press: (arg) => {
    const KEYS = {
      Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Space: 32,
      ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
    }
    const raw = String(arg.key === undefined || arg.key === null ? '' : arg.key)
    const name = KEYS[raw] ? raw : (raw.charAt(0).toUpperCase() + raw.slice(1))
    const code = KEYS[name] || (name === 'Space' ? 32 : name.toUpperCase().charCodeAt(0))
    const el = document.activeElement || document.body
    const init = { key: name === 'Space' ? ' ' : name, code: name, keyCode: code, which: code, bubbles: true, cancelable: true, composed: true }
    el.dispatchEvent(new KeyboardEvent('keydown', init))
    if (code >= 32) el.dispatchEvent(new KeyboardEvent('keypress', Object.assign({}, init, { charCode: code })))
    el.dispatchEvent(new KeyboardEvent('keyup', init))
    return { ok: true, key: name }
  },
})

/**
 * 拼一条可直接 `executeJavaScript` 的脚本；`open` / `state` / `eval` 没有脚本，返回 null。
 *
 * `click` / `type` 需要 `docs()` + `find()`（跨同源 iframe），所以用 `wrap()` 把两段前置函数
 * 拼在同一层作用域里；`text` / `snapshot` / `press` 各自是自足的，原样 stringify 即可。
 */
export function buildPageScript(cmd, args) {
  const fn = PAGE_SCRIPTS[cmd]
  if (typeof fn !== 'function') return null
  const src = fn.toString()
  // `click` / `type` 要用 `docs()` + `find()`：把函数包进一个 IIFE，两个前置函数在**外层作用域**里，
  // 被调用的箭头函数通过作用域链直接看到它们——不需要改函数体，也就不会跟另一份实现漂移。
  if (cmd === 'click' || cmd === 'type') {
    return '(function(){' + docsSource() + findSource()
      + 'return (' + src + ')(' + JSON.stringify(args ?? {}) + ')})()'
  }
  return '(' + src + ')(' + JSON.stringify(args ?? {}) + ')'
}
