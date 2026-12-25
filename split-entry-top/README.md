# split-entry-top

把 **dsh-split-workspace** 的分屏入口从左下角挪到**会话头部右上角**（`⋯` / 会话面板等工具组的左侧，即使用者截图里红框的位置）。只改入口位置，不改 dsh-split-workspace 的功能。

## 行为

- 隐藏 dsh-split-workspace 原生入口：侧栏底部的 `.dsv-footer-btn` 与兜底入口 `.dsv-fallback-launcher`（左下角不再显示）。
- 在宿主 `conversation.session.header.utilities` 槽位注册一个按钮（`id: split-entry-top`，`order: -20`，排在右上角工具组最左侧；日夜模式沿用 `--dsw-*` 主题令牌）。
- 点这个按钮：优先调用 dsh-split-workspace 的公开 API `window.__dshSplitWorkspace.openAddSplitDialog()`，直接弹出原生的「选择要分屏的会话」对话框（选 ≥2 个会话 → 打开分屏）。
- 完整菜单（退出分屏 / 最小化分屏 / 性能模式 / 刷新界面 / 重启 DSH / 分屏帮助 / 重置分屏）仍在左侧栏顶部的「分屏视图」面板、会话行「⋯ → 分屏插件」、设置 → 分屏工作区里，照旧可用。
- 如果 API 不存在（第三方版本不同），退回“借用原生按钮坐标、触发其菜单”的兜底：把原生按钮临时放到右上角坐标，触发 click 后立即还原样式，不移动 DOM 节点。

## 边界

- **依赖 dsh-split-workspace 的 API / DOM class 名**：主路径是 `window.__dshSplitWorkspace.openAddSplitDialog`，兜底路径是 `.dsv-footer-btn` / `.dsv-fallback-launcher`。该插件升级改名或改 API 后，入口可能失效（再改本文件即可）——这是预期内的耦合，不修改第三方 npm 包。
- dsh-split-workspace 没装或没启用时，本按钮点了没反应（不是错误）。
- 只属于显示层：不读写会话、不联网、不写磁盘、不改任何数据。
- 侧栏顶部原有的「分屏视图」面板行、会话行「⋯ → 分屏插件」、设置里的「分屏工作区」都照旧可用。

## 验证

- 安装前 `pnpm run check` 通过。
- 安装后在后台 headless 的真实 DSH 界面里验证：右上角出现 `.dsh-split-entry-top` 按钮、左下角原生入口不再显示、点右上角按钮弹出 `.dsv-modal` 添加分屏对话框，选 2 个会话 → 确认后出现 `.dsv-split` / `.dsv-divider`（14/14 步通过）。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明（含 `dsh.client`） |
| `cordis.patch.yml` | 插件图层：把自己插进宿主 |
| `index.js` | 宿主半边入口（空壳，无工具/无路由） |
| `client.js` | 客户端半边：样式 + 右上角槽位按钮 + 触发原生菜单 |
| `` | 本插件待办与近期交付 |

## 来源

本插件为原创实现，未复制外部代码；图标为自绘的简单双栏 SVG。
