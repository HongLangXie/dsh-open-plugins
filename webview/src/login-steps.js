/**
 * 登录编排用到的**动作件**：等渲染、探状态、填一栏、点一个、判成败。
 *
 * 从 `login.js` 拆出来的原因很简单：那边加完"多步 / 验证码 / 二次验证"就顶破单文件 600 行的硬上限。
 * 拆的口子是"**只做一步**"——这里每个函数都只干一件事、都要求调用方给剩余预算（`left()`），
 * 编排顺序与"算不算成功"仍全在 `login.js`，不在这里另起一套判断。
 */
import { LOGIN_STATE_CODE, buildLoginStateCode } from './login-probe.js'
import { PASSWORD_PROBE } from './login-form.js'
import { runPageCommand } from './runner.js'

/** 单步等待上限：任何一步都不许把整条链的预算吃光。 */
export const STEP_WAIT_MS = 20_000

export function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

export function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 把密码从任何要外露的字符串里抹掉。
 *
 * 为什么需要：`runPageCommand` 失败时 `summary` 里带的是客户端 / 页面的**原文**，
 * 而这次命令的参数里就有密码。宁可多抹一遍，也不许它进结论或日志。
 */
export function scrub(text, secrets) {
  let value = String(text ?? '')
  const list = Array.isArray(secrets) ? secrets : [secrets]
  for (const secret of list) {
    if (typeof secret !== 'string' || secret.length < 3) continue
    value = value.split(secret).join('***')
  }
  return value
}

/**
 * `type` / `click` 的"成功"有**两层**，两层都过才算成：
 *   1. 命令跑完了（`outcome.failed === false` —— 客户端收到了、脚本执行没抛）；
 *   2. 页面脚本自己说成了（`value.ok === true` —— 元素真的找到了、真的填了 / 点了）。
 * 只判第一层是 `login.js` 真机踩过的坑（OA 上 `input[name=password]` 不存在时命令层仍是"成功"）。
 */
export function stepOk(outcome) {
  return outcome.failed !== true && outcome.value?.ok === true
}

/** 一步命令：等待上限取"剩余预算"与"这一步的封顶"里的小的那个。 */
export function runStep(hub, cmd, args, left) {
  const waitMs = Math.max(1, Math.min(left(), STEP_WAIT_MS))
  return runPageCommand(hub, cmd, args, waitMs)
}

/** 轮询 `state` 直到"有地址且不在加载中"；有界，等不到就如实说等过多久。 */
export async function waitRendered(hub, left, polls = 12, intervalMs = 300) {
  let last = null
  let count = 0
  for (let i = 0; i < polls; i++) {
    if (left() <= 0) break
    const outcome = await runPageCommand(hub, 'state', {}, Math.min(left(), 5_000))
    count += 1
    if (!outcome.failed) last = outcome.value
    if (last && asText(last.url) && last.loading !== true) return { ok: true, state: last, polls: count }
    await sleep(intervalMs)
  }
  return { ok: false, state: last, polls: count }
}

/**
 * 探一次登录页形态（`login-probe.js` 的扫描脚本）。
 *
 * @returns {Promise<{ok:boolean, state:object|null, reason:string}>}
 */
export async function probeState(hub, left) {
  const outcome = await runPageCommand(hub, 'eval', { code: buildLoginStateCode({}) }, Math.max(1, Math.min(left(), STEP_WAIT_MS)))
  if (outcome.failed === true) return { ok: false, state: null, reason: outcome.summary }
  const value = outcome.value?.value
  if (!value || typeof value !== 'object') return { ok: false, state: null, reason: '页面没回扫描结果（返回值不是对象）' }
  return { ok: true, state: value, reason: '' }
}

/**
 * 反复探，直到 `want(state)` 为真或预算用完。
 *
 * 为什么必须等：SPA 在 `did-finish-load` 之后才画首屏（泛微 OA 实测 1~3 秒），
 * 打开页面就地探一次会把"还没画出来"当成"这不是登录页"——自动填充/看门狗就此放弃（真机事故）。
 *
 * @param {object} hub
 * @param {() => number} left 剩余预算
 * @param {number} budgetMs 这一段最多等多久
 * @param {(state:object) => boolean} want
 * @returns {Promise<{ok:boolean, state:object|null, polls:number, waitedMs:number, reason:string}>}
 */
export async function waitForState(hub, left, budgetMs, want) {
  const began = Date.now()
  let last = null
  let polls = 0
  let reason = ''
  while (Date.now() - began < budgetMs && left() > 0) {
    const probe = await probeState(hub, left)
    polls += 1
    if (probe.ok) {
      last = probe.state
      if (want(probe.state)) return { ok: true, state: probe.state, polls, waitedMs: Date.now() - began, reason: '' }
    } else {
      reason = probe.reason
    }
    await sleep(400)
  }
  return { ok: false, state: last, polls, waitedMs: Date.now() - began, reason }
}

/**
 * 在候选选择器里挑第一个"能填进去"的：`type` 命令本身会告诉我们元素在不在
 * （客户端找不到元素时回 `ok:false` + 原文原因），不需要先猜。
 */
export async function typeInto(hub, selectors, text, left) {
  const tried = []
  let reason = ''
  for (const selector of selectors) {
    if (left() <= 0) return { ok: false, selector: '', tried, reason: '60 秒预算用完了，还没轮到填这一栏' }
    tried.push(selector)
    const outcome = await runStep(hub, 'type', { selector, text, submit: false }, left)
    if (stepOk(outcome)) return { ok: true, selector, tried, reason: '' }
    reason = outcome.failed === true
      ? outcome.summary
      : String(outcome.value?.reason ?? `元素找到了但没填进去（${selector}）`)
  }
  return { ok: false, selector: '', tried, reason: reason || '没有候选选择器' }
}

/**
 * 按**按钮上的字**点一个（"下一步 / 继续"这类按钮通常没有稳定的 id / name）。
 *
 * 为什么不用选择器：`button` / `button[type=button]` 这种兜底选择器会点中页面上第一个按钮，
 * 而两步登录的页面上往往还挂着"忘记密码""注册"之类的按钮。文字匹配 + 可见性是唯一稳定的判据。
 *
 * @param {object} hub
 * @param {string[]} patterns 正则**源码**（如 `'^下一步$'`），按顺序试
 * @param {() => number} left
 * @returns {Promise<{ok:boolean, text:string, reason:string}>}
 */
export async function clickByText(hub, patterns, left) {
  const code = '(function(arg){'
    + 'function vis(el){try{if(!el||!el.isConnected)return false;if(el.getClientRects().length===0)return false;'
    + 'var w=el.ownerDocument&&el.ownerDocument.defaultView;var cs=w&&w.getComputedStyle?w.getComputedStyle(el):null;'
    + 'return !(cs&&(cs.display==="none"||cs.visibility==="hidden"||cs.opacity==="0"))}catch(e){return false}}'
    + 'var pats=(arg.patterns||[]).map(function(s){try{return new RegExp(s,"i")}catch(e){return null}}).filter(Boolean);'
    + 'if(!pats.length)return {ok:false,reason:"没有可用的文字规则"};'
    + 'var docs=[document];(function walk(d,depth){if(depth>3||docs.length>=12)return;var fs=[];'
    + 'try{fs=d.querySelectorAll("iframe,frame")}catch(e){};for(var i=0;i<fs.length&&docs.length<12;i++){'
    + 'var cd=null;try{cd=fs[i].contentDocument}catch(e){};if(cd&&cd.documentElement){docs.push(cd);walk(cd,depth+1)}}})(document,0);'
    + 'var best=null,bestScore=-1,bestText="";'
    + 'for(var d=0;d<docs.length;d++){var els=[];try{els=docs[d].querySelectorAll("button,a,[role=button],input[type=submit]")}catch(e){};'
    + 'for(var i=0;i<els.length;i++){var el=els[i];if(!vis(el))continue;'
    // 按钮文字**去掉所有空白**再比（真站把按钮写成「登 录」「Sign  in」很常见；
    // 只把连续空白压成一个空格会让 `^登录$` 匹配不上，0.16.0 联调就是这么漏掉 iframe 里的登录按钮的）
    + 'var t=String(el.innerText||el.value||el.getAttribute("aria-label")||"").replace(/\\s+/g,"");if(!t||t.length>16)continue;'
    + 'for(var p=0;p<pats.length;p++){if(!pats[p].test(t))continue;var s=1000-p*10-(t.length>8?5:0);'
    + 'if(s>bestScore){bestScore=s;best=el;bestText=t}break}}}'
    + 'if(!best)return {ok:false,reason:"页面上没有文字匹配的可见按钮"};'
    + 'try{best.scrollIntoView({block:"center"})}catch(e){};try{best.focus()}catch(e){};best.click();'
    + 'return {ok:true,text:bestText}})(' + JSON.stringify({ patterns }) + ')'
  const outcome = await runPageCommand(hub, 'eval', { code }, Math.max(1, Math.min(left(), STEP_WAIT_MS)))
  if (outcome.failed === true) return { ok: false, text: '', reason: outcome.summary }
  const value = outcome.value?.value ?? {}
  return { ok: value.ok === true, text: String(value.text ?? ''), reason: String(value.reason ?? '') }
}

/**
 * 把页面上"记住账号 / 记住密码 / 下次自动登录"这类勾选框**勾上**。
 *
 * 使用者要的那句"不能保持登录的站，起码把账号记住"有两层含义：一层是我们自己存着（凭据服务里
 * 已经有），另一层是**站点自己的记忆**——勾上它之后，下次这个站就把账号预填好了，连插件都不用插手。
 * 所以这里尽力勾一次；勾不动（元素被框架接管 / 点上去没反应）只记一笔，不影响登录。
 *
 * @param {object} hub
 * @param {object|null} state 探测结果里的 `remember[]`
 * @param {() => number} left
 * @returns {Promise<{checked:string[], failed:string[]}>}
 */
export async function tickRememberBoxes(hub, state, left) {
  const checked = []
  const failed = []
  const boxes = Array.isArray(state?.remember) ? state.remember : []
  for (const box of boxes) {
    const selector = asText(box?.selector)
    if (!selector || box?.checked === true) continue
    if (left() <= 0) break
    const outcome = await runStep(hub, 'click', { selector }, left)
    if (stepOk(outcome)) checked.push(asText(box?.text) || selector)
    else failed.push(asText(box?.text) || selector)
  }
  return { checked, failed }
}

/**
 * 点完登录 / 验证码之后判断到底成没成：**只认页面事实——可见的密码框还在不在**。
 *
 * 为什么不认"地址变了"：泛微 OA 的登录页自己就在不停改地址（`?time=…&_key=…`），
 * 点一下它刷新一次地址，于是"地址变了 ⇒ 登录成功"是**错的**（真机踩过）。
 */
export async function judgeAfterSubmit(hub, beforeUrl, left, windowMs = 10_000) {
  const before = asText(beforeUrl)
  const began = Date.now()
  let last = null
  let passwordVisible = null
  let round = 0
  while (Date.now() - began < windowMs && left() > 0) {
    const outcome = await runPageCommand(hub, 'state', {}, Math.max(1, Math.min(left(), 5_000)))
    if (outcome.failed !== true) last = outcome.value
    // 每两轮探一次密码框：它比地址可靠得多
    if (round % 2 === 0) {
      const probe = await runStep(hub, 'eval', { code: PASSWORD_PROBE }, left)
      if (probe.failed !== true) {
        const visible = Number(probe.value?.value?.visible)
        if (Number.isFinite(visible)) {
          passwordVisible = visible
          if (visible === 0) {
            return {
              ok: true,
              moved: before !== '' && asText(last?.url) !== before,
              state: last,
              passwordVisible: 0,
              waitedMs: Date.now() - began,
            }
          }
        }
      }
    }
    round += 1
    await sleep(400)
  }
  return {
    ok: false,
    moved: before !== '' && asText(last?.url) !== before,
    state: last,
    passwordVisible,
    waitedMs: Date.now() - began,
  }
}

/**
 * 往客户端推一条"给人看的话"（状态行 / 提示条）。
 *
 * **契约**（客户端半边按这个实现）：`cmd === 'notice'` → 把 `args.text` 显示在状态行，
 * `args.kind` 只用来区分样式（`'info' | 'error'`）。客户端没实现时这条命令只进排障历史，不影响任何逻辑。
 */
export async function pushNotice(hub, text, kind = 'info') {
  if (!hub || typeof hub.enqueue !== 'function') return { pushed: false }
  hub.enqueue('notice', { text: String(text ?? ''), kind, at: new Date().toISOString() })
  return { pushed: true }
}

export { LOGIN_STATE_CODE }
