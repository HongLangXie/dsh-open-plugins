/**
 * 登录页**长什么样**：一段在页面里跑的探测脚本 + 宿主侧的"这是什么登录页"分类。
 *
 * 为什么要有它：0.15.x 判"这是不是登录页"只有一个判据——**可见的 `input[type=password]`**。
 * 真机上这条判据不够用，也不够早：
 *   - 两步登录（先账号、点下一步才出密码框）→ 前半段被当成"不是登录页"；
 *   - 图形验证码 / 二次验证码 / 扫码 → 一律当成"登录页"然后一路填一路点，最后报"还停在登录页"，
 *     人看不出到底是密码错了还是要过验证码；
 *   - 泛微 OA 这类 SPA 打开后 1~3 秒才画出表单 → 第一眼探到 0 个密码框，于是**自动填充直接放弃**，
 *     等看门狗 15 秒后再来一次才补上（真机现场，2026-12-21）。
 *
 * 所以把它拆成两半，各有各的回归测试：
 *   - `LOGIN_STATE_CODE`（页面那一半）：一次扫完"表单 / 验证码 / 二次验证 / 二维码 / 记住我 / 下一步"，
 *     **跨同源 iframe**（很多 OA 与统一认证把表单放在 frame 里）；
 *   - `classifyLoginState`（宿主那一半，纯函数）：把扫描结果归成五类之一，并说清依据。
 *
 * 三条硬约定：
 *   - 页面脚本**只读**：不填、不点、不改（填与点仍走 `page-scripts.js` 的 `type` / `click`）。
 *   - 脚本里不许引用模块作用域（它会被 `toString()` 丢进页面执行），只能用自己的局部量与参数。
 *   - 选择器**只造"以后还能用"的**：`#id` → `[name="…"]` → `tag[type="…"]`，避免 nth-child 那种
 *     页面一动就失效的写法。
 */

/**
 * 页面里的探测脚本。参数：`{ maxDocs?: number }`。
 *
 * 返回（全部可 JSON 化）：
 * ```
 * { url, title, docs, password:{visible,all,selectors}, username:{visible,selectors},
 *   captcha:{found,signals,inputFilled,selector}, otp:{found,signals,selector},
 *   qr:{found,signals}, remember:[{selector,text,checked}], next:{found,selector,text},
 *   submit:{found,selector,text}, text }
 * ```
 */
export const LOGIN_STATE_CODE = (arg) => {
  const opts = arg || {}
  const MAX_DOCS = Math.max(1, Math.min(20, Number(opts.maxDocs) || 15))
  const MAX_DEPTH = 3

  function vis(el) {
    try {
      if (!el || !el.isConnected) return false
      if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false
      const doc = el.ownerDocument
      const win = doc && doc.defaultView
      const cs = win && win.getComputedStyle ? win.getComputedStyle(el) : null
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false
      return true
    } catch (e) {
      return false
    }
  }

  function selOf(el, fallback) {
    const id = String(el.id || '')
    if (id && /^[A-Za-z][\w:.-]*$/.test(id)) return '#' + id
    const name = String(el.getAttribute('name') || '')
    if (name && /^[\w:.-]+$/.test(name)) return '[name="' + name + '"]'
    const type = String(el.getAttribute('type') || '')
    if (type && /^[\w-]+$/.test(type)) return fallback + '[type="' + type + '"]'
    return fallback
  }

  function docs() {
    const out = [document]
    const walk = function (doc, depth) {
      if (depth > MAX_DEPTH || out.length >= MAX_DOCS) return
      let frames = []
      try {
        frames = doc.querySelectorAll('iframe,frame')
      } catch (e) {
        frames = []
      }
      for (let i = 0; i < frames.length && out.length < MAX_DOCS; i++) {
        let cd = null
        try {
          cd = frames[i].contentDocument
        } catch (e) {
          cd = null
        }
        if (cd && cd.documentElement) {
          out.push(cd)
          walk(cd, depth + 1)
        }
      }
    }
    walk(document, 0)
    return out
  }

  function labelOf(el) {
    try {
      const id = String(el.id || '')
      if (id) {
        const doc = el.ownerDocument
        const label = doc.querySelector('label[for="' + id.replace(/"/g, '\\"') + '"]')
        if (label) return String(label.innerText || label.textContent || '')
      }
      const wrap = el.closest ? el.closest('label') : null
      if (wrap) return String(wrap.innerText || wrap.textContent || '')
    } catch (e) { /* 忽略 */ }
    return ''
  }

  function textOf(el) {
    try {
      return String(
        el.innerText || el.value || el.getAttribute('aria-label')
        || el.getAttribute('title') || el.getAttribute('placeholder') || ''
      ).replace(/\s+/g, ' ').trim()
    } catch (e) {
      return ''
    }
  }

  function attrsOf(el) {
    return [
      el.getAttribute('name') || '', el.id || '', el.getAttribute('placeholder') || '',
      el.getAttribute('autocomplete') || '', String(el.className || ''),
    ].join(' ').toLowerCase()
  }

  const list = docs()
  const pass = { visible: 0, all: 0, selectors: [] }
  const user = { visible: 0, selectors: [] }
  const captcha = { found: false, signals: [], inputFilled: false, selector: '' }
  const otp = { found: false, signals: [], selector: '' }
  const qr = { found: false, signals: [] }
  const remember = []
  let next = { found: false, selector: '', text: '' }
  let submit = { found: false, selector: '', text: '' }
  let bodyText = ''

  const CAPTCHA_RE = /(captcha|vcode|verifycode|checkcode|yzm|验证码|图形验证|人机验证|滑块|拖动)/i
  const OTP_RE = /(one-?time-?code|otp|totp|authcode|two-?factor|2fa|身份验证器|动态码|短信验证码|邮箱验证码|验证码|verification code)/i
  const QR_RE = /(二维码|扫码|qrcode|qr-code|\bqr\b|scan the code|scan qr)/i
  const NEXT_RE = /^(下一步|下一步骤|继续|next|→|›)$/i
  const SUBMIT_RE = /(登录|登入|登陆|sign\s*in|log\s*in|submit|提交|确认登录)/i
  const REMEMBER_RE = /(记住|remember|自动登录|下次自动|保持登录|keep me|stay signed in)/i

  for (let d = 0; d < list.length; d++) {
    const doc = list[d]
    try {
      bodyText += '\n' + String((doc.body && doc.body.innerText) || '')
    } catch (e) { /* 忽略 */ }

    let inputs = []
    try {
      inputs = doc.querySelectorAll('input,textarea')
    } catch (e) {
      inputs = []
    }
    for (let i = 0; i < inputs.length; i++) {
      const el = inputs[i]
      const type = String(el.getAttribute('type') || '').toLowerCase()
      const isPass = type === 'password'
      if (isPass) {
        pass.all += 1
        if (!vis(el)) continue
        pass.visible += 1
        if (pass.selectors.length < 3) pass.selectors.push(selOf(el, 'input'))
        continue
      }
      if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'checkbox' || type === 'radio') continue
      if (!vis(el)) continue
      const attrs = attrsOf(el)
      const tag = String(el.tagName || '').toLowerCase()
      // 验证码输入框：认出它就不再当成"账号框"
      if (CAPTCHA_RE.test(attrs)) {
        captcha.found = true
        if (captcha.signals.length < 4) captcha.signals.push('输入框 ' + selOf(el, tag))
        if (!captcha.selector) captcha.selector = selOf(el, tag)
        if (String(el.value || '').trim().length > 0) captcha.inputFilled = true
        continue
      }
      // 二次验证码输入框
      if (OTP_RE.test(attrs) || String(el.getAttribute('autocomplete') || '').toLowerCase() === 'one-time-code') {
        otp.found = true
        if (otp.signals.length < 4) otp.signals.push('输入框 ' + selOf(el, tag))
        if (!otp.selector) otp.selector = selOf(el, tag)
        continue
      }
      const isAccount = type === 'email' || type === 'tel'
        || /(user|login|account|mail|phone|mobile|工号|账号|用户名)/i.test(attrs)
        || String(el.getAttribute('autocomplete') || '').toLowerCase() === 'username'
        || ((type === '' || type === 'text' || type === 'search') && !/search|搜索|query|keyword/i.test(attrs))
      if (!isAccount) continue
      user.visible += 1
      if (user.selectors.length < 5) user.selectors.push(selOf(el, tag))
    }

    let boxes = []
    try {
      boxes = doc.querySelectorAll('input[type=checkbox]')
    } catch (e) {
      boxes = []
    }
    for (let i = 0; i < boxes.length; i++) {
      const el = boxes[i]
      if (!vis(el)) continue
      const label = (labelOf(el) + ' ' + textOf(el)).trim()
      if (!REMEMBER_RE.test(label)) continue
      if (remember.length >= 4) break
      remember.push({ selector: selOf(el, 'input'), text: label.slice(0, 40), checked: el.checked === true })
    }

    let clickable = []
    try {
      clickable = doc.querySelectorAll('button,a,[role=button],input[type=submit]')
    } catch (e) {
      clickable = []
    }
    for (let i = 0; i < clickable.length; i++) {
      const el = clickable[i]
      if (!vis(el)) continue
      const text = textOf(el).slice(0, 24)
      if (!text) continue
      // 比之前**去掉所有空白**：真站常把按钮写成「登 录」「下一步 」「Sign  in」
      const compact = text.replace(/\s+/g, '')
      if (!next.found && NEXT_RE.test(compact)) {
        next = { found: true, selector: selOf(el, String(el.tagName || '').toLowerCase()), text }
        continue
      }
      if (!submit.found && SUBMIT_RE.test(compact) && compact.length <= 16) {
        const score = /^(登录|登入|登陆|signin|login)$/i.test(compact) ? 2 : 1
        submit = { found: true, selector: selOf(el, String(el.tagName || '').toLowerCase()), text, score }
      }
    }

    // 图片 / 画布 / 元素上的验证码与二维码线索（只在文本没命中时补）
    const scanSel = 'img,canvas,svg,[class*=captcha],[id*=captcha],[class*=qrcode],[id*=qrcode],[class*=qr-]'
    let marks = []
    try {
      marks = doc.querySelectorAll(scanSel)
    } catch (e) {
      marks = []
    }
    for (let i = 0; i < marks.length; i++) {
      const el = marks[i]
      if (!vis(el)) continue
      const attrs = [el.id || '', String(el.className || ''), el.getAttribute('src') || '', el.getAttribute('alt') || ''].join(' ').toLowerCase()
      if (CAPTCHA_RE.test(attrs) && !captcha.found) {
        captcha.found = true
        if (captcha.signals.length < 4) captcha.signals.push('元素 ' + attrs.slice(0, 40))
      }
      // 0.16.0 联调抓到：泛微 OA 的登录页**同时**放着扫码登录块（`e9login-qrcode`）与账号 / 密码表单，
      // 扫码块默认收起、表单才是主路径。只在**页面上没有可见密码框**时才算"这是扫码页"
      // （`classifyLoginState` 里 qr 本来也只会在没密码框时被选中；这里先拦住，免得噪声信号盖过表单）。
      if (QR_RE.test(attrs) && !qr.found && pass.visible === 0) {
        qr.found = true
        if (qr.signals.length < 4) qr.signals.push('元素 ' + attrs.slice(0, 40))
      }
    }
  }

  // 文本线索：验证码 / 二维码 / 二次验证（图形常被 canvas 画出来，没有 src 可查，只能看字）
  if (!captcha.found && /验证码|图形验证|人机验证|滑块/.test(bodyText) && pass.visible > 0) {
    captcha.found = true
    captcha.signals.push('页面文字里提到验证码')
  }
  if (!otp.found && /身份验证器|两步验证|双重验证|verification code|authenticator|短信验证码|邮箱验证码/i.test(bodyText) && pass.visible === 0) {
    otp.found = true
    otp.signals.push('页面文字里提到二次验证')
  }
  if (!qr.found && QR_RE.test(bodyText) && pass.visible === 0) {
    qr.found = true
    qr.signals.push('页面文字里提到扫码 / 二维码')
  }
  // 二次验证页常见"6 位数字"输入框（没有 name / autocomplete 可认的那种）
  if (!otp.found && pass.visible === 0) {
    for (let d = 0; d < list.length && !otp.found; d++) {
      let inputs = []
      try {
        inputs = list[d].querySelectorAll('input')
      } catch (e) {
        inputs = []
      }
      for (let i = 0; i < inputs.length; i++) {
        const el = inputs[i]
        const type = String(el.getAttribute('type') || '').toLowerCase()
        if (type === 'hidden' || type === 'password' || type === 'checkbox' || !vis(el)) continue
        const max = Number(el.getAttribute('maxlength'))
        if ((max >= 4 && max <= 8) && OTP_RE.test(attrsOf(el) + ' ' + bodyText.slice(0, 400))) {
          otp.found = true
          otp.selector = selOf(el, String(el.tagName || '').toLowerCase())
          otp.signals.push('length=' + max + ' 的数字框 ' + otp.selector)
          break
        }
      }
    }
  }

  return {
    url: String(location.href || ''),
    title: String(document.title || ''),
    docs: list.length,
    password: pass,
    username: user,
    captcha,
    otp,
    qr,
    remember,
    next,
    submit,
    text: bodyText.replace(/\s+/g, ' ').trim().slice(0, 600),
  }
}

/** 把探测脚本拼成可直接 `executeJavaScript` 的字符串。 */
export function buildLoginStateCode(args = {}) {
  return '(' + LOGIN_STATE_CODE.toString() + ')(' + JSON.stringify(args ?? {}) + ')'
}

/**
 * 把一次扫描结果归成"这是什么登录页"。**纯函数**（回归测试就测它）。
 *
 * 五种 kind：
 *   - `form`：有密码框（标准单步登录，或已经走到第二步）；
 *   - `captcha`：有密码框 + 验证码（填好之后**不许提交**，等人过验证码）；
 *   - `otp`：没有密码框，但有二次验证码输入框 / 页面在要验证码；
 *   - `qr`：没有密码框，页面在等扫码；
 *   - `username-only`：没有密码框但账号框在（两步登录的第一步，或要人接着点"下一步"）；
 *   - `none`：以上都不是（已登录 / 这个地址不需要登录）。
 *
 * @param {object|null} state `LOGIN_STATE_CODE` 的返回
 * @returns {{kind:string, why:string, needsHuman:string}}
 */
export function classifyLoginState(state) {
  if (!state || typeof state !== 'object') return { kind: 'unknown', why: '没拿到扫描结果', needsHuman: '' }
  const visiblePass = Number(state.password?.visible ?? 0)
  const visibleUser = Number(state.username?.visible ?? 0)
  const captcha = state.captcha?.found === true
  const otp = state.otp?.found === true
  const qr = state.qr?.found === true
  const signals = function (box) {
    const list = Array.isArray(box?.signals) ? box.signals.filter(Boolean) : []
    return list.length > 0 ? `（${list.slice(0, 2).join(' / ')}）` : ''
  }
  if (visiblePass > 0) {
    if (captcha) {
      return {
        kind: 'captcha',
        why: `有 ${visiblePass} 个可见密码框，页面上还有验证码${signals(state.captcha)}`,
        needsHuman: 'captcha',
      }
    }
    return { kind: 'form', why: `有 ${visiblePass} 个可见密码框`, needsHuman: '' }
  }
  if (otp) return { kind: 'otp', why: `没有密码框，但页面在要二次验证码${signals(state.otp)}`, needsHuman: 'otp' }
  if (qr) return { kind: 'qr', why: `没有密码框，页面在等扫码${signals(state.qr)}`, needsHuman: 'qr' }
  if (visibleUser > 0) return { kind: 'username-only', why: `只有账号框、没有密码框（两步登录或还没到填密码那一步）`, needsHuman: 'two-step' }
  return { kind: 'none', why: '页面上没有可见的账号框 / 密码框 / 验证码框', needsHuman: '' }
}

/**
 * 从页面文字里认"上一次提交失败没有"。返回空串表示没认出。
 *
 * 只认**明确的**失败措辞：宁可说"没认出"（由人接手），也不要把"密码错误"说成"验证码错误"。
 *
 * @param {string} text
 * @returns {string}
 */
export function detectLoginError(text) {
  const value = String(text ?? '')
  if (!value) return ''
  const rules = [
    { re: /(验证码|校验码|图形码)[^。；;]{0,12}(错误|不正确|不对|失效|过期)/, say: '验证码不对或已过期' },
    // "账号或密码不正确"要排在"密码不对"前面：否则前半句里的"密码不正确"会先命中，报成"密码不对"——
    // 少了一个"可能账号也错"的信息
    { re: /(账号|用户名|密码)[^。；;]{0,6}(或|和|\/)[^。；;]{0,8}(错误|不正确)/, say: '账号或密码不对' },
    { re: /(密码)[^。；;]{0,12}(错误|不正确|不对|无效)/, say: '密码不对' },
    { re: /(账号|用户名|工号)[^。；;]{0,12}(不存在|错误|不正确)/, say: '账号不对' },
    { re: /incorrect (username|password|login|credentials)/i, say: '账号或密码不对' },
    { re: /invalid (username|password|credentials|login)/i, say: '账号或密码不对' },
    { re: /(too many|次数过多|频繁)/i, say: '尝试次数过多（这个站可能要冷却一会儿）' },
    { re: /(disabled|locked|冻结|锁定|已停用)/i, say: '账号被锁定 / 停用' },
  ]
  for (const rule of rules) {
    if (rule.re.test(value)) return rule.say
  }
  return ''
}
