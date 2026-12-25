# md-to-pdf

把 **Markdown 转成 PDF**。两个入口：**文件预览页头那一排的「转成 PDF」按钮**（自己点，转你正在看的那个 `.md`，不经过 AI），
以及模型侧工具 `md_to_pdf`。

> **没有设置页**（0.1.6 起）。环境缺不缺由**转换失败本身**说清（缺什么、找过哪里、怎么装），
> 设置只存在于 `<DSH_HOME>/md-to-pdf/settings.json` 这一个文件里。理由与护栏。

> 本文件是该插件目录的**索引**：只记录本目录有什么，外加来源声明。

## 一句话

`md → docx → pdf`，两段都用**本机已有**的东西：DSH 运行时自带的 `python-docx`（写 docx）与 LibreOffice Kit CLI（转 pdf）。
**不装任何依赖**，插件自己只带一个约 430 行的转换脚本。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明。`dsh.bundle.patch` 是它能不能生效的开关；`dsh.client` 声明客户端半边 |
| `cordis.patch.yml` | 插件图层：把自己插进宿主（`insert` 一行，`id` = 目录名） |
| `index.js` | 宿主半边入口（`name` / `inject` / `apply`），只做接线 |
| `client.js` | 客户端半边：只有**预览页头**那颗「转成 PDF」按钮 + 右下角结果卡片（DOM 注入，锚点，不打包、**零 `require`**——这半连 React 都不用） |
| `src/tools.js` | agent 工具 `md_to_pdf` 的定义（失败抛错，不返回假成功） |
| `src/convert.js` | 转换编排：校验输入 → 定输出 → 探程序 → 跑两段 → 校验 PDF → 落盘 → 清临时 |
| `src/probe.js` | **找那两个程序**（`settings.json` → 环境变量 → `DSH_HOME` → 安装目录 → 兜底搜盘）；找不到时给出可诊断、可整段贴回会话的错误 |
| `src/run.js` | 起子进程：**每条命令都有超时**（到点杀进程树）+ **内部串行队列** |
| `src/settings.js` | 设置与转换记录（`<DSH_HOME>/md-to-pdf/`），含范围夹取 |
| `src/pdf-pages.js` | 从 PDF 里数页数（CLI 不报页数，只能自己读） |
| `src/remote.js` | 预览按钮的宿主半边（typert 远程服务，**只有 `convert` 一个方法**）；**手写服务要用 `bindRemoteService()` 补 `typertRemote` 绑定**，否则网关每次都回 `gateway/binding-invalid`——按钮出得来、点了没反应 |
| `scripts/md_to_docx.py` | 第一段：Markdown → DOCX（标题/引用/列表/GFM 表格/代码块/行内标记） |
| `src/home.js`、`src/json-store.js` | 三行工具：解析 `DSH_HOME`、原子写 JSON（插件之间不许互相 import，所以各自复制一份） |
| `test/` | `node --test`：参数校验与错误分支、探测失败、设置与历史、两半描述符对应 + **"不许再注册设置页"的护栏**、**预览页头入口**（`test/preview-entry.test.mjs`：假 DOM、只对 `.md`、绝对路径、卡片与失败码、缺程序时的"贴给会话"提示）、**可跳过的真实转换** |

## 跑法

```bash
node --test "test/*.test.mjs"   # 本插件的测试；本机有转换器时含真实转换
```

工具调用（模型侧）：

```text
md_to_pdf(input: "D:\docs\guide.md")                      # 默认输出 D:\docs\guide.pdf
md_to_pdf(input: "...", output: "...", toc: true)        # 指定输出、生成目录
```

自己点（不经模型）：

1. 在右侧文件树里打开一个 `.md` / `.markdown` 文件；
2. 点**预览页头那一排**（预览 / 编辑 / 保存 / 刷新 所在的那一行）末尾的「转成 PDF」——它用的就是这个文件；
3. 完成后右下角浮一张卡片：产物路径、页数、大小、耗时、缺字体，可直接「打开 PDF」或「所在目录」；
   失败时显示失败码 + 原因（与工具侧同一套码）；**缺 Python / LibreOffice Kit 时卡片会多一行"把上面这段贴给会话，让 dsh 装"**。
   每次转换都记进 `<DSH_HOME>/md-to-pdf/history.json`（没有界面展示它，只是留一份可查的账）。

> 点下去按钮会变成「转换中…」，**结束（成功或失败）一定会恢复**；结果或失败原因都在右下角卡片里。
> 预览页头属于宿主/文件预览插件，它没有"往预览头部加控件"的公开口子，
> 所以这个按钮是**直接挂进该头部 DOM** 的：锚点是 `[data-dsh-native-tab-host]` 里的
> `input[class*="editorPathInput"]`（其 `title` 就是绝对路径）。它换 DOM 的话按钮不会出现但不崩，
> 这时工具 `md_to_pdf` 仍能转任何文件。

## 数据放哪

| 东西 | 位置 |
| :--- | :--- |
| 设置 | `<DSH_HOME>/md-to-pdf/settings.json`（`outputDir` / `toc` / `keepDocx` / `timeoutMs` / `historyLimit` / `pythonPath` / `libreofficeCli`） |
| 转换记录 | `<DSH_HOME>/md-to-pdf/history.json` |
| 临时文件 | `<DSH_HOME>/md-to-pdf/tmp/<一次运行>/`，**每次结束（含失败）都清掉** |

**绝不写进工作区**（`AGENTS.md` 铁律 3）。

## 来源

本插件为原创实现，未复制外部代码。转换脚本（`scripts/md_to_docx.py`）按本项目自身的排版需求写的；
两个外部程序的用法依据是它们**随 DSH 一起安装的文档**（`@deepseek-ai/libreoffice-kit` 的 `README.md`）
与实测结果对照，没有拷贝任何第三方源码。

## 注意

- **新增了目录或文件，要同步加进 `package.json` 的 `files`**，否则装出来的包里会缺文件（本插件已经踩过这个形状：`scripts/` 漏了就没有转换脚本）。
- 不要手抄别的插件来改；要新插件就用 `pnpm run new <名字>`。
- 改了两半的任何一半的远程方法，必须同时改 `client.js` 与 `src/remote.js` 并在 `test/client.test.mjs` 里对上（那两条描述符必须一一对应）。
- **不要给这个插件加回设置页**：没有东西需要事先配置，缺环境由报错自己说清。
  `test/client.test.mjs` 会把 `ctx.slots` 当陷阱，`settings.section` 一出现就红。
