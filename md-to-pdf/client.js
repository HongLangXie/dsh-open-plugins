/**
 * md-to-pdf client half: one "转成 PDF" button in the file preview header (it
 * converts the file that header shows), mounted through the DOM because that
 * preview header belongs to dsh-better-sidebar.
 *
 * **There is deliberately no settings page** (removed 2026-11-19). The plugin has
 * nothing worth configuring before the fact, and when one of the two programs it
 * drives is missing, the failure itself says what is missing and how to get it
 * installed (`describeProbe()` in src/probe.js). A settings page was only a
 * second, weaker copy of that message -- and it put a useless row in the settings
 * list. Settings still exist on disk (`<DSH_HOME>/md-to-pdf/settings.json`) for
 * the few cases that need them; that is a file, not a page.
 *
 * Shape as in `residue/client.js`: a lazy CJS factory on
 * `window.__ModuleLoader__.load`; no import/export, no JSX, and **no
 * require() at all** -- the card is plain DOM, so this half does not even need
 * React. `REMOTE` must mirror `remoteInvocations()` in `src/remote.js` (the test
 * asserts that).
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-md-to-pdf',
  factory: function () {
    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const NS = 'md-to-pdf'
    const PKG = 'dsh-plugin-md-to-pdf'

    // ---------- copy ----------
    const T = {
      convert: '转成 PDF', converting: '转换中…',
      done: '已生成 PDF', failed: '转换失败', fonts: '缺字体：',
      openFile: '打开 PDF', openFolder: '所在目录', close: '关闭',
      unavailable: '宿主半边还没就绪（remote.md-to-pdf 没接上），这次发不出去。',
      install: '缺东西就先装：把上面这段原样贴给会话（截图也行），让 dsh 按它说的装好，再点一次。',
    }

    // The client submits a **strict** codec; the shape is fixed by the host's
    // `typert` types. `create()` is mandatory -- without it the whole
    // contribution silently degrades to read-only ("no create() factory").
    function strictCodec(typeSymbol) {
      return Object.freeze({
        mode: 'strict',
        typeSymbol,
        create: function () {
          return Object.freeze({ parse: function (value) { return value } })
        },
      })
    }

    const TYPE_SYMBOL = PKG + '#json'

    /**
     * Must mirror `REMOTE_METHODS` in src/remote.js:
     *   convert(request) -> the conversion record (input, outputPath, pages, ...)
     * Every result is an envelope: { ok: true, value } or { ok: false, error }.
     */
    function descriptor(method, parameters) {
      return Object.freeze({
        id: PKG + '#' + NS + '/' + method,
        service: NS,
        namespace: NS,
        method: method,
        invocation: Object.freeze({ kind: 'direct' }),
        parameters: Object.freeze(parameters.map(function (name) {
          return Object.freeze({ name: name, wire: name, source: 'json', codec: strictCodec(TYPE_SYMBOL) })
        })),
        result: strictCodec(TYPE_SYMBOL),
      })
    }

    const REMOTE = Object.freeze({
      package: PKG,
      descriptors: Object.freeze([descriptor('convert', ['request'])]),
    })

    function messageOf(error) {
      if (!error) return '未知错误'
      if (error.message) return String(error.message)
      return String(error)
    }

    function unwrap(result) {
      if (!result || !result.ok) {
        const err = result && result.error
        throw new Error(err ? (err.code || '?') + '：' + (err.message || '') : 'empty-response：宿主返回了空响应')
      }
      if (result.value === undefined) throw new Error('empty-response：宿主返回了空响应')
      return result.value
    }

    function formatBytes(bytes) {
      if (!bytes) return '0 B'
      if (bytes < 1024) return bytes + ' B'
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
      return (bytes / 1024 / 1024).toFixed(1) + ' MB'
    }

    function makePanel(holder) {
      function service() {
        if (!holder.service) throw new Error(T.unavailable)
        return holder.service
      }
      return {
        convert: function (input) { return Promise.resolve(service().convert({ input: input })).then(unwrap) },
        openPath: function (target, action) {
          if (!holder.session) return Promise.reject(new Error('宿主没提供打开文件的服务（remote.session 未就绪）'))
          const request = action ? { path: target, action: action } : { path: target }
          return Promise.resolve(holder.session.openWorkspacePath(request)).then(function (result) {
            if (result && result.ok === false) return unwrap(result)
            return result
          })
        },
      }
    }

    // ---------- document-preview entry (DOM) ----------
    function isMarkdown(file) {
      return /\.(?:md|markdown)$/i.test(String(file || ''))
    }

    function resultLine(value) {
      const pages = value.pages === null || value.pages === undefined ? '页数未知' : value.pages + ' 页'
      return pages + '｜' + formatBytes(value.bytes || 0) + '｜' + ((value.durationMs || 0) / 1000).toFixed(1) + ' 秒'
    }

    function el(tag, css, text) {
      const node = document.createElement(tag)
      if (css) node.style.cssText = css
      if (text !== undefined) node.textContent = text
      return node
    }

    /**
     * The button belongs in the **file preview header**, which in this profile
     * belongs to `dsh-better-sidebar` (it claims every text file and replaces the
     * host's document preview). Its public extension points are only "a tab type"
     * and "a file viewer" -- neither can put a control into someone else's preview
     * header, so the button is mounted into that header directly, anchored on two
     * facts of that plugin's DOM: native tab bodies carry
     * `[data-dsh-native-tab-host]`, and the path box is
     * `input[class*="editorPathInput"]` whose `title` is the ABSOLUTE path. If
     * that DOM ever changes the button stops appearing instead of breaking; the
     * model-side tool `md_to_pdf` still converts anything.
     *
     * A failed conversion is the only "environment" report this plugin has: the
     * host message carries the failure code, the paths it looked in, and the two
     * ways to fix it -- so a missing program is handled here, not in a settings
     * page.
     */
    function installPreviewEntry(holder) {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return function () {}
      const panel = makePanel(holder)
      const BTN = 'padding:2px 10px;border-radius:6px;border:1px solid rgba(127,127,127,0.4);background:transparent;color:inherit;cursor:pointer;font:inherit;font-size:12px;flex:none'
      const CARD = 'position:fixed;right:24px;bottom:24px;z-index:9999;width:420px;max-height:60vh;overflow:auto;padding:10px 12px;border-radius:8px;border:1px solid rgba(127,127,127,0.4);background:rgba(38,40,44,0.97);color:#f2f2f2;font:12px/1.6 system-ui,"Microsoft YaHei",sans-serif;box-shadow:0 6px 24px rgba(0,0,0,0.3)'
      const MARK = 'data-md-to-pdf'; let card = null; let timer = null; const closeCard = function () { if (card !== null) { card.remove(); card = null } }
      const showCard = function (value, error) {
        closeCard()
        card = el('div', CARD)
        const line = function (text, css) { card.appendChild(el('div', css, text)) }
        try {
          if (error) {
            line(T.failed, 'opacity:.8'); line(error, 'white-space:pre-wrap;padding:8px 10px;border-radius:6px;background:rgba(220,80,80,0.12)')
            // A missing program is the one failure the user can hand back to dsh
            // verbatim; say so instead of leaving them to guess what to install.
            if (/(?:python|libreoffice)-(?:missing|spawn-failed)：|没有找到/.test(String(error))) line(T.install, 'opacity:.7;margin-top:6px')
          } else {
            const fonts = value.missingFonts || []
            line(T.done, 'opacity:.8'); line(value.outputPath, 'overflow-wrap:anywhere;opacity:.85'); line(resultLine(value), 'opacity:.65')
            if (fonts.length) line(T.fonts + fonts.join('、'), 'opacity:.65')
            const row = card.appendChild(el('div', 'display:flex;gap:8px;margin-top:6px'))
            const openPath = function (label, mode) {
              const button = el('button', BTN, label)
              button.type = 'button'; button.addEventListener('click', function () { void panel.openPath(value.outputPath, mode).catch(function (e) { showCard(null, '打开失败：' + messageOf(e)) }) })
              row.appendChild(button)
            }
            openPath(T.openFile, null); openPath(T.openFolder, 'reveal')
          }
        } catch (boom) {
          line('结果卡片渲染失败：' + messageOf(boom), 'white-space:pre-wrap;opacity:.85')
          console.error('[md-to-pdf] 结果卡片渲染失败：', boom)
        }
        const close = el('button', BTN + ';margin-top:8px', T.close)
        close.type = 'button'; close.addEventListener('click', closeCard); card.appendChild(close)
        document.body.appendChild(card)
      }
      // Put the label back whether it resolved, rejected, or the card failed to render.
      const run = function (button, path) {
        const restore = function () { button.disabled = false; button.textContent = T.convert }
        button.disabled = true; button.textContent = T.converting
        Promise.resolve().then(function () { return panel.convert(path) })
          .then(function (value) { showCard(value, null) }, function (error) { showCard(null, messageOf(error)) })
          .then(restore, restore)
      }
      const scan = function () {
        for (const input of document.querySelectorAll('[data-dsh-native-tab-host] input[class*="editorPathInput"]')) {
          const header = input.closest('[class*="editorHeader"]')
          if (header === null || !isMarkdown(input.title) || header.querySelector('[' + MARK + ']') !== null) continue
          const button = el('button', BTN, T.convert); button.type = 'button'; button.setAttribute(MARK, '1'); button.title = '把当前 Markdown 转成 PDF'
          button.addEventListener('click', function () { run(button, input.title) })
          header.appendChild(button)
        }
      }
      const schedule = function () { if (timer !== null) return; timer = setTimeout(function () { timer = null; scan() }, 200) }; const observer = new MutationObserver(schedule); observer.observe(document.body, { childList: true, subtree: true })
      schedule()
      return function () {
        observer.disconnect(); if (timer !== null) clearTimeout(timer); closeCard()
        for (const node of document.querySelectorAll('[' + MARK + ']')) node.remove()
      }
    }

    // ---------- plugin body ----------
    // No slot is registered anywhere: this half adds one button to someone
    // else's preview header and nothing to the settings list.
    const inject = ['remote']

    function apply(ctx) {
      const holder = { service: null, session: null }

      // $mount is async and an unload may arrive first, so the race is handled
      // here explicitly (same as git-backup / residue).
      ctx.effect(function () {
        let mounted = null
        let pending = true
        let unloaded = false
        void (async function () {
          try {
            mounted = await ctx.remote.$mount(REMOTE)
          } catch (error) {
            console.error('[md-to-pdf] remote.$mount 失败（宿主半边可能还没注册 md-to-pdf 的 typert invocations）：', error)
          }
          pending = false
          if (unloaded) void (mounted && mounted())
        })()
        return function () {
          unloaded = true
          if (!pending) void (mounted && mounted())
        }
      }, 'md-to-pdf: remote contribution')

      ctx.inject(['remote.' + NS], function (scope) {
        holder.service = scope.remote[NS]
      })

      // Optional: only used for the "打开 PDF / 所在目录" buttons. If the host
      // namespace is absent the card still shows the path and says so.
      ctx.inject(['remote.session'], function (scope) {
        holder.session = scope.remote.session
      })

      // DOM add-on: if it ever throws (someone else's DOM changed), the plugin
      // must not take the rest of the page down with it.
      ctx.effect(function () {
        try { return installPreviewEntry(holder) } catch (error) {
          console.error('[md-to-pdf] 预览页头按钮没装上：', error); return function () {}
        }
      }, 'md-to-pdf: preview entry')
    }

    exports.apply = apply
    exports.inject = inject
    return exports
  },
})
