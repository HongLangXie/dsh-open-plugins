# cordis-bash

把宿主自带的 **`cordis` agent preset** 在运行时复刻一份，只把 shell 面换成 Windows 原生 bash
（`dsh-bash-native` 的 rubash 引擎），注册成新的 agent preset id **`cordis-bash`**。

## 这个插件解决什么

装 `dsh-bash-native` 之后，默认会话里 agent 手上**仍然只有 `pwsh`**——因为那个包只提供两个**另选**
的 preset（`bash-native` = 出厂 `standard` 换 shell 面、`bash-native-minimal` = `minimal`），
**不覆盖 `cordis`**，也**不接管宿主 `ctx.shell`**。而本机 profile 的默认预设正是 `cordis`。

本插件就是补上这一格：`cordis` 的全部行原样保留（含 `tool-cordis`），只把
`tool-bash` / `tool-pwsh` 两行换成一个隔离的 bash realm 组。

## 它到底改了什么

启动时读**宿主安装里**的 `presets/cordis.patch.yml`（运行时读，不抄死），把它顶层的两行替换成：

| 组内行 | 作用 |
| :--- | :--- |
| `bash-native` | 提供这个 realm 的 `ctx.shell`，名字是**指向 profile 里 `dsh-bash-native` 的 URL** |
| `@deepseek-ai/dsh-terminal` | 终端注册表 |
| `@deepseek-ai/dsh-terminal-bash` | PTY 后端，`shellPath`/`shellArgs` 从本 realm 的 `shell` 读 |
| `tool-bash`（载入宿主那一行，去掉 `disabled`） | agent 手上的 `bash` 工具 |
| `@deepseek-ai/dsh-tool-bash-persistent`（默认关） | 持久 shell，按需在 preset 里打开 |

`isolate: { shell: true, terminals: true }` 不能省：不隔离的话组里的 bash 工具会跑在根平面的
**pwsh** 上，变成一个"名字叫 bash、实际是 pwsh"的假工具。

## 边界

- **不接管宿主 `ctx.shell`**：`pwsh-sandbox` 继续给其它 preset 供 shell，出厂 `cordis` 的 `pwsh` 不受影响。
- **不改出厂 preset**：另起 id，不动 harness 自己的声明。
- **已有会话不会变**：preset id 在会话创建时钉死，只有新会话能选 `cordis-bash`。
- **只在 Windows 注册**：引擎是 rubash 的 Windows 构建，别的平台上只 warn、不注册。
- **不写 `dependencies`**：`yaml` 从引擎包的依赖树里 `createRequire` 取；取不到就抛错，不静默退回。
  这是本插件「零依赖」契约的唯一一处运行时借力，写在这里备案。

## 装进 DSH 并验证

```powershell
# 装（绝对路径，link: 便于改）
plugin_manager(action="install_bundle", target="link:D:/DeepSeekHarness-plug-in/deep-seek-harness-plug-in/plugins/cordis-bash")
# 或者
dsh plugin --profile desktop add link:D:/DeepSeekHarness-plug-in/deep-seek-harness-plug-in/plugins/cordis-bash
```

装完要**重启宿主**才挂载。验收四条：

| # | 查什么 | 判据 |
| :--- | :--- | :--- |
| ① | profile 的 `dsh.profile.bundles` | 有 `dsh-plugin-cordis-bash` |
| ② | `plugin_manager(action="list_plugins")` | `cordis-bash` 那行 `enabled: true`，`fiberPhase` 不是 error |
| ③ | 宿主日志 / `ctx.logger.info` | 有 `cordis-bash: preset 'cordis-bash' registered (...)` 一行 |
| ④ | 开**新**会话，preset 选 `cordis-bash` | agent 手上的工具是 `bash`（不是 `pwsh`），`echo $BASH_VERSION` 有输出 |

默认预设要改成它，改 profile 的 `cordis.patch.yml`：

```yaml
- id: agent-preset-registry
  name: "@deepseek-ai/dsh-agent-preset-registry"
  config:
    default: standard
    selectedDefault: cordis-bash   # ← 只改这一行；selectedDefault 优先于 default
```

## 测试

```powershell
node --test plugins/cordis-bash/test/preset.test.mjs
```

9 条：换面位置、组形状、载入行去 `disabled`、宿主少行 / 行被塞进 group / 同一行声明两次都抛错、
`declareRows` 的 id 校验。

## 来源

原创。realm 组的形状与「读宿主 shipped preset 再换 shell 面」的做法参照第三方 MIT 包
`dsh-bash-native@0.3.3`（作者 SpookyWaste）的实现思路，未复制其源码。
