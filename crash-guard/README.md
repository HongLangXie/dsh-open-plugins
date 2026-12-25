# dsh-plugin-crash-guard

**崩溃后的自愈，一个后台插件，没有设置项**（当前 0.6.0）。

> 2026-11-21 的取舍：其它办法一直不奏效时，改用插件方案可以接受；
> 插件只在后台运行，设置里不需要设置项。

## 为什么做这个

2026-11-19 / 11-20 / 11-21 **三次**真机崩溃，机制完全相同：

```
某个 client.js 在「半成品状态」被渲染器加载
  → 渲染器 qZ() 抛 Error: web boot: N entries did not activate
  → 崩溃保护 sanitizeProfile() 把 profile 的 cordis.patch.yml 改名成 .bak-<时间戳>
    并把 dsh.profile.bundles 摘成只剩官方包
  → 使用者看到的是「所有插件都没了」
```

**崩溃本身拦不住**，两个硬约束：

1. 渲染器的 `qZ()` 对**任意一个** entry 没 active 就直接 `throw`，**没有**"只丢坏的那一个"的开关；
2. 本插件自己就在那个被拼的客户端包里 —— 它救不了"正在崩的那一次"。

**但后果可以修回来**：`sanitizeProfile()` 是**非破坏性**的 —— 备份还在
（`.bak-<时间戳>`），插件包还在 `node_modules` 里。本插件干的就是"把这两样接回去"。

## 为什么必须挂在 `$DSH_HOME/cordis.patch.yml`

profile 被摘时，它的 `dsh.profile.bundles` 里没有本插件 → 从 profile 加载不到。
全局 patch 层（home-level）**每次启动都读**、且优先级高于 profile 的 patch
（实测：`dsh --profile <任意> --dump-config` 的输出里能看到 home 层插入的行）。

一次性安装（把下面这几行加进 `$DSH_HOME/cordis.patch.yml`）：

```yaml
- insert:
    - id: crash-guard
      name: dsh-plugin-crash-guard
```

包本身用 `plugin_manager install_bundle` 装（`link:` 到本插件即可，宿主按名字解析）。

## 它做什么（四条判据，三条同时成立就自愈）

| 判据 | 含义 |
| :--- | :--- |
| `bundles.length < 3` | 崩溃保护的招牌症状（官方 base + web-app = 2） |
| 期望清单里"该装"的插件不在 `bundles` 里 | 被摘过 |
| `cordis.patch.yml` < 6 000 字节 / 结构坏 / **条目比最完整备份少 3 条以上** | 被清过或被重写过 |
| **bundles 断崖式减少**（只剩最完整备份的一半以下，且至少少 5 个） | 现场只剩这一个（见下） |

「该不该动手」还要**崩溃证据**（两条任一成立）：

| 证据 | 判据 |
| :--- | :--- |
| ① 刚崩过 | 最近 30 分钟内有 `crash-*.log` |
| ② 上次健康之后崩过 | 崩溃日志比**最新健康快照**（`.bak-good-*`）更新 |

## 2026-11-26 那次：为什么旧判据救不回来

```
12:43  web boot: 3 entries did not activate（toolbox-console / panels-sdk / lvgl-console）
13:31  下次启动时崩溃保护摘 profile：bundles 63 → 4
13:36  宿主把内存里的设置写回 cordis.patch.yml：19 582 字节 / 8 条（看起来"完整"）
13:31  crash-guard 跑：patch 完整 + 42 分钟前崩的（超出 30 分钟窗口）
       → 判「使用者主动关闭，不动」，插件一直没回来
```

补的就是这两处，缺一个都救不回来：

1. **证据加第二条**：崩溃日志比最新健康快照新也算。健康快照是配置健康时主动存的，
   只要崩溃后没人再存过健康快照，这条就一直成立——不受"多久才重启"影响。
2. **现场加一条**：bundles 断崖式减少。宿主会把 patch 重写成"完整"的，
   "patch 小/坏"这个现场会自己消失，只剩 bundles 从 63 掉到 4 这一个事实。

第三条配套改动：恢复 patch 时**优先挑最新的一份健康快照**，没有再挑"条目最多"的那份。
按字节数挑会挑到残壳（实测 22 条那份是 11-24 的旧配置，比 21 条那份更小但条目更多）。

## 它**不**做什么（边界）

- **不删任何包**：只新增缺失的 bundle（少一个可能是使用者故意的）。
- **不删任何备份**：崩溃保护自己留的 `.bak-*` 原样留着，自愈只新增 `.bak-heal-*`。
- **不猜、不造**：没有**明确更大**的 patch 备份时就只报告，不合成一份假的配置
  （崩溃保护写的空壳也叫 `.bak-*`，拿它恢复等于没恢复）。
- **不阻塞启动**：后台执行，所有 IO 错误只记一笔，永不抛。
- **不放行插件**：版本门槛的临时放行归 guard-check；本插件只在**有崩溃证据**时把刚放行的坏插件隔离（撤销豁免 + 停用）。
- **不连坐**：只撤销刚放行的那一对 `包@版本 / 运行时`、只停用那一个 bundle；不碰别的插件、不改第三方 manifest。

## 临时放行的崩溃隔离（0.5.0，2026-12-22）

guard-check 0.8.0 对符号齐全的第三方做宿主原生**精确版本豁免**后，会把每条 `{ name, version, runtime, grantedAt }` 记在
`<DSH_HOME>/guard-check/exemptions.json`。本插件启动（`healAndSnapshot`）或手动 `crash_guard_heal(confirm=true)` 时先跑
`src/exempt-rollback.js`：

1. **判据**（`planQuarantine`，纯函数）：有崩溃证据（`recentCrash` 或 `crashSinceSnapshot`）；且放行在最近 `QUARANTINE_WINDOW_MS`（默认 6 小时）窗口内（缺时间戳时看最近 6 小时内有没有崩溃日志）；已标 `quarantined: true` 的不重复处理。没有崩溃证据时一条都不隔离。
2. **动作**（`quarantineExemptions`）：对每一条要隔离的——
   - 撤销精确版本豁免：宿主 `pluginManager.setVersionExemption(key, runtime, false, true)`；没有 `pluginManager`（全局层的 crash-guard 有时只是没有这个服务）时退回文件级：从 `compatibility.json` 摘掉该 key 的当前 runtime（别的 runtime 不动），写前留 `compatibility.json.bak-guard-*`；
   - 停用该 bundle：宿主 `pluginManager.setBundleEnabled(name, false)`；没有宿主时从 `dsh.profile.bundles` 摘掉这一个名字，写前留 `package.json.bak-guard-*`；
   - 台账标 `quarantined: true` + `quarantinedAt` + 原因；宿主调用失败时把失败原因写进 `quarantineError` 并报进 `outcome.quarantine.errors` / `actions`（**不假装成功**）。
3. **然后**：`healOnce` 照原有判据恢复 bundles / patch，但**被隔离的名字**从恢复清单里剔除——只关有问题的那个，其余插件照常恢复；下一轮 guard-check 的 `planExemptions` 对 `quarantined: true` 的同一 `包@版本` 直接 `skip`。
4. 结论落进 `last.json` 的 `quarantine: { quarantined, actions, errors }`。

**验证边界**：`test/exempt-rollback.test.mjs` 用临时目录 + 模拟 `pluginManager` 覆盖判据、宿主路径与文件级兜底、以及 `healOnce` 的恢复排除；**未在真机上制造一次放行后崩溃**（真实崩溃隔离路径未实测，风险如实保留）。

## 配置变更即存快照（0.6.0，2026-12-25）

30 分钟的定时快照有一个窗口期：那 30 分钟内改过的插件配置（`cordis.patch.yml` / `package.json`）如果随后崩溃，自愈只能恢复到上一份，等于把改动回退掉。
现在 `scheduleSnapshots` 额外每 2 秒比较两个文件的 mtime，**变了就调用一次同一套 `snapshotIfHealthy`**（去重靠内容哈希，内容没变不写盘）。

- 用 mtime 轮询而不是 `fs.watch`：Windows 上 `watcher.close()` 在 `node --test` 里会卡住退出；轮询句柄 `unref()`，不影响进程退出。
- 测试注入假定时器时默认不启用轮询（`watchFiles` 缺省 = 用的是真 `setInterval`）；显式传 `watchFiles: true` 可单独测它。
- 单测：`heal-once.test.mjs`「配置文件 mtime 变了 → mtime 轮询会触发快照」。

## 本目录内容

| 文件 | 职责 |
| :--- | :--- |
| `index.js` | 宿主入口：启动后跑一次自愈（一进程一次）+ 注册 3 个工具 |
| `src/heal.js` | **纯判据**：`planHeal()` / `pickBestBackup()`，不碰磁盘、可单测 |
| `src/evidence.js` | **崩溃证据采集**：`hasRecentCrash()` / `hasCrashSinceSnapshot()`（只读日志目录） |
| `src/exempt-rollback.js` | **临时放行隔离**：`planQuarantine()` / `quarantineExemptions()` / `readExemptionLedger()`，只处理 guard-check 写的放行台账 |
| `src/profile.js` | profile 读写：读真实状态；写回**必先备份**、只增不删、错误只返回不抛 |
| `src/snapshot.js` | 健康快照：配置健康时主动存 `.bak-good-*`（patch 与 bundles 各一份） |
| `cordis.patch.yml` | bundle patch（一行 insert） |
| `test/` | `node --test`：判据、备份挑选、真实文件系统的写回与幂等 |

## 工具（没有设置页，全靠这两个）

| 工具 | 作用 |
| :--- | :--- |
| `crash_guard_status` | 只读：现在是否处于被摘状态、还缺哪些包、上次自愈做了什么 |
| `crash_guard_heal` | 写操作（要 `confirm: true`）：立刻跑一次自愈（顺手补一份健康快照） |
| `crash_guard_snapshots` | 只读：有几份合格快照、最新一份多大、当前配置够不够格再存 |

结论同时落盘到 `<DSH_HOME>/crash-guard/last.json`，跨重启可查。

## 验证

```powershell
cd plugins/crash-guard; node --test test/*.test.mjs
```

真机端到端（**故意弄坏一个 client.js**，看它自愈到能启动）：

```powershell
# 1. 弄坏一个插件的客户端半边
copy <插件>/client.js <插件>/client.js.bak-e2e
'window.__ModuleLoader__.load({ id: "x", factory() { throw new Error("半成品") } })' | Set-Content <插件>/client.js
# 2. 重启 DSH → 渲染器 web boot 失败 → 崩溃保护把 profile 摘掉
# 3. 再启动 → 本插件从全局 patch 层加载 → 把 bundles 与 patch 写回
# 4. 恢复那个 client.js，重启 → 全部插件回来
```

## 健康快照（2026-11-21 补）

原来的能力是「崩了以后从 `.bak-*` 里恢复」。2026-11-21 实测发现一个致命缺口：

> 目录里**所有** `.bak-*` 都只有 217~1407 字节，而完整配置是 33~36 KB。
> 也就是说崩溃后**没有任何一份合格备份可恢复**，自愈只能写「没有可用的 patch 备份」。

补的就是这一环：**配置健康时主动存一份**。

| 项 | 行为 |
| :--- | :--- |
| 触发 | 启动自愈之后；以及 `crash_guard_heal` 手动自愈之后 |
| 条件 | 字节数 ≥ 6000 **且** 条目数 ≥ 2（`snapshotMinEntries` 可配） |
| 存放 | `cordis.patch.yml.bak-good-<时间戳含毫秒>`，就在 profile 目录里 |
| 为什么叫这个名 | 这样现有的 `pickBestBackup`（只认 `cordis.patch.yml.bak-*` + 字节数）**一行不用改**就能选中它 |
| 去重 | 内容哈希相同就不再存（否则每分钟检查一次会把目录刷满） |
| 保留 | 最近 30 份（`snapshotKeep` 可配），只删**自己的** `bak-good-*`，崩溃保护的 `.bak-<时间戳>` 一律不碰 |
| 残壳 | **绝不存**——把坏东西固化成"最新备份"比不存更糟 |

**恢复演练（实测，2026-11-21）**：

```
① 造崩溃残壳：307 字节
② 自愈判定：needed=true「cordis.patch.yml 只有 307 字节（疑似被清过）」
③ 选中备份：cordis.patch.yml.bak-good-20261121-054317-635（36049 字节）
④ 恢复后：36049 字节 / 21 条
✅ 21 条完整回来
```
