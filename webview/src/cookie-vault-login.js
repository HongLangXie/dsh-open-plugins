/**
 * cookie 仓库的两条"判据"（0.15.3，2026-11-20）：
 *
 *   1. **导出时先看这一页是不是登录页**。登录页上的 cookie 是"没登录"的那一套（会话已被服务端
 *      作废），如果照样导出，它会**覆盖掉**账本里那份好的——真机踩过：OA 停登录页 60 秒后，
 *      账本里的 `JSESSIONID` 就变成登录页发的那一颗，下次启动写回也救不回来。
 *   2. **写回不是只做一次**。启动 20 秒时「网站」页签很可能还没打开任何页面（调试口上没有
 *      webview 目标），那一次必然空转；所以每一拍 tick 都再看一眼：账本有数据、当前页是登录页、
 *      这一拍还没写过，就补一次写回。
 *
 * 这个文件只碰 CDP 协议、不碰文件，也不持有任何状态：状态都在 `cookie-vault.js` 的 `runtime`，
 * 由调用方传进来（这样两边都不会超过 600 行上限）。
 */

/** 判据脚本：与 `cookie-vault.js` 的 LOGIN_PROBE 同口径（可见密码框数 + 当前地址）。 */
export const LOGIN_PROBE_SRC = '(function(){'
  + 'var all=document.querySelectorAll("input[type=password]"),v=0,i,r,s;'
  + 'for(i=0;i<all.length;i++){r=all[i].getBoundingClientRect();s=window.getComputedStyle(all[i]);'
  + 'if(r.width>0&&r.height>0&&s.visibility!=="hidden"&&s.display!=="none")v++}'
  + 'return {url:String(location.href||""),hasPassword:v>0}})()'

/**
 * 问一页"现在是不是登录页"。
 *
 * @param {{send:Function}} cdp 该目标的 page 级连接
 * @param {string} sessionId `Target.attachToTarget` 拿到的会话
 * @param {number} timeoutMs
 * @returns {Promise<{ok:boolean, hasPassword:boolean, url:string, reason:string}>}
 *   **永远不抛**：判不出来时 `ok:false`，调用方按"不敢确定"处理。
 */
export async function probeLogin(cdp, sessionId, timeoutMs) {
  try {
    await cdp.send('Runtime.enable', {}, timeoutMs, sessionId).catch(function () { /* 已启用会报错，忽略 */ })
    const result = await cdp.send('Runtime.evaluate', { expression: LOGIN_PROBE_SRC, returnByValue: true }, timeoutMs, sessionId)
    const value = result?.result?.value ?? {}
    return { ok: true, hasPassword: value.hasPassword === true, url: String(value.url ?? ''), reason: '' }
  } catch (error) {
    return { ok: false, hasPassword: false, url: '', reason: String(error?.message ?? error).slice(0, 200) }
  }
}

/**
 * 每一拍要不要**补一次写回**。
 *
 * @param {{hasVault:boolean, restoreRunning:boolean, restoredSinceStart:number, wroteThisTick:boolean}} facts
 * @returns {{restore:boolean, reason:string}}
 *   `restore:true` = 现在就调 `restoreCookies()`。
 */
export function shouldRestoreThisTick(facts) {
  if (facts.restoreRunning === true) return { restore: false, reason: '上一次写回还没跑完' }
  if (facts.wroteThisTick === true) return { restore: false, reason: '这一拍已经写回过' }
  if (facts.hasVault !== true) return { restore: false, reason: '账本里还没有任何 cookie（先登录一次让它导出一份）' }
  return { restore: true, reason: '账本有数据，这一拍补一次写回' }
}

/**
 * 当前 webview 页面上有没有**可见密码框**（"还是登录页"的唯一判据，与 0.12.x 口径一致）。
 *
 * 放在这里而不是 `cookie-vault.js`：后者的行数顶到 600 上限（README.md 1.3），
 * 而这个函数只依赖"找端口 / 列目标 / 逐目标跑一段脚本"三件事，注入进来即可。
 *
 * @param {{dshHome:string, findPort:Function, listTargets:Function, forEachTarget:Function,
 *          exportTimeoutMs:number, sendTimeoutMs:number}} deps
 */
export async function probeLoginPageWith(deps) {
  const found = await deps.findPort()
  if (found.port === null) return { ok: false, hasPassword: false, url: '', port: null, reason: found.reason }
  let targets = []
  try { targets = await deps.listTargets(found.port) } catch (error) {
    return { ok: false, hasPassword: false, url: '', port: found.port, reason: `读不到目标列表：${error?.message ?? error}` }
  }
  if (targets.length === 0) return { ok: false, hasPassword: false, url: '', port: found.port, reason: '没有 webview 目标' }
  const target = targets[0]
  let answer = null
  let failures = []
  try {
    failures = await deps.forEachTarget({
      port: found.port, targets: [target], deadline: Date.now() + deps.exportTimeoutMs,
      async run({ sessionId, cdp, url }) {
        const result = await cdp.send('Runtime.evaluate', { expression: LOGIN_PROBE_SRC, returnByValue: true }, deps.sendTimeoutMs, sessionId)
        if (result?.exceptionDetails) throw new Error('页面求值抛错')
        answer = { value: result?.result?.value ?? null, url }
      },
    })
  } catch (error) {
    return { ok: false, hasPassword: false, url: String(target.url ?? ''), port: found.port, reason: String(error?.message ?? error) }
  }
  if (answer === null) return { ok: false, hasPassword: false, url: String(target.url ?? ''), port: found.port, reason: failures.map(function (item) { return item.reason }).join('；') || '求值没有回结果' }
  return { ok: true, hasPassword: answer.value?.hasPassword === true, url: String(answer.value?.url || answer.url || ''), port: found.port, reason: '' }
}
