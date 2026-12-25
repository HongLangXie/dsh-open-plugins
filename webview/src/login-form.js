/**
 * 登录页的**定位**部分：怎么从"人写的提示"和"页面里有什么"找出账号框 / 密码框 / 登录按钮。
 *
 * 为什么单独一个文件：`login.js` 光"编排 + 判成败"就已经 600 行贴顶（单文件硬上限），
 * 而这一块是**纯定位逻辑**（不碰命令通道、不碰凭据），拆开之后两边都能单独看懂：
 *   - 本文件回答"往哪儿填、点哪个"；
 *   - `login.js` 回答"按什么顺序做、算不算成功"。
 *
 * 定位永远**先信人写的、再信页面**：webvault 的 `loginHints` 是人看过这个站之后写的
 * （`账号框：input[name=loginid]`），比任何启发式都准；提示不够用时才按标签猜。
 * 三条判据都要求"看得见"（`getClientRects()` 非空）——泛微 OA 的登录页里就躺着一个
 * 隐藏表单的 `input[type=submit]`，按选择器点它"成功"了、页面纹丝不动。
 */

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 一段文字像不像 CSS 选择器：中文（"登录按钮"这种标签）不算，`#` `.` `[` `*` 或字母开头才算。 */
export function looksLikeSelector(text) {
  const value = asText(text)
  if (!value) return false
  // 含中文的一定是给人看的标签（`文本=登录`），不是选择器
  if (/[\u3400-\u9fff\uff00-\uffef]/.test(value)) return false
  if (!/^[#.[*a-zA-Z]/.test(value)) return false
  // 括号必须成对：`loginid]` 这种从属性选择器里切出来的残片会让 querySelector 抛语法错
  let depth = 0
  for (const ch of value) {
    if (ch === '[' || ch === '(') depth += 1
    else if (ch === ']' || ch === ')') {
      depth -= 1
      if (depth < 0) return false
    }
  }
  return depth === 0
}

/**
 * 从一条提示里抠出选择器：`用户名框：input[name=username]` 取冒号后面那截；
 * `登录按钮：文本=登录` 里的 `登录` 不是选择器，于是这条提示不产选择器（交给按钮的文字匹配）。
 *
 * 一句提示里人常常写好几种写法（`账号框：input[name=loginid] 或 #loginid`），
 * 所以按"或 / 逗号 / 顿号 / 竖线 / 空白"再切一刀，逐个试——**切碎了也不亏**：
 * 认不出来的那几片自然被 `looksLikeSelector` 挡掉。
 * @param {string} hint
 * @returns {string[]}
 */
export function selectorsInHint(hint) {
  const text = asText(hint)
  if (!text) return []
  const out = []
  const fragments = []
  const afterColon = text.split(/[：:]/).slice(1).join(':').trim()
  if (afterColon) fragments.push(afterColon)
  fragments.push(text)
  const push = function (candidate) {
    const selector = asText(candidate)
    if (!selector || !looksLikeSelector(selector)) return
    if (!out.includes(selector)) out.push(selector)
  }
  for (const fragment of fragments) {
    // 整片先试一次（保留 `div > input` 这种带空格的复合选择器），再把"或者"这种写法拆开
    push(fragment)
    for (const piece of fragment.split(/[\s或,，、/|]+/)) {
      push(piece.replace(/^文本\s*=\s*/, ''))
    }
  }
  return out
}

/** 提示按用途分三类：账号框 / 密码框 / 登录按钮（**按钮优先判**：`登录按钮：…` 里也有"登录"两字）。 */
export function classifyHint(hint) {
  const text = asText(hint)
  if (!text) return { role: '', selectors: [] }
  let role = ''
  if (/(pass|pwd|密码)/i.test(text)) role = 'password'
  else if (/(登录|登陆|sign\s*in|log\s*in|submit|按钮|button)/i.test(text) && !/(密码|用户名|账号|user|account)/i.test(text)) role = 'button'
  else if (/(user|account|mail|账号|用户名|邮箱|手机号|工号)/i.test(text)) role = 'username'
  return { role, selectors: selectorsInHint(hint) }
}

/** 提示里挑出某一类用途的选择器（顺序就是人写下的顺序）。 */
export function hintSelectors(hints, role) {
  const out = []
  for (const hint of hints) {
    const parsed = classifyHint(hint)
    if (parsed.role !== role) continue
    for (const selector of parsed.selectors) if (!out.includes(selector)) out.push(selector)
  }
  return out
}

/**
 * 兜底的启发式选择器：没有提示时按最常见的登录表单写法逐个试。
 *
 * **每个按 name / id 猜的选择器都必须排除 `type=password`**（2026-12-21 真机抓到）：`input[name*="user" i]`
 * 会先命中 `name="userpassword"` 那个**密码框**，于是"账号"被填进了密码栏、登录必然失败，
 * 而结论只会说"账号或密码不对"——看起来像密码错了，实际是选择器选错了元素。
 */
export const USERNAME_SELECTORS = Object.freeze([
  'input[autocomplete="username"]',
  'input[type="email"]',
  'input[name*="user" i]:not([type="password"])',
  'input[name*="account" i]:not([type="password"])',
  'input[name*="login" i]:not([type="password"])',
  'input[name*="mail" i]:not([type="password"])',
  'input[id*="user" i]:not([type="password"])',
  'input[id*="account" i]:not([type="password"])',
  'input[id*="login" i]:not([type="password"])',
  'input[type="tel"]',
  'input[type="text"]',
  'input:not([type])',
])
export const PASSWORD_SELECTORS = Object.freeze(['input[type="password"]'])
export const SUBMIT_SELECTORS = Object.freeze(['button[type="submit"]', 'input[type="submit"]', 'form button:not([type="button"])'])

/** 读页面上**可见**的密码框数量：登录成没成，这是最硬的证据。 */
export const PASSWORD_PROBE = '(function(){var all=document.querySelectorAll("input[type=password]");var v=0;'
  + 'for(var i=0;i<all.length;i++){if(all[i].getClientRects().length>0)v++}'
  + 'return {all:all.length,visible:v,url:location.href}})()'

/**
 * 把"可能在页面上、而且看得见"的选择器筛出来（一次 eval 批量判，省钱）。
 *
 * 为什么必须筛：`input[type=submit]` 这种兜底选择器经常命中的是**隐藏表单里的 submit**
 * （泛微 OA 就是），点它命令层会回 `ok:true`——脚本确实点到了一个元素，但页面纹丝不动。
 * 探不出来（eval 失败）就把候选原样返回：宁可多点一次，也不要把唯一能点的漏掉。
 *
 * @param {object} hub
 * @param {string[]} selectors
 * @param {() => number} left
 * @param {(hub:object, cmd:string, args:object, left:() => number) => Promise<object>} runStep
 * @returns {Promise<string[]>}
 */
export async function filterVisibleSelectors(hub, selectors, left, runStep) {
  if (!Array.isArray(selectors) || selectors.length === 0) return []
  const code = '(function(){var sels=' + JSON.stringify(selectors) + ';var out=[];'
    // 跨同源 iframe 找：登录表单在 frame 里时（很多 OA / 统一认证），只看顶层等于一个都看不见
    + 'function docs(){var o=[document];var w=function(d,dep){if(dep>3||o.length>=12)return;var fs=[];'
    + 'try{fs=d.querySelectorAll("iframe,frame")}catch(e){};for(var k=0;k<fs.length&&o.length<12;k++){'
    + 'var cd=null;try{cd=fs[k].contentDocument}catch(e){};if(cd&&cd.documentElement){o.push(cd);w(cd,dep+1)}}};'
    + 'w(document,0);return o}'
    + 'var docs_=docs();'
    + 'for(var i=0;i<sels.length;i++){for(var d=0;d<docs_.length;d++){try{var el=docs_[d].querySelector(sels[i]);'
    + 'if(el&&el.getClientRects().length>0){out.push(sels[i]);break}}catch(e){}}}return out})()'
  const outcome = await runStep(hub, 'eval', { code }, left)
  if (outcome.failed === true) return selectors
  const list = outcome.value?.value
  if (!Array.isArray(list)) return selectors
  return list.filter(function (item) { return typeof item === 'string' })
}

/**
 * 找登录按钮并在页面上打一个固定 ref（`e900`），供 `click {ref:'e900'}` 使用。
 *
 * 客户端只认 CSS 选择器（不支持 `文本=登录`），所以"按钮上写着登录"这种最常见的页面，
 * 用一次 `eval` 把这条选择器造出来——**仍然走现有命令通道**，客户端不用为它改任何东西。
 *
 * 三条判据按分排：文字正好是"登录/登陆/登入"（100）> 文字里带这些词（60）
 * > 可见的 `type=submit`（50）> class/id 里带 login/signin/submit（30）。
 *
 * @param {object} hub 命令通道
 * @param {() => number} left 剩余预算（毫秒）
 * @param {(hub:object, cmd:string, args:object, left:() => number) => Promise<object>} runStep
 *   `login.js` 里的那一步封装（本文件不自己拼等待上限，免得两处口径不一致）
 * @returns {Promise<{ok:boolean, text?:string, score?:number, tag?:string, reason?:string}>}
 */
export async function markLoginButton(hub, left, runStep) {
  const code = '(function(){'
    + 'function vis(el){try{return el.getClientRects().length>0}catch(e){return false}}'
    // 跨同源 iframe（登录表单在 frame 里的站）：把每个文档里的候选都算进来
    + 'function docs(){var o=[document];var w=function(d,dep){if(dep>3||o.length>=12)return;var fs=[];'
    + 'try{fs=d.querySelectorAll("iframe,frame")}catch(e){};for(var k=0;k<fs.length&&o.length<12;k++){'
    + 'var cd=null;try{cd=fs[k].contentDocument}catch(e){};if(cd&&cd.documentElement){o.push(cd);w(cd,dep+1)}}};'
    + 'w(document,0);return o}'
    + 'var docs_=docs();var els=[];'
    + 'for(var d=0;d<docs_.length;d++){try{var hit=docs_[d].querySelectorAll("button,input[type=submit],[role=button],a");'
    + 'for(var z=0;z<hit.length;z++)els.push(hit[z])}catch(e){}}'
    + 'var best=null,bestScore=0,bestText="";'
    + 'for(var i=0;i<els.length;i++){var el=els[i];'
    + 'if(el.disabled||!vis(el))continue;'
    + 'var t=String(el.innerText||el.value||el.getAttribute("aria-label")||el.getAttribute("title")||"").replace(/\\s+/g,"").trim();'
    + 'if(!t||t.length>12)continue;var s=0;'
    + 'if(/^(登录|登陆|登入|立即登录|登录系统)$/.test(t))s=100;'
    + 'else if(/登录|登陆|登入|signin|login/i.test(t))s=60;'
    + 'else if(String(el.getAttribute("type")||"").toLowerCase()==="submit")s=50;'
    + 'else if(/login|signin|submit/i.test(String(el.className||"")+String(el.id||"")))s=30;'
    + 'if(s>bestScore){bestScore=s;best=el;bestText=t}}'
    + 'if(!best)return {ok:false,count:els.length};'
    + 'best.setAttribute("data-dsh-ref","e900");'
    + 'return {ok:true,text:bestText,score:bestScore,tag:best.tagName.toLowerCase()}})()'
  const outcome = await runStep(hub, 'eval', { code }, left)
  if (outcome.failed === true) return { ok: false, reason: outcome.summary }
  const value = outcome.value?.value
  if (value?.ok !== true) return { ok: false, reason: `页面上没找到可见的登录按钮（扫了 ${value?.count ?? 0} 个元素）` }
  return { ok: true, text: String(value.text ?? ''), score: Number(value.score ?? 0), tag: String(value.tag ?? '') }
}
