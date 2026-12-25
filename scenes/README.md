# dsh-plugin-scenes（设置 → 场景）

一套插件清单按"场景"分组管理：**工作 / 日常** 等场景可增、可删、可改名、可自定义包含哪些插件。
设置 → **场景** 里选当前场景、改场景和插件归属。

## 怎么用

- 每个插件有三种归属：**通用**（所有场景都启用）、**属于某几个场景**（只在这些场景启用）、**未归类**（切换场景时不动它，保持现状）。
- **切换场景**：通用插件 + 目标场景的插件启用；其它场景专属插件**当场停用**（不在清单里，下次启动也不加载）。未归类插件不碰。
- 切换后只重新读一次状态，不自动重载页面。
- 默认配置在第一次读取时生成：`工作` = 当时已启用的非系统插件，`日常` = 空。
- `dsh-plugin-scenes` 是场景基础设施，永远启用，不能归到某个场景。

## 数据与接口

- 配置：`<DSH_HOME>/scenes/config.json`。
- 宿主路由：`GET /api/scenes/state`、`POST /api/scenes/switch`、`POST /api/scenes/save`。
- Agent 工具：`scene_list`、`scene_switch`、`scene_save`（整体保存完整 `scenes` + `common`）。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `index.js` | 宿主半边：路由、初始化默认场景、注册 3 个工具 |
| `client.js` | 客户端半边：设置 → 场景（切换、增删改场景、插件归属矩阵） |
| `src/store.js` | 配置读写、默认配置、模型计算、校验 |
| `src/apply.js` | 切换执行：`pluginManager.setBundleEnabled` |
| `test/store.test.mjs` | 沙箱测试：默认配置、归属模型、校验、期望启用集 |
| `cordis.patch.yml` | 插件图层（insert 一行） |
| `package.json` | 包声明（含 `dsh.client` 与 `files`） |
| `README.md` | 本文件 |

## 来源

本插件为原创实现，未复制外部代码。
