# progress

**进度自检**：从宿主实时事件里判「现在在做什么、是不是在原地打转、下一步该做什么」，命中时给模型送一段提醒（`agent.inject()`，进下一步、不唤醒新回合）；**只提醒，不停止会话**。

## 状态

**0.1.0 完成**：纯函数判定 + 宿主订阅 + 提醒注入 + 只读工具 `progress_check`。界面未做（提醒走上下文，人看得到会话里的提示行）。

## 本目录内容

| 名称 | 职责 |
| :--- | :--- |
| `package.json` | 包声明（`dsh.bundle.patch` 是生效开关；`files` 含 `src`） |
| `cordis.patch.yml` | 插件图层：把自己插进宿主 |
| `index.js` | 宿主半边入口：订阅 `session/event`、命中时用 `agent.inject()` 送提醒、注册 `progress_check` |
| `src/detect.js` | **判定（纯函数）**：窗口内「不同调用签名 / 不同结果签名 / 连续相同调用长度」→ `ok` / `watch` / `loop`；提醒文案与下一步建议 |
| `test/progress.test.mjs` | 测试：判定 + 宿主半边（假 ctx / 假 agent） |
| `README.md` | 本文件 /  |

## 怎么用

```powershell
cd <插件根>
node --test plugins/progress/test/progress.test.mjs
pnpm run check
```

装进 DSH：`plugin_manager` 用 `install_bundle(link:…/plugins/progress)`，profile 的 `dsh.profile.bundles` 里会出现 `dsh-plugin-progress`。

## 边界

- **不停止**：没有 `cancel`、没有 `steer`，不写对话事件；只有 `agent.inject()`（只进下一步、不唤醒新回合）。
- **有界**：窗口 10 次结果；每回合最多提醒 3 次（同等级不重复、跨等级要隔 `cooldownSteps`）；状态表上限 200 会话。
- **不打扰**：拿不到 agent 就只记账不送；事件形状不对一律当没看见，不抛异常。
- **提醒形状**：`source.kind: 'plugin'` + `plugin: 'progress'` + `form: 'snapshot'`（平台验证过的形状，不新增来源类型）；每条消息带新 `id`。

## 来源

本插件为原创实现，未复制外部代码。
