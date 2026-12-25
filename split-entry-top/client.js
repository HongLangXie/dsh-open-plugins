/**
 * split-entry-top — 把 dsh-split-workspace 的分屏入口从左下角挪到会话头部右上角。
 *
 * 做法（不修改第三方 npm 包、不移动 React 节点）：
 *   1. 隐藏 dsh-split-workspace 原生的左下角入口（侧栏底部 `.dsv-footer-btn` 与
 *      兜底入口 `.dsv-fallback-launcher`）；
 *   2. 在宿主 `conversation.session.header.utilities` 槽位注册一个自己的按钮
 *      （order -20，排在会话头部右上角工具组的最左侧，即截图里红框的位置）；
 *   3. 点自己的按钮时，优先调用 dsh-split-workspace 的公开 API
 *      `window.__dshSplitWorkspace.openAddSplitDialog()`，直接弹出原生的
 *      「选择要分屏的会话」对话框；API 不存在时才退回“借用原生按钮坐标、触发其菜单”的兜底。
 *      （完整菜单里的退出/最小化/性能模式/刷新等仍在左侧栏「分屏视图」面板、
 *      会话行「⋯ → 分屏插件」、设置 → 分屏工作区里，照旧可用。）
 *
 * 边界：兜底路径依赖 dsh-split-workspace 的 DOM class 名（`.dsv-footer-btn` /
 * `.dsv-fallback-launcher`）；主路径依赖 `window.__dshSplitWorkspace.openAddSplitDialog`。
 * 该插件后续版本改名/改 API 后，按新名字调整本文件即可。
 * 本插件不读写任何会话、不联网、不写磁盘；dsh-split-workspace 未安装时按钮无操作。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-split-entry-top',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const exports = {}
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const ID = 'split-entry-top'
    const STYLE_ID = 'dsh-split-entry-top-style'
    const TITLE = '分屏视图'
    const HIDE_CSS = `
.dsv-footer-btn, .dsv-fallback-launcher { display: none !important; }
.dsv-launcher-menu { top: 92px !important; right: 20px !important; left: auto !important; }
.dsh-split-entry-top {
  display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; padding: 0; border: 0; border-radius: 7px;
  background: transparent; color: var(--dsw-alias-label-secondary);
  cursor: pointer; flex: none;
}
.dsh-split-entry-top:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-split-entry-top:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary-new-colorprimary-new-color, var(--dsw-alias-label-primary)); outline-offset: 1px; }
.dsh-split-entry-top svg { display: block; }
`

    function ensureStyle() {
      if (typeof document === 'undefined' || document.head === null) return null
      let el = document.getElementById(STYLE_ID)
      if (el === null) {
        el = document.createElement('style')
        el.id = STYLE_ID
        el.textContent = HIDE_CSS
        document.head.appendChild(el)
      }
      return el
    }

    /** 找原生入口按钮：侧栏底部那个优先，没有（侧栏收起/系统窗口）就用兜底按钮。 */
    function nativeAnchor() {
      if (typeof document === 'undefined') return null
      return document.querySelector('.dsv-footer-btn') || document.querySelector('.dsv-fallback-launcher')
    }

    /** 把原生分屏菜单固定到右上角入口下方（插件自己的定位在顶层固定元素下可能落到视口外）。 */
    function pinMenuToTopRight() {
      if (typeof document === 'undefined') return
      const menu = document.querySelector('.dsv-launcher-menu')
      if (menu === null) return
      try {
        menu.style.setProperty('top', '92px', 'important')
        menu.style.setProperty('right', '20px', 'important')
        menu.style.setProperty('left', 'auto', 'important')
      } catch {}
    }

    /**
     * 借原生按钮的 click：把它的位置临时放到 ourButton 的右上角坐标上，点完立刻还原样式。
     * `openLauncherMenu(anchor)` 在 click 同步阶段就读锚点矩形，所以临时样式足够。
     */
    function openNativeMenu(ourButton) {
      const target = nativeAnchor()
      if (target === null || typeof target.click !== 'function') return false
      let rect
      try { rect = ourButton.getBoundingClientRect() } catch { return false }
      const saved = target.getAttribute('style')
      try {
        target.style.setProperty('display', 'block', 'important')
        target.style.setProperty('position', 'fixed', 'important')
        target.style.setProperty('left', `${Math.round(rect.left)}px`, 'important')
        target.style.setProperty('top', `${Math.round(rect.top)}px`, 'important')
        target.style.setProperty('width', '1px', 'important')
        target.style.setProperty('height', '1px', 'important')
        target.style.setProperty('opacity', '0', 'important')
        target.style.setProperty('pointer-events', 'none', 'important')
        target.style.setProperty('z-index', '0', 'important')
        target.click()
        // 菜单由 shell.overlay 渲染；同步补一次 + 两帧后再补一次，保证定位落到右上角入口下方。
        pinMenuToTopRight()
        try {
          requestAnimationFrame(pinMenuToTopRight)
          setTimeout(pinMenuToTopRight, 80)
        } catch {}
        return true
      } catch (error) {
        try { console.error('[split-entry-top] 打开分屏菜单失败：', error) } catch {}
        return false
      } finally {
        if (saved === null) target.removeAttribute('style')
        else target.setAttribute('style', saved)
      }
    }

    function SplitGlyph() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: 1.75, y: 2.5, width: 12.5, height: 11, rx: 2.25, stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'M8 2.5v11', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      )
    }

    function TopEntryButton() {
      return h('button', {
        type: 'button',
        className: 'dsh-split-entry-top',
        'data-dsh-split-entry-top': '',
        title: TITLE,
        'aria-label': TITLE,
        'aria-haspopup': 'dialog',
        onClick: () => {
          // 优先直接调 dsh-split-workspace 的公开 API 打开「选择要分屏的会话」；
          // 没装/版本不同再退回借用原生入口按钮的菜单。
          const api = typeof window !== 'undefined' ? window.__dshSplitWorkspace : null
          if (api !== null && api !== undefined && typeof api.openAddSplitDialog === 'function') {
            try { api.openAddSplitDialog(); return } catch {}
          }
          const btn = typeof document !== 'undefined' ? document.querySelector('.dsh-split-entry-top') : null
          if (btn !== null) openNativeMenu(btn)
        },
      }, h(SplitGlyph))
    }

    function apply(ctx) {
      ctx.effect(() => {
        const el = ensureStyle()
        return () => { try { el?.remove() } catch {} }
      }, 'split-entry-top: style')

      ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: ID,
        order: -20,
        label: () => TITLE,
      }, TopEntryButton))
    }

    exports.inject = ['slots']
    exports.apply = apply
    return exports
  },
})
