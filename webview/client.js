/** webview 外壳的**客户端半边**。惰性 CJS 工厂，登记到 `window.__ModuleLoader__.load`；没有 import / export；React 由宿主基座提供，**只准 `require('react')`**（别的模块在浏览器里取不到，会让整个应用起不来）；不用 JSX。
 * 它执行宿主下发的命令（`open` 自己 loadURL、`state` 自己读，其余跑命令里带的 `script`——页面语义在宿主 `src/page-scripts.js`），并把网页**摆给人看**：0.3.0 起是对话上方的「网站」页签（`conversation.view`，id `webview`，order 30）+ 一条极简工具条（地址框 / 刷新 / ✕）。
 * **保活（关键）**：宿主用 `renderSlot('conversation.view', …, { only: viewId })` 渲染页签（实读客户端包），切页签时**本组件会被卸载**。所以 webview **不进 React 树**——它住在 body 的常驻容器 `#dsh-wv-keep`，组件只渲染**占位块**（量出页签区域矩形）；激活时容器按该矩形对位（fixed + 内联 px），切走时挪出视口（`left:-20000px`，一格都不占）。**全程不 reparent**：租约是一次性的，`<webview>` 一旦被挪动 / 脱离文档就可能重载。**隐藏 ≠ 卸载**：租约 / `loadURL` / `executeJavaScript` 照常工作。
 * 契约（实读 `lib/main.js` / `lib/preload-app.cjs`）：租约只能由 `dshDesktop.browser.acquire(workspace)` 拿（`{lease, partition}`）；`will-attach-webview` 只放行 `about:blank#lease` + 同 partition + 没用过的租约，所以要等 `dom-ready` 才 `loadURL()`；没有 `dshDesktop.browser` 时优雅降级（只报一次"不支持"）。
 * 0.4.0 起是**多页**：每页一个独立租约 + 一个常驻 pane（`#dsh-wv .pane`），切页只改 pane 的 `left`（`.off` 挪到 -20000px），**绝不 reparent / 重建**；标签条 / 抽屉（站点 · 收藏 · 历史）/ 默认页（DeepSeek 官方对话页）都是纯 DOM。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-webview',
  factory: (require) => {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    const React = require('react')
    const PKG = 'dsh-plugin-webview'
    const NS = 'webviewProbe'
    /** 租约的存储身份：任意非空字符串即可（main.js 只校验长度 1..4096）。固定一个，分区就稳定。 */
    const WORKSPACE = 'dsh-plugin-webview-shell'
    /** 页签槽位 / id / 名字：与 ``、`` 同一排（对话上方）。 */
    const VIEW = 'conversation.view'; const TAB_ID = 'webview'
    const TAB_LABEL = '网站'
    const TAB_ORDER = 30   // 对话 0 / 轨迹 10 / git 20 / 语雀 30 / 飞书 40：**别撞号**。
    /** 安全区：右上角那三个系统按钮在标题栏里，**只有放大时**才可能压到内容，所以只有 expanded 才右留 96；平时铺满宽度，只留 PAD_X 内边距。 */
    const PAD_RIGHT_EXPANDED = 96; const PAD_X = 8; const PAD_TOP = 8
    const RECENT_KEY = 'dsh-webview-recent'; const RECENT_MAX = 20   // 「最近打开」/ 抽屉「历史」最多 20 条，存 localStorage 一个 key；坏 JSON 直接重置。
    const TABS_KEY = 'dsh-webview-tabs'   // 0.16.1：上次开着的页签（重启后原样恢复，并交给宿主在导航前写回 cookie）
    const DEFAULT_URL = 'https://chat.deepseek.com/'   // **默认页**：一页都没有时自动打开它（模块级闸门，整个生命周期只开一次）；有 recent 时仍先恢复 recent。
    /** 外壳的样式在宿主 `src/client-styles.js`（**逐字**从本文件搬过去的），随 `library` 命令的 `args.css` 下发；这里只负责把它写进 `#dsh-webview-style`，见 applyCss。 */
    function messageOf(error) { if (!error) return '未知错误'; return String(error.message || error) }
    function unwrap(result) {   // 网关包一层；老版本可能又包一层，循环剥
      let value = result
      while (value && typeof value === 'object' && value.ok === true && 'value' in value) value = value.value
      if (typeof value === 'object' && value && value.ok === false) { const err = value.error; throw new Error((err && (err.code || '?')) + '：' + (err && (err.message || ''))) }
      return value === undefined ? null : value
    }
    /** 回传要无损 JSON：undefined / 函数一律抹成可序列化的形状。 */
    function jsonSafe(value) { try { return value === undefined ? null : JSON.parse(JSON.stringify(value)) } catch { return String(value) } }
    function esc(value) { return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] }) }
    /** 「最近打开」的读：坏 JSON / 读不了都归零并重置，**绝不因此崩**；写：同 url 去重只留最新，最多 RECENT_MAX 条。 */
    function readRecent() {
      try { const saved = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'); return Array.isArray(saved) ? saved.filter(function (item) { return item && typeof item.url === 'string' && item.url && item.url.indexOf('about:blank') !== 0 }).slice(0, RECENT_MAX) : [] }
      catch { try { localStorage.removeItem(RECENT_KEY) } catch { /* 忽略 */ } return [] }
    }
    function rememberRecent(url, title) {
      const target = String(url || ''); if (!target) return
      state.recent = readRecent().filter(function (item) { return item.url !== target }); state.recent.unshift({ url: target, title: String(title || ''), at: Date.now() })
      if (state.recent.length > RECENT_MAX) state.recent.length = RECENT_MAX; try { localStorage.setItem(RECENT_KEY, JSON.stringify(state.recent)) } catch { /* 存不进去也不崩 */ }; renderDrawer()
    }
    /** 0.16.1：把当前开着的页签（url / 站点名 / 哪个是激活页）记进 localStorage；坏 JSON 当没有。 */
    function readSavedTabs() {
      try {
        const saved = JSON.parse(localStorage.getItem(TABS_KEY) || '[]'); const list = Array.isArray(saved) ? saved : (saved && Array.isArray(saved.tabs) ? saved.tabs : [])
        return list.filter(function (item) { return item && typeof item.url === 'string' && /^https?:/i.test(item.url) }).slice(0, 12)
          .map(function (item) { return { url: item.url, site: String(item.site || ''), active: item.active === true } })
      } catch { return [] }
    }
    function saveTabs() {
      try {
        const tabs = state.tabs.filter(function (tab) { return tab && typeof tab.url === 'string' && /^https?:/i.test(tab.url) }).slice(0, 12)
          .map(function (tab) { return { url: tab.url, site: String(tab.site || ''), active: tab.id === state.activeId } })
        localStorage.setItem(TABS_KEY, JSON.stringify({ tabs: tabs }))
      } catch { /* 存不进去也不崩 */ }
    }

    // ---------- 远程描述符（必须与宿主 src/panel.js 的 panelInvocations() 逐字段一致） ---------- 客户端提交的 codec 必须是 strict，且 `create` 是**必须的**（少写 = $mount 失败 → 整页只读降级）。
    const TYPE_SYMBOL = PKG + '#json'; function strictCodec() { return Object.freeze({ mode: 'strict', typeSymbol: TYPE_SYMBOL, create: function () { return Object.freeze({ parse: function (v) { return v } }) } }) }
    function descriptor(method, parameters) {
      return Object.freeze({ id: PKG + '#' + NS + '/' + method, service: NS, namespace: NS, method: method, invocation: Object.freeze({ kind: 'direct' }), parameters: Object.freeze(parameters.map(function (name) { return Object.freeze({ name: name, wire: name, source: 'json', codec: strictCodec() }) })), result: strictCodec() })
    }
    const REMOTE = Object.freeze({ package: PKG, descriptors: Object.freeze([descriptor('poll', ['waitMs']), descriptor('report', ['report'])]) })

    // ---------- 外壳状态（UI 只读这一份；普通对象，不参与 React 状态管理） ---------- `tabs` 每项 = 一个页：{ id, url, title, loading, lease, partition, element, pane, ready, pending }
    const state = {
      carrier: 'unknown', carrierNote: '还没有调用过',   // 'desktop' | 'none' | 'unknown'
      tabs: [], activeId: null, seq: 0, sites: [], library: null, recent: readRecent(), drawer: false, drawerView: 'sites', expanded: false, phase: '未启动', lastUrl: null, title: '', loading: false, box: null, shell: null, frame: null, strip: null, drawerEl: null, emptyEl: null, paneNode: null, paneRect: null, tabBottom: null, active: false, shown: true, userHidden: false, nudge: 0, observer: null, listening: false, q: '', pending: null, service: null, css: '',
    }
    const ui = { addr: null }
    let dragSite = ''   // 正在拖的站点名（模块级）：拖动期间只挪高亮，**绝不重排 DOM**
    function markOver(node) { const box = state.drawerEl; if (!box) return; for (const other of box.querySelectorAll('[data-site]')) other.classList.toggle('over', other === node) }
    let menuEl = null, menu = null, formOpen = false, formDraft = { name: '', url: '', username: '' }   // 右键菜单（同一时刻只存在一个；menu = {name,x,y,confirm}）与底部「添加站点」内联表单的状态
    function siteByName(name) { const list = libSites(); for (let i = 0; i < list.length; i++) if (String(list[i].name || '') === name) return list[i]; return null }
    /** URL → URL 对象；**只认 http/https**（about:blank#租约 / file: 这些都不参与站点匹配）。 */
    function parseUrl(value) { try { const parsed = new URL(String(value || '')); return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null } catch { return null } }
    /** 一条已知站点决定**用哪个账户**。站点是**账户级**的（同一个 host 可以有多条：`gh-work` / `gh-personal`），所以绝不按 host 随便取一条：① 这一页是从哪条站点打开的（`tab.site`，或人明点的那条）优先；② 没有就用这个 host **最近一次用过**的站点（`siteLastUsed`）；③ 同 host 有多条又完全没有记录 → **不自动登录**，返回 `reason` 让调用方说清"请选一个账号"（登错账户比不登更糟）。 */
    function pickSite(url, preferName) {
      const host = (parseUrl(url) || {}).host || '', bare = host.split(':')[0], known = preferName ? siteByName(preferName) : null
      if (known !== null) return { site: known }
      const list = host ? libSites().filter(function (item) { const probe = parseUrl(String(item.url || '')); return probe !== null && (probe.host === host || probe.hostname === bare) }) : []; if (list.length <= 1) return { site: list[0] || null }
      const recent = siteLastUsed.get(host), hit = recent ? list.filter(function (item) { return String(item.name || '') === recent })[0] : null; if (hit) return { site: hit }
      return { site: null, reason: '这个站有 ' + list.length + ' 个账号（' + list.map(function (item) { return String(item.name || '') }).join(' / ') + '），请在抽屉里选一个再点「登录」' }
    }
    /** 记一笔"这个 host 用的是哪个站点"（人明点站点 / 自动登录成功都记）：下一次同一个 host 就知道该用哪个账户。 */
    function noteSiteUse(url, name) { const host = (parseUrl(url) || {}).host; if (host && name) siteLastUsed.set(host, String(name)) }
    /** **自动登录的唯一入口**（createTab / navigate / 恢复最近一页都走它）：选账户走 `pickSite`，**存了密码才发 login 意图**（宿主的 `page_login` 自己会判断"已经登录就不动"）；同一站点 **30 秒内只自动登一次**（避免重复开页 / 重复提交）。 */
    function autoLoginFor(url, tab) {
      const preferName = tab && tab.site ? String(tab.site) : '', picked = pickSite(url, preferName), site = picked.site, name = site ? String(site.name || '') : ''; if (!name) { if (picked.reason) { state.phase = picked.reason; renderDrawer() } return null }
      // 只在**这个站点存了密码**时才动手：没密码就等于没有可填的东西，交给 page_login 或人自己输入
      if (site.passwordConfigured !== true) { if (preferName) { state.phase = '这个站没存密码，指定 page_login 或自己输入'; renderDrawer() } return null }
      if (Date.now() - (autoLoginAt.get(name) || 0) < 30000) { if (preferName) { state.phase = '30 秒内已自动登录过「' + name + '」，这次只打开页面'; renderDrawer() } return null }
      autoLoginAt.set(name, Date.now()); noteSiteUse(url, name); sendIntent('login', { site: name }); return name   // 复用既有的 login 意图：宿主接住后跑的就是 page_login 同一套流程
    }
    /** 固定站点：宿主给的 `fixed: true`（DeepSeek 官方对话页）；宿主还没带这个字段时按地址认，保证默认页永远是固定站点。 */
    function siteFixed(item) { return !!item && (item.fixed === true || (item.fixed === undefined && /^https?:\/\/chat\.deepseek\.com/i.test(String(item.url || '')))) }
    function closeMenu() { menu = null; if (menuEl && menuEl.isConnected) { try { menuEl.remove() } catch { /* 忽略 */ } } menuEl = null }
    function closeMenuOnDown(event) { if (menuEl && !menuEl.contains(event.target)) closeMenu() }   // 点菜单外面就关
    /** 菜单的唯一渲染入口：普通形态 / 删除的二次形态**共用同一个浮层**（不用 confirm()）；登录置灰看 passwordConfigured，解除登录看 passwordScope。 */
    function renderMenu() {
      const current = menu; closeMenu(); if (!current || !state.shell) return
      menu = current; const site = siteByName(current.name), fixed = siteFixed(site), hasPwd = !!site && site.passwordConfigured === true, hasSession = !!site && Boolean(site.passwordScope), node = Object.assign(document.createElement('div'), { className: 'menu' })
      node.innerHTML = current.confirm
        ? '<div class="warn">删除「' + esc(current.name) + '」？</div><button class="danger" data-menu="doRemove">删除</button><button data-menu="cancel">取消</button>'
        : '<button data-menu="open">打开</button><button data-menu="login"' + (hasPwd ? '' : ' disabled title="这个站没存密码"') + '>登录' + (hasPwd ? '' : '（未存密码）') + '</button><button data-menu="logout"' + (hasSession ? '' : ' disabled title="现在没有登录状态"') + '>解除登录</button>' + (fixed ? '' : '<button data-menu="remove">删除</button>')
      node.style.left = Math.max(4, Math.min(current.x, innerWidth - 190)) + 'px'; node.style.top = Math.max(4, Math.min(current.y, innerHeight - 170)) + 'px'; state.shell.appendChild(node); menuEl = node
    }
    function openMenu(name, x, y) { closeMenu(); menu = { name: name, x: x, y: y, confirm: false }; renderMenu() }
    function desktopBrowser() {   // 宿主侧要求 workspace 是非空字符串（1..4096）；这里固定一个，分区稳定、可预测。
      const desktop = globalThis.dshDesktop, browser = desktop && desktop.browser
      if (!browser || typeof browser.acquire !== 'function' || typeof browser.release !== 'function') { state.carrier = 'none'; state.carrierNote = desktop ? 'dshDesktop 里只有 protocolVersion=' + String(desktop.protocolVersion) + '，没有 browser（当前页面不是 dsh-app://app 主框架）' : '没有 globalThis.dshDesktop（当前页面不是桌面端）'; return null }
      state.carrier = 'desktop'; state.carrierNote = 'dsh-app://app 主框架，dshDesktop.browser 可用'; return browser
    }
    function activeTab() { for (const tab of state.tabs) if (tab.id === state.activeId) return tab; return null }
    function tabById(id) { for (const tab of state.tabs) if (tab.id === id) return tab; return null }
    function tabsValue() { return state.tabs.map(function (tab) { return { id: tab.id, url: tab.url || '', title: tab.title || '', active: tab.id === state.activeId } }) }

    // ---------- 外壳 UI：标签条 + 工具条 + 抽屉 + 网页区（纯 DOM；React 只用来占页签） ---------- 壳不用 React 画：它要能在"页签占位块"和"body 里的保活层"两处复用，纯 DOM 挂到哪儿都行。**关键：webview 上面不盖任何遮罩、不拦指针事件**——人要在里面直接点（验证码 / 扫码确认）。
    /** 样式表**缺失时**的最小兜底：只钉住保活层"不在文档流里、不在视口里"这一件事。
     *  没有它时（`library` 命令没到 / `args.css` 是空），`#dsh-wv-keep` 会以 `position:static` 的普通块堆在 `<body>` 末尾——
     *  真机实测（CDP）：x=0,y=870,w=973,h=571，把 `scrollHeight` 从 870 撑到 1441，页面因此可滚，
     *  滚 60–120px 时侧栏的「新会话」按钮就滑进固定的标题栏、压住「应用 / 编辑」。 */
    const MIN_CSS = '#dsh-wv-keep{position:fixed;left:-20000px;top:0;z-index:100;overflow:hidden}'
    /** 宿主下发的样式写进 `#dsh-webview-style`（**唯一入口**：buildShell 与 `library` 命令都走它；内容在宿主 `src/client-styles.js`）。
     *  **`<style>` 必须存在**：远端那份没到时写 MIN_CSS（返回值仍表示"写到的是不是宿主那份真样式"），
     *  并且不拿兜底去覆盖已经收到过的真样式（热重载后 buildShell 会带着上一次的 `state.css` 再走一遍这里）。 */
    function applyCss(css) {
      const real = typeof css === 'string' && css !== ''
      if (real) state.css = css
      const text = real ? css : (state.css || MIN_CSS)
      const style = document.getElementById('dsh-webview-style') || document.createElement('style')
      Object.assign(style, { id: 'dsh-webview-style', textContent: text }); if (!style.parentNode) (document.head || document.documentElement).appendChild(style); return real
    }
    function buildShell() {
      if (state.shell) return state.shell
      // 样式**每次都重写**：热重载 / 重装后 head 里还留着上一版的样式表（teardown 只摘外壳、不摘 style），只按"没有就插"来做，新 CSS 会被旧的一条永久顶掉——真机踩过：默认隐藏不生效、浮层照旧挡着界面。
      // 0.16.2：页面外壳固定为「文本行抽屉 + 关闭 ✕」，不依赖 HMR 内存态：每次挂载都以宿主下发的 CSS 重写样式、以本文件的 innerHTML 重画工具条。
      applyCss(state.css)   // 内容来自宿主：还没收到时 applyCss 会写 MIN_CSS 兜底（`<style>` 不许缺席），`library` 命令到了再整份顶掉
      const root = Object.assign(document.createElement('div'), { id: 'dsh-wv' })
      root.innerHTML = '<div class="strip"><button data-act="drawer" class="ghost" title="站点列表">☰</button><div class="tabs"></div><button data-act="new" class="ghost" title="新建页面">+</button></div>'
        + '<div class="bar"><button data-act="back" title="后退">←</button><button data-act="forward" title="前进">→</button><button data-act="reload" title="刷新">⟳</button><input class="addr" placeholder="输入网址后回车" spellcheck="false"><button data-act="expand" title="放大 / 还原">⤢</button><button data-act="close" title="收起（页面仍在，page_show 再显示）">✕</button></div><div class="body"><div class="drawer"></div><div class="frame"><div class="empty"></div></div></div>'
      ui.addr = root.querySelector('.addr'); state.strip = root.querySelector('.tabs'); state.drawerEl = root.querySelector('.drawer'); state.emptyEl = root.querySelector('.empty'); state.frame = root.querySelector('.frame')
      // 一个委托监听管所有按钮 / 标签 / 抽屉行（站点 · 入口 · 收藏 · 历史）：以后加按钮只改 innerHTML，不必再挂监听
      root.addEventListener('click', function (event) {
        const node = event.target && event.target.closest ? event.target.closest('[data-act],[data-tab],[data-close],[data-url],[data-fav],[data-view],[data-site],[data-menu],[data-addsite]') : null
        if (!node) return
        const closeId = node.getAttribute('data-close'), tabId = node.getAttribute('data-tab'), act = node.getAttribute('data-act'), addAct = node.getAttribute('data-addsite')
        // 小按钮先判：它在行里面，closest 命中的就是它自己（整行只负责"新开页"）
        const favUrl = node.getAttribute('data-fav'), rowUrl = node.getAttribute('data-url'), drawerView = node.getAttribute('data-view'), siteName = node.getAttribute('data-site'), menuAct = node.getAttribute('data-menu')
        if (closeId) { event.preventDefault(); event.stopPropagation(); void closeTab(closeId); return }
        if (tabId) { event.preventDefault(); setActive(tabId); return }
        if (menuAct !== null) {   // 右键菜单：删除走**同一个浮层的二次形态**，不用 confirm()；删除只把意图交回宿主
          event.preventDefault(); event.stopPropagation()
          const name = menu ? menu.name : '', site = siteByName(name)
          if (menuAct === 'open') { closeMenu(); openSite(name) }
          else if (menuAct === 'login') { closeMenu(); noteSiteUse(String((site && site.url) || ''), name); sendIntent('login', { site: name }) }   // 人明点登录：顺手记下"这个 host 用哪个账户"，下次同 host 就知道用谁
          else if (menuAct === 'logout') { closeMenu(); sendIntent('siteLogout', { site: name }) }
          else if (menuAct === 'remove') { if (menu) menu.confirm = true; renderMenu() }
          else if (menuAct === 'doRemove') { closeMenu(); sendIntent('siteRemove', { name: name }) }
          else closeMenu()
          return
        }
        if (addAct !== null) {   // 底部「＋ 添加站点」与内联表单：名称 / 地址都不为空才提交
          event.preventDefault()
          const name = String(formDraft.name || '').trim(), url = String(formDraft.url || '').trim()
          if (addAct === 'add') formOpen = true
          else if (addAct === 'save') {
            if (!url) { state.error = '地址不能为空（名称留空会自动用 域名（账号））'; renderDrawer(); return }
            sendIntent('siteAdd', { name: name, url: url, username: String(formDraft.username || '').trim() }); formOpen = false; formDraft = { name: '', url: '', username: '' }
          } else formOpen = false
          renderDrawer(); return
        }
        if (favUrl !== null) { event.preventDefault(); sendIntent('favorite', { url: favUrl }); return }
        if (drawerView) { event.preventDefault(); state.drawerView = drawerView === 'favorites' || drawerView === 'history' ? drawerView : 'sites'; renderDrawer(); return }   // 二级入口 / 「‹ 返回」：只切视图，不重开页面
        if (siteName !== null) { event.preventDefault(); openSite(siteName); return }   // 点站点行 = 交给宿主打开并登录（见 openSite）
        if (rowUrl) { event.preventDefault(); void createTab(rowUrl).catch(function (error) { state.error = messageOf(error); renderDrawer() }); return }
        if (!act) return
        event.preventDefault()
        const tab = activeTab(), el = tab && tab.element
        if (act === 'drawer') setDrawer(!state.drawer)
        else if (act === 'new') void createTab('').catch(function (error) { state.error = messageOf(error); renderDrawer() })
        else if (act === 'back') { if (el) try { el.goBack() } catch (error) { state.error = '后退失败：' + messageOf(error) } }
        else if (act === 'forward') { if (el) try { el.goForward() } catch (error) { state.error = '前进失败：' + messageOf(error) } }
        else if (act === 'reload') { if (!el || !el.isConnected) state.error = '还没有页面：先用 page_open 打开一个地址'; else try { el.reload() } catch (error) { state.error = '刷新失败：' + messageOf(error) } }
        else if (act === 'expand') { state.expanded = !state.expanded; layout() }
        else if (act === 'close') setShown(false)   // 人自己收起：等价于 page_hide
      })
      ui.addr.addEventListener('keydown', function (event) { if (event.key !== 'Enter') return; event.preventDefault(); void navigate(ui.addr.value) })
      // 右键站点行 = 弹操作菜单（打开 / 登录 / 解除登录 / 删除）：只有这一个浮层，点外面即关
      root.addEventListener('contextmenu', function (event) {
        const node = event.target && event.target.closest ? event.target.closest('[data-site]') : null
        if (!node) return
        event.preventDefault(); openMenu(String(node.getAttribute('data-site') || ''), event.clientX, event.clientY)
      })
      // 历史搜索：**只在本地按 url / title 过滤，不联网**；只重刷历史那一段，不整块重画（否则输入框会丢焦点）。表单输入只记账，重画时回填
      root.addEventListener('input', function (event) { const node = event.target; if (!node || !node.classList) return; const field = node.getAttribute('data-f'); if (field) { formDraft[field] = String(node.value || ''); return } if (!node.classList.contains('q')) return; state.q = String(node.value || ''); const box = root.querySelector('[data-hist]'); if (box) box.innerHTML = rows(historyList(), 'hist') })
      // 拖动排序：dragstart 记下站点名，dragover 只把高亮挪到目标行（**拖动过程绝不重排 DOM**：等宿主推新 library 再重画，才不会闪），drop 按"放下位置"算 0 基 toIndex 回传 siteMove
      const siteOf = function (event) { const node = event.target && event.target.closest ? event.target.closest('[data-site]') : null; return node && node.getAttribute('draggable') !== 'false' ? node : null }   // 固定站点（draggable="false"）不参与拖动
      root.addEventListener('dragstart', function (event) { const node = siteOf(event); if (!node) return; dragSite = String(node.getAttribute('data-site') || ''); try { event.dataTransfer.setData('text/plain', dragSite) } catch { /* 忽略 */ } })
      root.addEventListener('dragover', function (event) { const node = siteOf(event); if (!dragSite || !node || node.getAttribute('data-site') === dragSite) return; event.preventDefault(); markOver(node) })
      root.addEventListener('dragend', function () { dragSite = ''; markOver(null) })
      root.addEventListener('drop', function (event) {
        const node = siteOf(event), name = dragSite, rect = node ? node.getBoundingClientRect() : null
        dragSite = ''; markOver(null); if (!node || !name) return; event.preventDefault()
        const names = libSites().map(function (item) { return String(item.name || '') }), from = names.indexOf(name)
        let to = names.indexOf(String(node.getAttribute('data-site') || '')) + (event.clientY > rect.top + rect.height / 2 ? 1 : 0)   // 落在下半边 = 插到它后面
        if (to > from) to -= 1   // 被拖的那条先被摘掉，后面的下标要前移一位
        if (from < 0 || to < 0 || to === from) return
        sendIntent('siteMove', { name: name, toIndex: to })
      })
      state.shell = root
      // 建壳就把抽屉刷一次：重载后 0 页这条路径**不经过建页 / 关页**，只靠 syncChrome 会漏掉它（默认页正是那条路径自动开出来的）
      renderDrawer(); return root
    }
    function placeShell() {   // 把外壳挂进 body 里那个常驻保活层。**挂进 DOM ≠ 看得见**：可见与否只由 layout() 决定。
      const shell = buildShell()
      if (!state.box) {
        // 0.16.2：上一次插件实例（HMR 重挂 / 旧的热修界面）可能把同 id 的保活层留在 body 里。
        // 两个 `#dsh-wv-keep` 叠在一起时，旧层（半成品侧栏）会盖住新层：命令能通、但人看到的是旧 DOM。
        // 只摘**不属于本实例**的那些，再挂新的。
        for (const stale of Array.from(document.querySelectorAll('#dsh-wv-keep'))) {
          try { stale.remove() } catch { /* 忽略 */ }
        }
        const keep = Object.assign(document.createElement('div'), { id: 'dsh-wv-keep' })
        // 定位**同时写内联兜底**（宿主那份 CSS 没到 / 还没收到时也算数）：`position:static` 的块级元素会堆进 body 流、
        // 把页面撑高（真机实测 scrollHeight 870 → 1441，滚 60–120px 就压住侧栏按钮）。下面这几条与
        // `src/client-styles.js` 的第一条规则同值，layout() 之后只覆盖 left/top/width/height。
        Object.assign(keep.style, { position: 'fixed', left: '-20000px', top: '0px', width: '640px', height: '480px', zIndex: '100', overflow: 'hidden' })
        keep.appendChild(shell); document.body.appendChild(keep); state.box = keep
      }
      if (!state.listening) { state.listening = true; window.addEventListener('resize', layout); document.addEventListener('scroll', layout, true); document.addEventListener('pointerdown', closeMenuOnDown, true) }
      return shell
    }
    function renderTabs() {
      if (!state.strip) return
      state.strip.innerHTML = state.tabs.map(function (tab) {
        const label = tab.title || tab.url || '新页面'; return '<div class="tab' + (tab.id === state.activeId ? ' on' : '') + '" data-tab="' + esc(tab.id) + '" title="' + esc(tab.url || label) + '"><span class="t">' + esc(label) + '</span><span class="x" data-close="' + esc(tab.id) + '" title="关闭">×</span></div>'
      }).join('')
    }
    /** 抽屉**默认只平铺站点**；收藏 / 历史是二级入口（点进去才看列表，像浏览器）。库数据来自宿主下发的 `library`，老的 `sites` 命令仍兼容。 */
    function libSites() { const lib = state.library; return (lib && Array.isArray(lib.sites) && lib.sites) || state.sites || [] }
    function libFavorites() { const lib = state.library; return (lib && Array.isArray(lib.favorites) && lib.favorites) || [] }
    function libHistory() { const lib = state.library; return (lib && Array.isArray(lib.history) && lib.history) || state.recent || [] }   // 老宿主没发 library 时退回本机「最近打开」（同样是 {url,title,at}）
    /** 一行 = 一个可点开的地址 + 右侧一个小按钮（☆★）；行与按钮各自带 data-*，由上面那个委托分派。`cls` = 额外类名（fixed / add）。 */
    function row(attrs, title, sub, extra, cls) { return '<div class="site' + (cls ? ' ' + cls : '') + '"' + attrs + ' title="' + esc(sub) + '"><span class="n">' + esc(title) + '</span><span class="u">' + esc(sub) + '</span>' + (extra || '') + '</div>' }
    /** 历史：**只在本地**按 url / 标题过滤、按时间倒序（不联网）。 */
    function historyList() {
      const q = String(state.q || '').toLowerCase(), stamp = function (item) { const t = typeof item.at === 'number' ? item.at : Date.parse(String(item.at || '')); return Number.isFinite(t) ? t : 0 }
      return libHistory().filter(function (item) { return !q || (String(item.url || '') + ' ' + String(item.title || '')).toLowerCase().indexOf(q) >= 0 }).sort(function (a, b) { return stamp(b) - stamp(a) })
    }
    /** 三种列表共用这一份渲染：mode = site（**没有行内常驻按钮**，操作走右键菜单；非固定行可拖动排序）/ hist（☆ 收藏）/ fav（★ 取消收藏）；空就是一行灰字。 */
    function rows(list, mode) {
      const empty = mode === 'site' ? '还没有站点（宿主未提供）' : mode === 'hist' ? (state.q ? '没有匹配的历史（搜索只在本地按 url / 标题过滤）' : '还没有历史') : '还没有收藏（点历史右侧的 ☆）'
      if (!list || list.length === 0) return '<div class="u">' + esc(empty) + '</div>'
      return list.map(function (item) {
        const url = String(item.url || ''), attr = ' data-url="' + esc(url) + '"'   // 整行点开 = 新开一页
        if (mode === 'site') { const fixed = siteFixed(item); return row(attr + ' data-site="' + esc(item.name || '') + '" draggable="' + (fixed ? 'false' : 'true') + '"', item.name || url || '未命名', item.username || url, fixed ? '<span class="fx">固定</span>' : '', fixed ? 'fixed' : '') }
        if (mode === 'hist') return row(attr, item.title || url, url, '<button class="mini" data-fav="' + esc(url) + '" title="收藏">☆</button>')
        return row(attr, item.title || url, url + (item.note ? ' · ' + item.note : ''), '<button class="mini" data-fav="' + esc(url) + '" title="取消收藏">★</button>')
      }).join('')
    }
    /** 站点列表底部：`＋ 添加站点`（点开 = **同一位置**展开内联表单；不用 prompt()，也不新建弹窗）。 */
    function addBlock() {
      if (!formOpen) return '<div class="site add" data-addsite="add" title="添加一个站点">＋ 添加站点</div>'
      return '<div class="form"><input data-f="name" placeholder="名称（留空 = 域名（账号））" spellcheck="false" value="' + esc(formDraft.name) + '"><input data-f="url" placeholder="地址（必填，如 https://example.com）" spellcheck="false" value="' + esc(formDraft.url) + '"><input data-f="username" placeholder="账号（可选）" spellcheck="false" value="' + esc(formDraft.username) + '"><div class="acts"><button data-addsite="save">保存</button><button data-addsite="cancel">取消</button></div></div>'
    }
    /** 二级入口行（收藏夹 / 历史记录）：整行可点、右侧数量 + ›，视觉沿用 `.site`。 */
    function entry(view, label, count) { return '<div class="site entry" data-view="' + view + '" title="' + esc(label) + '"><span class="n">' + esc(label) + '</span><span class="c">(' + count + ') ›</span></div>' }
    /** 抽屉开 / 关的唯一入口（工具条 ☰ 与宿主下发的 `drawer` 命令都走它）：不动当前视图。 */
    function setDrawer(open) { state.drawer = open === true; if (state.drawerEl) state.drawerEl.className = 'drawer' + (state.drawer ? ' open' : ''); layout(); renderDrawer(); return state.drawer }
    /** 抽屉唯一渲染入口：按 `state.drawerView` 分支——sites 平铺站点 + 添加行 + 两个入口；favorites / history 是二级页，顶上一行「‹ 返回」+ 标题。 */
    function renderDrawer() {
      if (!state.drawerEl) return
      const focused = document.activeElement
      if (focused && focused.classList && (focused.classList.contains('q') || focused.getAttribute('data-f') !== null)) return   // 正在打字（历史搜索 / 添加站点表单）：别把人正在输入的框重画掉
      closeMenu()   // 重画抽屉时把右键菜单一并收起：同一时刻只有一个菜单，也不会留下指向旧站点的菜单
      const view = state.drawerView, parts = []
      if (view === 'favorites' || view === 'history') {
        parts.push('<div class="h"><button data-view="sites" title="返回站点列表">‹ 返回</button><span>' + (view === 'history' ? '历史记录' : '收藏夹') + '</span></div>')
        if (view === 'history') parts.push('<input class="q" spellcheck="false" placeholder="搜索历史（url / 标题）" value="' + esc(state.q) + '"><div data-hist>' + rows(historyList(), 'hist') + '</div>')
        else parts.push(rows(libFavorites(), 'fav'))
      } else parts.push('<div class="h">站点</div>', rows(libSites(), 'site'), addBlock(), entry('favorites', '收藏夹', libFavorites().length), entry('history', '历史记录', libHistory().length))
      // 底部状态行：登录 / 收藏的回话、以及任何失败原文（state.error）都显示在这里
      parts.push('<div class="note">' + esc(state.error || state.phase || '') + '</div>')
      state.drawerEl.innerHTML = parts.join('')
      if (state.emptyEl) state.emptyEl.className = 'empty'   // 不再有 0 页空状态卡片：默认页会自动开出来（见 pollLoop 的闸门）
    }
    /** 客户端**不能主动调宿主**（只有宿主下发的 poll 命令这一条下行，report 是回传）：所以点「登录」/「收藏」只把意图记进 `state.pending`，再由既有的 report 通道原样交回宿主；宿主下一次 poll 才会下发真正的 login / favorite 命令，ok 为假时由 handleCommand 写进状态行。**不另发明第二套通道。** */
    function sendIntent(cmd, args) {
      if (state.service === null) { state.error = '宿主还没连上（意图已排队：' + cmd + '）'; renderDrawer(); return state.pending }
      state.pending = { cmd: cmd, args: args }; state.error = null; state.phase = '意图已交给宿主：' + cmd + ' ' + JSON.stringify(args)
      renderDrawer(); void safeReport(state.service, { id: 'intent-' + Date.now(), ok: true, error: null, value: { intent: state.pending } })
      return state.pending
    }
    /** 点站点行 = **交给宿主打开并登录**（0.8.1）：客户端不再自己 `createTab`（那要多算一次账户、还要赌库数据已经到，点下去常常只剩登录页）；宿主接住 `openSite` 意图后跑的是 `page_open` 同一份实现（打开 → 会话恢复 → 恢复不了就自动登录）。 */
    const autoLoginAt = new Map(), siteLastUsed = new Map()   // 自动登录的节流表 / "这个 host 最近用过哪个账户"（站点是账户级的，见 pickSite）
    function openSite(name) { sendIntent('openSite', { name: name }); state.phase = '正在打开并登录…'; renderDrawer() }

    /**
     * 0.16.1：把"上次开着的页签"交给宿主恢复。**故意不走 `state.pending`**：
     * `pending` 是给"宿主认领后会下发同名命令"的意图用的，而 `restoreTabs` 不会有同名命令回来；
     * 挂在 pending 上会导致每次 poll 都重发（或挡住后面的意图）。这里一次性 report 就行。
     */
    function sendRestoreTabsIntent(tabs) {
      if (state.service === null) return null
      const intent = { cmd: 'restoreTabs', args: { tabs: tabs } }
      void safeReport(state.service, { id: 'intent-restore-' + Date.now(), ok: true, error: null, value: { intent: intent } })
      return intent
    }

    function syncChrome() {
      const tab = activeTab(); if (ui.addr && document.activeElement !== ui.addr) ui.addr.value = (tab && tab.url) || ''; renderTabs(); renderDrawer()
    }
    function sizeWebview(tab) {   // 给 `<webview>` 写**内联 px** 尺寸，再手动抖一下（−1 再 +1）：guest 的视口不会自己跟上，必须制造一次真实变化。
      const element = tab && tab.element, frame = state.frame; if (!element || !frame || !element.isConnected) return null
      const rect = frame.getBoundingClientRect(), width = Math.max(1, Math.round(rect.width)), height = Math.max(1, Math.round(rect.height))
      element.style.width = width + 'px'; element.style.height = Math.max(1, height - 1) + 'px'; element.style.borderRadius = state.expanded ? '0px' : '12px'
      if (state.nudge) cancelAnimationFrame(state.nudge); state.nudge = requestAnimationFrame(function () {
        state.nudge = requestAnimationFrame(function () { state.nudge = 0; if (tab.element) tab.element.style.height = height + 'px' })
      })
      return { width: width, height: height }
    }
    function layout() {   // 对齐到页签内容区域（fixed + 内联 px）：本页签激活 + 未收起 + 量到过区域，才可见；否则挪出视口。
      const keep = state.box, pane = state.paneNode; if (!keep) return null
      if (pane && pane.isConnected) {
        const rect = pane.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) state.paneRect = { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
      }
      const area = state.paneRect, visible = state.active === true && state.shown === true && area !== null
      // 外壳得像"长在内容区里"的一块面板：顶边让开宿主页签栏（量不到就落 PAD_TOP），左右各留 PAD_X，**只有放大时才右留 96**（那才可能被系统按钮压住）
      state.tabBottom = visible ? tabStripBottom() : null
      if (visible && state.expanded) { keep.style.left = '0px'; keep.style.top = '0px'; keep.style.width = Math.max(1, innerWidth) + 'px'; keep.style.height = Math.max(1, innerHeight) + 'px' }
      else if (visible) { const top = state.tabBottom === null ? area.top + PAD_TOP : Math.max(area.top, state.tabBottom) + 6; keep.style.left = (area.left + PAD_X) + 'px'; keep.style.top = top + 'px'; keep.style.width = Math.max(1, area.width - PAD_X * 2) + 'px'; keep.style.height = Math.max(1, area.top + area.height - top) + 'px' }
      else { keep.style.left = '-20000px'; keep.style.top = '0px'; if (area) { keep.style.width = Math.max(1, area.width - PAD_X * 2) + 'px'; keep.style.height = Math.max(1, area.height - PAD_TOP) + 'px' } }
      if (keep) keep.classList.toggle('exp', state.expanded === true); if (state.shell) state.shell.classList.toggle('exp', state.expanded === true)
      if (!visible) return null
      sizeWebview(activeTab()); return area
    }
    function watchPane(node) {   // 页签组件挂上：记下占位块、盯住它的尺寸变化，然后对位。
      state.paneNode = node; state.active = true
      // 进入页签就露出网页，但**使用者主动收起过就不再自动弹**（跨会话共用外壳，弹回来很烦）。
      state.shown = state.userHidden !== true; placeShell(); if (state.observer && typeof state.observer.disconnect === 'function') state.observer.disconnect()
      if (typeof ResizeObserver === 'function') { state.observer = new ResizeObserver(function () { layout() }); state.observer.observe(node) }; layout()
    }
    function unwatchPane() {   // 页签组件卸载（人切到「对话」/「Git」/「飞书」了）：只标记"不激活"，**不动 webview**。
      state.active = false
      if (state.observer && typeof state.observer.disconnect === 'function') state.observer.disconnect(); state.observer = null; state.paneNode = null; layout()
    }
    function setShown(shown) {   // 显示 / 收起。**默认显示**（页签里就该看见网页）；收起只把保活层挪出视口，页面照常活着。
      state.shown = shown === true
      // 收起时**一并退出放大**，并记住"是使用者主动收起的"：外壳所有会话共用，只收起不回退的话，切到别的会话再回来会被 watchPane 自动显示成全屏（2026-11-04 反馈）。
      if (!state.shown) { state.expanded = false; state.userHidden = true } else state.userHidden = false
      state.phase = state.shown ? '已显示' : '已收起'; layout(); return state.shown
    }
    /** 地址栏回车：没写协议就补 https://（页面里点出来的链接不走这里，那边是原样的）。 */
    async function navigate(raw) {
      const typed = String(raw || '').trim(); if (!typed) return
      const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : 'https://' + typed
      try { const page = await runCommand({ cmd: 'open', args: { url } }); state.error = null; autoLoginFor(String((page && page.url) || url), activeTab()) } catch (error) { state.error = messageOf(error) }   // 地址栏进来也走自动登录（没有"哪条站点"的上下文，按 pickSite 的 ②③ 判）
      state.phase = state.error ? '打开失败' : '已加载'
    }
    /** 找宿主那个「网站」页签按钮：只有这一套找法（可见文本命中 + className 含 tab）；`tabStripBottom()` 量下沿、`activateTab()` 点它都用它。 */
    function findTabButton() { for (const button of document.querySelectorAll('button')) { const text = String(button.textContent || '').trim(); if (!text || text.length > 12 || String(button.className || '').indexOf('tab') < 0) continue; if (text === TAB_LABEL) return button } return null }
    /** 页签栏下沿（px）；量不到给 null，调用方退回 `paneRect.top + PAD_TOP`。 */
    function tabStripBottom() { const button = findTabButton(), rect = button && button.getBoundingClientRect ? button.getBoundingClientRect() : null; return rect && rect.height > 0 ? Math.round(rect.bottom) : null }
    /** 尽力把页签切到「网站」：宿主没有公开"程序化激活页签"的接口（`openView` 只在 View 渲染之后才拿得到，切走时正好没有），所以这是 **best-effort**：点一下那个按钮，再等占位块出现；点不到就如实返回 false。 */
    async function activateTab() {
      const labels = [], target = findTabButton(); if (state.active) return { ok: true, labels: labels }; placeShell()
      for (const button of document.querySelectorAll('button')) { const text = String(button.textContent || '').trim(); if (text && text.length <= 12 && String(button.className || '').indexOf('tab') >= 0) labels.push(text) }
      if (target) target.click()
      for (let i = 0; i < 30 && state.active !== true; i++) await new Promise(function (resolve) { setTimeout(resolve, 50) })
      return { ok: state.active === true, labels: labels.slice(0, 12) }
    }    /** 释放租约 + 摘掉元素与外壳（唯一清理入口；重复调用安全）。 */
    async function teardown(reason) {
      const browser = globalThis.dshDesktop && globalThis.dshDesktop.browser, leases = state.tabs.map(function (tab) { return tab.lease }).filter(Boolean); if (state.listening) { state.listening = false; window.removeEventListener('resize', layout); document.removeEventListener('scroll', layout, true); document.removeEventListener('pointerdown', closeMenuOnDown, true) }
      closeMenu(); formOpen = false; formDraft = { name: '', url: '', username: '' }; if (state.observer && typeof state.observer.disconnect === 'function') state.observer.disconnect()
      state.observer = null; if (state.nudge) { cancelAnimationFrame(state.nudge); state.nudge = 0 }; for (const tab of state.tabs) if (tab.pane && tab.pane.isConnected) { try { tab.pane.remove() } catch { /* 忽略 */ } }
      for (const node of [state.box, state.shell]) if (node && node.isConnected) { try { node.remove() } catch { /* 忽略 */ } }      Object.assign(state, { tabs: [], activeId: null, drawer: false, box: null, shell: null, frame: null, strip: null, drawerEl: null, emptyEl: null, paneNode: null, active: false, service: null, pending: null, phase: reason || '已释放' })
      for (const lease of leases) if (browser && typeof browser.release === 'function') { try { await browser.release(lease) } catch (error) { state.error = 'release 失败：' + messageOf(error) } }
    }
    function withTimeout(promise, ms, message) { return new Promise(function (resolve, reject) { const timer = setTimeout(function () { reject(new Error(message)) }, ms); Promise.resolve(promise).then(function (value) { clearTimeout(timer); resolve(value) }, function (error) { clearTimeout(timer); reject(error) }) }) }
    function attachDiagnosis(element) {   // "附着到哪一步了"的证据：webview 自己在 dom-ready 之前调用多数方法都会抛错，抛的是什么正好说明它处于哪个状态——比只说"没有 dom-ready"有用得多。
      try { return typeof element.getWebContentsId !== 'function' ? '元素上没有 getWebContentsId 方法' : 'getWebContentsId()=' + element.getWebContentsId() } catch (error) { return 'getWebContentsId 抛出：' + messageOf(error) }
    }
    function pageInfo(tab) {
      const element = tab && tab.element; if (element && element.isConnected) {   // 元素还没就绪就用上一次的（catch 里什么都不做）
        try { const url = typeof element.getURL === 'function' ? element.getURL() : '', title = typeof element.getTitle === 'function' ? element.getTitle() : ''; if (typeof url === 'string' && url) tab.url = url; if (typeof title === 'string' && title) tab.title = title } catch { /* 忽略 */ }
      }
      syncChrome(); return { url: (tab && tab.url) || '', title: (tab && tab.title) || '' }   // 读不到就退回上一次的
    }
    /** 造并附着一个 webview。顺序不能变：先 `acquire` 拿租约 → 四个属性（name / partition / src）**全部设好** → 再挂进 DOM（`will-attach-webview` 在这一刻校验）→ 等 `dom-ready`（主进程也是在 dom-ready 时把 guest 认领给租约，之后才允许 loadURL）。 */
    async function attachGuest(tab) {
      const browser = desktopBrowser(); if (browser === null) throw new Error('不支持：' + state.carrierNote)
      placeShell(); state.phase = 'acquire 中'; let lease = null
      try {
        const reservation = await browser.acquire(WORKSPACE), partition = reservation && reservation.partition; lease = reservation && reservation.lease
        if (typeof lease !== 'string' || typeof partition !== 'string') { lease = null; throw new Error('acquire 的返回值不是 {lease, partition}：' + JSON.stringify(reservation)) }
        tab.lease = lease; tab.partition = partition; state.phase = '已拿租约，等附着'; const element = document.createElement('webview')
        element.setAttribute('name', lease); element.setAttribute('partition', partition); element.setAttribute('useragent', navigator.userAgent.replace(/ @deepseek-ai\/\S+/g, '').replace(/ Electron\/\S+/g, '')); element.setAttribute('src', 'about:blank#' + lease); tab.element = element   // 实测：① 给 partition 加 persist: 前缀会被主进程的 will-attach-webview 拦下（10 秒无 dom-ready）；② UA 必须去掉 `@deepseek-ai/dsh-desktop/x` 与 `Electron/y` 两段——DeepSeek 会因此弹「使用环境异常」
        const domReady = new Promise(function (resolve, reject) {   // 卡在"附着"这一环时，元素自身的状态是最有力的证据：没附着 / 附着但没就绪
          const timer = setTimeout(function () { reject(new Error('webview 10 秒内没有 dom-ready：多半是 will-attach-webview 把附着拦下了（src / partition / 租约三者不匹配，或租约已用过）。诊断：' + attachDiagnosis(element))) }, 10000)
          element.addEventListener('dom-ready', function () { clearTimeout(timer); resolve() }, { once: true })
        })
        // 地址框与占位块靠这些事件更新——**不用定时器轮询 webview 状态**
        const onUrl = function (event) { if (event && event.url) { tab.url = String(event.url); syncChrome(); saveTabs() } }
        element.addEventListener('did-start-loading', function () { tab.loading = true; state.phase = '加载中' }); element.addEventListener('did-stop-loading', function () { tab.loading = false; state.phase = '就绪'; pageInfo(tab) })
        element.addEventListener('page-title-updated', function (event) { if (event && event.title) { tab.title = String(event.title); renderTabs() } }); element.addEventListener('did-navigate', onUrl); element.addEventListener('did-navigate-in-page', onUrl)
        // **附着之前**就把内联 px 尺寸写好：guest 的视口在附着那一刻就定型，之后再改只跟宽度、高度会一直停在 Electron 的默认值 150px（实测：元素 640×448，页面 innerHeight 恒为 150）。
        const box = state.frame.getBoundingClientRect()
        element.style.cssText = 'position:absolute;left:0;top:0;display:flex;border:0;background:#fff;border-radius:12px;overflow:hidden;width:' + Math.max(1, Math.round(box.width)) + 'px;height:' + Math.max(1, Math.round(box.height)) + 'px'
        tab.pane.appendChild(element); sizeWebview(tab)   // 附着了再走一次正常路径（对位 + 抖动）
        await domReady
        tab.ready = true; state.phase = 'webview 已就绪'; layout()
        return element
      } catch (error) {
        // 半路失败也要把租约还回去，否则一个一次性租约就白占了
        tab.ready = false
        if (tab.element && tab.element.isConnected) { try { tab.element.remove() } catch { /* 忽略 */ } }
        tab.element = null; tab.lease = null; if (lease && typeof browser.release === 'function') { try { await browser.release(lease) } catch { /* 清理失败不覆盖原始错误 */ } }
        throw error
      }
    }
    function ensureGuest(tab) {
      if (tab.ready && tab.element && tab.element.isConnected) return Promise.resolve(tab.element); if (tab.pending) return tab.pending
      // 元素被摘掉过（插件重挂）：租约是一次性的，不能复用，重新 acquire 一个
      if (tab.element && !tab.element.isConnected) {
        const oldLease = tab.lease, browser = globalThis.dshDesktop && globalThis.dshDesktop.browser
        try { tab.element.remove() } catch { /* 忽略 */ }; tab.element = null; tab.lease = null; tab.ready = false
        try { if (oldLease && browser) void browser.release(oldLease) } catch { /* 忽略 */ }
      }      tab.pending = attachGuest(tab).finally(function () { tab.pending = null }); return tab.pending
    }
    async function createTab(url, siteName) {   // `siteName` = 这一页是从哪条站点打开的（账户级站点的"身份"，见 pickSite）
      const browser = desktopBrowser(); if (browser === null) throw new Error('不支持：' + state.carrierNote)
      placeShell(); const id = 't' + (++state.seq), pane = Object.assign(document.createElement('div'), { className: 'pane off' }); state.frame.appendChild(pane)
      const tab = { id: id, url: url || '', site: String(siteName || ''), title: '', loading: false, lease: null, partition: null, element: null, pane: pane, ready: false, pending: null }; state.tabs.push(tab); setActive(id)
      try { await ensureGuest(tab); if (url) await loadUrl(tab.element, url) } catch (error) { if (!tab.ready) await closeTab(id); throw error }
      pageInfo(tab); if (tab.url && tab.url.indexOf('about:blank') !== 0) rememberRecent(tab.url, tab.title); layout()   // 空白页（about:blank#租约）不算"最近打开"
      saveTabs()
      autoLoginFor(tab.url || url, tab); return tab   // 新页落到某个已知站点时自动登录（`tab_new` / 抽屉历史 / 恢复最近一页都从 createTab 进来）
    }
    async function closeTab(id) {
      const index = state.tabs.findIndex(function (tab) { return tab.id === id }); if (index < 0) return false
      const tab = state.tabs[index], browser = globalThis.dshDesktop && globalThis.dshDesktop.browser; state.tabs.splice(index, 1); try { tab.pane.remove() } catch { /* 忽略 */ }
      if (tab.lease && browser && typeof browser.release === 'function') { try { await browser.release(tab.lease) } catch (error) { state.error = 'release 失败：' + messageOf(error) } }
      if (state.activeId === id) { const next = state.tabs[Math.max(0, index - 1)]; state.activeId = next ? next.id : null }
      setActive(state.activeId); saveTabs(); return true
    }
    function setActive(id) {
      state.activeId = id; for (const tab of state.tabs) tab.pane.className = 'pane' + (tab.id === id ? '' : ' off'); const tab = activeTab()
      state.lastUrl = tab ? tab.url : null; state.title = tab ? tab.title : ''; state.loading = tab ? tab.loading === true : false; syncChrome(); layout()
      saveTabs()
    }
    /** loadURL 之后等一次 `did-finish-load`；失败要带上 Electron 给的原文。 */
    function loadUrl(element, url) {
      return new Promise(function (resolve, reject) {
        let settled = false
        const names = ['did-finish-load', 'did-fail-load', 'render-process-gone']
        const done = function (fn, value) {   // 只认第一次结果：四个事件都会来
          if (settled) return; settled = true; clearTimeout(timer); for (const name of names) element.removeEventListener(name, onEvent); fn(value)
        }
        const onEvent = function (event) {   // 附着时那次 about:blank 导航也会 did-finish-load：那不叫"页面加载完了"，继续等真正的目标
          if (event.type === 'did-finish-load') return (element.getURL() || '').indexOf('about:blank') === 0 ? undefined : done(resolve)
          if (event.type === 'render-process-gone') return done(reject, new Error('webview 的渲染进程没了（render-process-gone）'))
          return done(reject, new Error('did-fail-load：' + (event.errorDescription || '未知原因') + '（code=' + (event.errorCode !== undefined ? event.errorCode : '?') + '，url=' + (event.validatedURL || url) + '）'))
        }
        const timer = setTimeout(function () { done(reject, new Error('20 秒内没有 did-finish-load：loadURL 之后页面没加载完')) }, 20000); for (const name of names) element.addEventListener(name, onEvent)
        try { const maybe = element.loadURL(url); if (maybe && typeof maybe.catch === 'function') maybe.catch(function () {}) }   // loadURL 的 rejection 与 did-fail-load 是同一件事：吞掉，由事件给出更完整的原文
        catch (error) { done(reject, new Error('loadURL 同步抛出：' + messageOf(error))) }
      })
    }
    function readState(args) {   // `state` 不碰网络、也不要求 webview 已经建好：没打开过页面时给空值而不是报错。
      const tab = activeTab(), info = pageInfo(tab), r = state.box && state.box.getBoundingClientRect ? state.box.getBoundingClientRect() : null, w = tab && tab.element && tab.element.getBoundingClientRect ? tab.element.getBoundingClientRect() : null
      const out = {
        url: String(info.url || ''), title: String(info.title || ''), loading: state.loading === true, tabs: tabsValue(), activeId: state.activeId, drawer: state.drawer === true, drawerView: state.drawerView,
        note: String(state.error || state.phase || ''), sites: libSites().length, partition: tab && tab.partition ? String(tab.partition) : '', panel: r ? { visible: state.active === true && state.shown === true && state.paneRect !== null, tabActive: state.active === true, shown: state.shown === true,
          width: Math.round(r.width), height: Math.round(r.height), left: Math.round(r.left), top: Math.round(r.top), tabBottom: state.tabBottom === undefined ? null : state.tabBottom,
          pane: state.paneRect, empty: state.emptyEl !== null && String(state.emptyEl.className).split(' ').indexOf('on') >= 0, recent: state.recent.slice(0, 3).map(function (item) { return item.url }), webview: w ? { width: Math.round(w.width), height: Math.round(w.height), radius: getComputedStyle(tab.element).borderRadius } : null } : null,
      }
      if (args && args.debug === true) out.debug = { page: innerWidth + 'x' + innerHeight, keep: state.box ? state.box.getAttribute('style') : '', webview: w ? tab.element.getAttribute('style') : '' }; return out
    }    async function runCommand(command) {   // 一次命令的完整执行：按命令名分派 → 返回协议规定的 value 形状。
      const cmd = String((command && command.cmd) || ''), args = command && typeof command.args === 'object' && command.args !== null ? command.args : {}
      if (cmd === 'state') return readState(args)
      // 显示 / 收起：只碰保活层，**不要求 webview 就绪**（还没打开过页面时也能先把页签内容摆出来）
      if (cmd === 'hide') { placeShell(); setShown(false); return { ok: true, visible: false, tabActive: state.active === true } }
      if (cmd === 'drawer') { placeShell(); return { open: setDrawer(args.open === true) } }   // 工具面（page_drawer）开 / 关抽屉用：只看 / 收起，**不动当前视图**
      if (cmd === 'show') {
        const url = typeof args.url === 'string' ? args.url.trim() : '', page = url ? await runCommand({ cmd: 'open', args: { url } }) : null
        placeShell(); setShown(true); const tab = await activateTab(), info = pageInfo(activeTab())   // 读**当前活动页**：state.title / lastUrl 只是 setActive 那一刻的快照，页面加载完不会跟着变
        layout(); return { ok: true, visible: tab.ok && state.shown === true, tabActive: tab.ok, tabs: tab.labels, url: String((page && page.url) || info.url || ''), title: String((page && page.title) || info.title || '') }
      }
      if (cmd === 'tabs') return { tabs: tabsValue(), activeId: state.activeId }   // 多页：标签条 / 抽屉都读这一份；宿主命令没到之前，客户端自己也能跑
      if (cmd === 'sites') { if (Array.isArray(args.sites)) { state.sites = args.sites; renderDrawer() } return { sites: state.sites } }
      if (cmd === 'notice') { state.error = String(args.text || ''); renderDrawer(); return { ok: true } }   // 宿主推来的人话提示（登录结果等），进状态行
      if (cmd === 'library') {   // 抽屉三块的唯一数据源：{ sites, favorites, history }；老的 `sites` 命令仍兼容（只发站点）
        const pick = function (name) { return Array.isArray(args[name]) ? args[name] : [] }
        state.library = { sites: pick('sites'), favorites: pick('favorites'), history: pick('history') }; if (Array.isArray(args.sites)) state.sites = args.sites
        applyCss(args.css)   // 样式表就搭这条命令一起下发（宿主 `src/client-styles.js`）：每次都给，客户端每次都重写
        renderDrawer(); return { ok: true, sites: state.library.sites.length, favorites: state.library.favorites.length, history: state.library.history.length }
      }
      if (cmd === 'tab_new') { const tab = await createTab(typeof args.url === 'string' ? args.url : ''); return { ok: true, id: tab.id, url: tab.url, title: tab.title, tabs: tabsValue(), activeId: state.activeId } }
      if (cmd === 'tab_close') { const id = String(args.id || ''); if (!(await closeTab(id))) throw new Error('没有这个页：' + id); return { ok: true, activeId: state.activeId, count: state.tabs.length, tabs: tabsValue() } }
      if (cmd === 'tab_switch') {
        const id = String(args.id || ''); if (!tabById(id)) throw new Error('没有这个页：' + id)
        setActive(id); const info = pageInfo(activeTab()); return { ok: true, activeId: state.activeId, url: info.url, title: info.title, tabs: tabsValue() }
      }
      if (cmd === 'open') {
        const url = typeof args.url === 'string' ? args.url : ''; if (!url) throw new Error('命令里没有 url')
        state.error = null; state.phase = 'loadURL ' + url; let tab = activeTab(); if (!tab || args.newTab === true) tab = await createTab(url)
        else { await ensureGuest(tab); tab.url = url; await loadUrl(tab.element, url); pageInfo(tab); autoLoginFor(tab.url || url, tab) }   // 在**已有页**上打开（page_open 复用当前页）也走自动登录
        state.phase = '已加载'; if (tab.url) rememberRecent(tab.url, tab.title); return { ok: true, id: tab.id, url: tab.url, title: tab.title, tabs: tabsValue(), activeId: state.activeId }
      }
      let tab = activeTab(); if (!tab) tab = await createTab('')   // 其余命令都作用于**当前活动页**：没有页就先建一个空白页
      const element = await ensureGuest(tab)
      // 其余命令都带脚本：`eval` 用 args.code，页面语义命令用宿主拼好的 command.script
      const code = cmd === 'eval' ? String(args.code || '') : String(command.script || '')
      if (!code) throw new Error(cmd === 'eval' ? '命令里没有 code' : `命令缺少 script（宿主与客户端版本不匹配）：${cmd}`)
      state.phase = cmd + ' 执行中'; const raw = await withTimeout(element.executeJavaScript(code, true), 15000, cmd + ' 15 秒没有返回'); state.phase = cmd + ' 完成'
      return cmd === 'eval' ? { value: jsonSafe(raw) } : (jsonSafe(raw) || {})
    }

    // ---------- 页签（React 只做两件事：占一个位置、报"我被激活 / 卸载了"） ---------- 占位块**始终可见**：保活层盖在它上面时人被挡住的就是它；收起后它露出"点这里显示"。所以这里不需要任何 state 驱动重画——页面本来就不在 React 树里。
    const PANE_STYLE = { flex: '1 1 auto', minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, color: 'var(--dsw-alias-label-secondary, inherit)' }
    function makeView() {
      return function WebviewTab() {
        const h = React.createElement, host = React.useRef(null)   // 占位块的 ref：只用来量矩形
        // 挂载 = 本页签被激活（宿主只渲染选中的那个），卸载 = 人切走了。**页面不在这里**，所以不受影响。
        React.useEffect(function () { if (host.current) watchPane(host.current); return function () { unwatchPane() } }, [])
        return h('div', { ref: host, className: 'dsh-wv-pane', style: PANE_STYLE }, h('button', { type: 'button', onClick: function () { placeShell(); setShown(true) } }, '网页已收起，点这里显示'))
      }
    }

    // ---------- 长轮询：宿主挂住调用，命令一到立刻返回 ---------- **不用 setInterval 驱动**：页面被最小化 / 遮住时 Chromium 把定时器节流到每分钟一次（真机实测：恰好 60 秒），那样"命令领走了、半分钟不吭声"，看着像卡死。
    const POLL_HOLD_MS = 15000; let loopRunning = false, loopStopped = false
    let autoRestored = false   // 重载后自动恢复最近一页的**模块级闸门**：整个生命周期只放行一次，绝不每次轮询都开页。
    async function safeReport(service, payload) {   // 回传也必须**有界**：report 自己挂住的话，工具那边只会看到"没回话"，等于把真相埋了。
      try { await withTimeout(service.report(payload), 5000, 'report 5 秒没有返回'); return true } catch (error) { state.error = 'report 回传失败：' + messageOf(error); return false }
    }
    async function handleCommand(service, command) {
      if (!command || typeof command !== 'object') return; const commandId = command.id; let reported = false
      // 看门狗：任何一环卡住（不抛也不返回）时，25 秒后带上**当前阶段**回话一次。工具的等待上限是 30 秒（page_open 45 秒），所以这条一定先到——
      const watchdog = setTimeout(function () {
        if (reported) return; reported = true; state.error = '卡住：' + state.phase
        void safeReport(service, { id: commandId, ok: false, value: null, error: '客户端卡住了（25 秒）：阶段=' + state.phase + (state.lastUrl ? '；url=' + state.lastUrl : '') })
      }, 25000)
      const payload = await runCommand(command).then(function (value) {
        state.error = null; return { id: commandId, ok: true, value: value, error: null }
      }, function (error) {
        const message = messageOf(error); state.error = message; state.phase = '失败：' + message
        return { id: commandId, ok: false, value: null, error: message }
      })
      clearTimeout(watchdog); if (state.drawerEl) renderDrawer()   // 抽屉底部状态行跟着刷新（登录 / 收藏 / 打开失败都在这里露出来）
      if (reported) return; reported = true; await safeReport(service, payload)
    }
    async function pollLoop(service) {   // 一直持有一个长轮询；命令来了就执行、回传，然后立刻再挂上。
      // 0.16.1：**不是 Electron 桌面端就不领命令**。DSH 的 split-workspace 窗口（WebView2 里跑同一套
      // Web GUI）也会挂载本插件的客户端，但它没有 `globalThis.dshDesktop.browser`，领了命令只会回
      // “不支持：没有 globalThis.dshDesktop”——而且会把本该给桌面窗口的命令抢走（真机：页签忽有忽无、
      // 填密码报“当前页面不是桌面端”）。这里直接不轮询：界面照常显示，只是不碰命令队列。
      if (desktopBrowser() === null) return
      if (loopRunning) return; loopRunning = true
      // 自动恢复最近一页：poll 循环**第一次**跑起来时做一次（模块级闸门挡后续轮次）。**有 recent 恢复 recent，没有就开默认页（DeepSeek 官方对话页）**——0 页不再显示空状态卡片
      if (autoRestored === false) {
        autoRestored = true
        if (state.tabs.length === 0) {
          // 0.16.1：恢复**上次全部页签**，每一步都交给宿主走 openPageWithSession（导航前先写回该站的 cookie）。
          // 0.15.x 是自己在本地 createTab(recent[0]) 直接 loadURL：既只恢复一页，又在 cookie 写回之前就发出了请求，
          // 于是重启后某些站点落在登录页（只剩 recent 那一页，其余全没了）。
          const saved = readSavedTabs()
          const recent = readRecent(); const first = recent.length > 0 ? recent[0].url : DEFAULT_URL
          const plan = saved.length > 0 ? saved : [{ url: first, site: '', active: true }]
          state.phase = '正在恢复上次的 ' + plan.length + ' 个页签…'
          sendRestoreTabsIntent(plan)
        }
      }
      try {
        while (!loopStopped) {
          try {
            // 网关把结果包成 `{ok:true,value}`：**必须 unwrap**，否则 `command.cmd` 永远是 undefined，命令被"静默吃掉"（真机踩过：工具等到超时，客户端明明领走了命令却一声不响）。
            const command = unwrap(await service.poll(POLL_HOLD_MS))
            if (command && state.pending && command.cmd === state.pending.cmd) state.pending = null   // 宿主认领了这个意图，别再挂着
            if (command) await handleCommand(service, command)
          } catch (error) {
            state.error = 'poll 失败：' + messageOf(error); await new Promise(function (resolve) { setTimeout(resolve, 1000) })
          }
        }
      } finally { loopRunning = false }
    }
    // ---------- 插件体 ---------- 0.3.0 起**注册对话上方的「网站」页签**（`conversation.view`，order 30）：
    const inject = ['slots', 'remote']
    function apply(ctx) {
      const holder = { service: null }
      // 同一个工厂可能被重新 apply（热重载）：循环开关必须复位，否则上一次卸载留下的 true 会把它永久停掉；自动恢复同理，每次 apply 都该有一次机会
      loopStopped = false; autoRestored = false; desktopBrowser()
      // ① 提交本插件自己的 Host-for-Client 描述符
      ctx.effect(function () {
        let mounted = null, pending = true, unloaded = false; void (async function () {
          try { mounted = await ctx.remote.$mount(REMOTE) } catch (error) { state.error = '$mount 失败：' + messageOf(error); console.error('[webview] remote.$mount 失败（宿主半边可能还没注册 webviewProbe 的 typert invocations）：', error) }
          pending = false; if (unloaded) void (mounted && mounted())
        })()
        return function () { unloaded = true; if (!pending) void (mounted && mounted()) }
      }, 'webview: remote contribution')      // ② 页签：写法与 `` / `` 一致（同一个槽位、同一种 label 函数）
      const View = makeView()
      ctx.slots.inject(VIEW, function () { return ctx.slots.register({ name: VIEW, id: TAB_ID, order: TAB_ORDER, label: function () { return TAB_LABEL } }, View) })
      // ③ 等命名空间就绪：先回一条 boot 报告（证明"客户端 → 宿主"这条回传通道本身是通的——工具失败时它能立刻把"通道坏了"和"业务卡住了"分开），再把长轮询挂上（那才是命令的送达通道）
      ctx.inject(['remote.' + NS], function (scope) {
        holder.service = scope.remote[NS]; state.service = holder.service
        void safeReport(holder.service, { id: 'boot-' + Date.now(), ok: true, error: null, value: { stage: 'client-mounted', carrier: state.carrier, carrierNote: state.carrierNote,
          hasWebviewTag: typeof document.createElement('webview').loadURL === 'function', userAgent: navigator.userAgent, tab: TAB_LABEL } })
        void pollLoop(holder.service)
      })
      // ④ 轮询循环。真正的驱动是那个**长轮询**（见 pollLoop），这里的定时器只是"循环死了就拉起来"的兜底——所以它被节流也没关系（真循环不会退出）。
      ctx.effect(function () {
        const timer = setInterval(function () { if (!loopStopped && !loopRunning && holder.service !== null) void pollLoop(holder.service) }, 3000)
        return function () { loopStopped = true; clearInterval(timer); void teardown('插件已卸载') }
      }, 'webview: poll loop')
      ctx.logger?.info?.('webview: 客户端外壳已挂载（' + state.carrierNote + '；「' + TAB_LABEL + '」页签，order ' + TAB_ORDER + '）')
    }
    exports.inject = inject
    exports.apply = apply
    return exports
  },
})
