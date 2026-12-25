# settings-groups（设置分类）

设置面板左栏可能平铺着十几二十页设置（官方页、自写插件页、下载的插件页…），谁是谁看不出来。本插件**把这一列本身分组**：

> 官方 / 我的插件 / 开源插件 —— 三组标题可收起，下面是各自的设置页，点进去还是那个插件原来的页面。

**只改左栏的摆法与折叠**：不替换、不卸载、不禁用任何设置页；不读写任何设置值；不联网、不写磁盘。


> 本文件是该插件目录的**索引**：只记录本目录有什么，外加来源声明。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。**`dsh.bundle.patch`（宿主半边）与 `dsh.client.platform`（客户端半边）是两个开关，缺一即静默失效** |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行，`id: settings-groups`） |
| `index.js` | 宿主半边入口：登记 typert 远程服务 `settingsGroups` + 一个存活探针工具 `settings_groups_ping` |
| `src/classify.js` | **纯函数**：把 `pluginManager.listBundles()` 的返回分成 官方 / 自写 / 开源 / 未识别，并给出对齐设置页 `id` 的候选键 |
| `src/panel.js` | 宿主侧 typert 契约（描述符 + `ctx.reflect.provide`），与 `client.js` 的 `REMOTE.descriptors` **必须一一对应** |
| `client.js` | 客户端半边：左栏分组器（重排 + 分组标题 + 折叠）+ 一个只放开关的「设置分类」页 |
| `locale/zh.json` `locale/en.json` | `meta.title` / `meta.description`（插件页在不激活时读它们） |
| `icon.svg` | 插件页图标（`currentColor`，跟随主题） |
| `test/` | `node:test`：分类规则、typert 两端契约、**左栏分组的假 DOM 真渲染**（分组顺序 / 折叠 / 幂等 / 对齐失败不分组） |

## 它是怎么在不影响别人的前提下分组的

| 步骤 | 做什么 |
| :--- | :--- |
| 1 | `ctx.slots.entries('settings.section')` 拿到设置页 id 的有序列表（与外壳渲染同源；`snapshot()` 只兜底） |
| 2 | 左栏 `<button>` 的顺序就是账本顺序 → 把按钮对应到 id；**首次按位置对齐，之后用 `WeakMap<button, id>` 记住**（重排过 DOM 之后按位置对账会错位，这条踩过） |
| 3 | 宿主 `pluginManager` 给出每页属于哪一类（三级：精确命中 → 词根唯一命中 → 谁都不认领就当官方，见下） |
| 4 | `navList` 是 flex 容器 → **不移动任何节点**，只给按钮写 `style.order` 改变视觉顺序，每组前插一个不可点的 `div[role=button]` 当标题；点标题 = 给该类按钮 `display:none`（不移动、不卸载） |

**页 → 包的三级对应**：① 设置页 id 精确命中某个 bundle 的候选键 → 用它的类别；
② 不同名但**词根**唯一命中（`llm-foo` ↔ 设置页 id `foo`）→ 用那一类；
③ 谁都不认领 → **官方**（官方那几页的 id 与包名本来就无关，不这样兜底的话「官方」会是空的）。
本机 24 页里错 1 页：`im-assistant`（IM 助理，包是 `@michengai/dsh-im-connect`、rowId 是 `im-connect`）会落进官方。

**新装 / 新写的插件会自动归位**：每次打开设置面板（或左栏有变化）都会向宿主重取一次分类，
**条数变了就重摆一次**（节流 1.5s，条数没变不重摆，所以不会自旋）。不需要重启，也不需要重装本插件。

失败一律**原样不动**：账本取不到、按钮与账本数量不等、分类数据没到——都不分组，最坏等于没装这个插件。

## 装进 DSH 并验证

```bash

pnpm run check
node --test test/
# 再让 agent 用 plugin_manager install_bundle（target = link:<本目录绝对路径>）
```

通过判据：

1. `install_bundle` 返回 `application: "applied"` 且 `warnings` 为空；
2. 宿主半边活着：工具面里有 `settings_groups_ping`（实调会报四类条数）；
3. **界面**：刷新页面后打开 设置，左栏应出现三个分组标题。

**界面本身没目视验证过**（本机浏览器控制扩展离线，`page_open` 打不开桌面壳的 `dsh-app://app`，
client inspect 带 `input` 又会被 harness 判 `"input" must be an object`）。左栏分组的行为由
`test/client.test.mjs` 用假 DOM + 假 React 覆盖（6 条），那是**模拟渲染**，不等于真机目视。

## 来源

本插件为原创实现，未复制外部代码。设计依据全部来自本机宿主源码的只读观察，逐条记在

