/**
 * 崩溃自愈的**纯判据**：只看数据，不碰磁盘。
 *
 * ## 为什么需要它
 *
 * 2026-11-19 / 11-20 / 11-21 三次真机崩溃，机制完全相同：
 *
 *   某个 `client.js` 在**半成品状态**被渲染器加载
 *     → `web boot: N entries did not activate`（渲染器侧 `qZ()` 直接 throw，**没有**"只丢坏的那一个"的开关）
 *     → DSH 的崩溃保护 `sanitizeProfile()` 把 profile 的 `cordis.patch.yml` 改名成 `.bak-<时间戳>`、
 *       并把 `dsh.profile.bundles` 恢复成只剩官方包
 *     → 使用者看到的是"所有插件都没了"
 *
 * 崩溃本身拦不住（插件自己就在那个被拼的客户端包里），但**后果可以立刻修回来**：
 * `sanitizeProfile` 是**非破坏性**的——它留了 `.bak-<时间戳>`，插件包还在 `node_modules` 里。
 *
 * ## 判据（2026-11-21 审计后重写：**三条同时成立**才恢复 bundles；2026-11-26 补第四条）
 *
 * 崩溃保护 `sanitizeProfile()` 是**两件事一起做**的：
 *
 *   1. 把 `dsh.profile.bundles` 摘成只剩官方包；
 *   2. 把 `cordis.patch.yml` 改名成 `.bak-<时间戳>`（或换成一个几百字节的空壳）。
 *
 * 但**光看这两件事分不开"崩溃保护"和"使用者主动关插件"**——实测本机两份备份：
 *
 * | 备份 | bundles | deps | 当时 patch |
 * | :--- | :--- | :--- | :--- |
 * | `package.json.bak-noplugins-20261121-124028` | **2** | 52 | 216 B（空壳） |
 * | `package.json.bak-crash3-20261121-101738` | **4** | 51 | 661 B（空壳） |
 *
 * 两者都是"bundles 少 + patch 空壳"，字段完全同形。所以判据是：
 *
 *   - bundles 偏少（`bundles.length < BUNDLES_MIN`，或清单里该装的缺失）；
 *   - **且** 有崩溃证据（`recentCrash` 或 `crashSinceSnapshot`，见下）；
 *   - **且** 现场像崩溃保护干的：patch 小/坏（`patch.broken === true` 或
 *     `patch.size < PATCH_MIN_BYTES`）**或** bundles 断崖式减少（`massiveDrop`）。
 *
 * ### 2026-11-26：为什么"patch 小/坏"不能是唯一现场
 *
 * 那次真机崩溃（12:43 web boot 失败）之后，崩溃保护在**下次启动**（13:31）摘了 profile；
 * 紧接着宿主把内存里的设置写回 patch（13:36，8 条 / 19 KB）。等 crash-guard 再跑时，
 * patch 已经"完整"了，只剩 bundles 从 63 掉到 4。旧判据因此判"使用者主动关闭，不动"，
 * 插件一直没回来。所以补两条：
 *
 *   - **证据**：崩溃日志比**最新健康快照**更新也算（`crashSinceSnapshot`）——
 *     不再只认"最近 30 分钟"，因为"崩了 → 过一阵才重启"很常见（那次隔了 48 分钟）；
 *   - **现场**：bundles 断崖式减少（`massiveDrop`）与 patch 小/坏**并列**，任一成立即可。
 *
 * ### 为什么宁可少恢复一次
 *
 * 恢复 bundles 是**唯一会覆盖使用者意图**的动作；而"DSH 打不开"的真正病灶是 patch 坏了，
 * 不是 bundles 少。所以没有崩溃证据时一律不动（使用者点两下就能开回来），
 * 也不要每次开机把人家关掉的插件全打开。
 *
 * ### patch 小但 bundles 完整 → 也不是崩溃保护，**不动**
 *
 * 崩溃保护是两件事一起做的，只小不小 bundles 说明不是它。实测一份 67 字节的**合法** patch
 * 被判"疑似被清过"，然后被一份几个月前的 36 KB 旧备份整份覆盖——使用者主动精简的配置被静默回滚。
 *
 * ## 崩溃循环熔断（2026-11-21 审计）
 *
 * 崩溃保护**只摘 bundles、保留 dependencies**（实测三份备份 deps 分别是 49/51/52），
 * 所以"按 deps 过滤"挡不住批量复活：如果崩溃是某个插件引起的，摘掉它 → 自愈装回去
 * → 下次启动再崩 → 再摘 → 再装。使用者看到的是"每次开机都崩一次"。
 *
 * 所以这里读上一次自愈的结论（`<DSH_HOME>/crash-guard/last.json`）：上次**有动作**、
 * 且发生在 `LOOP_WINDOW_MS`（10 分钟）内 → 本轮只恢复官方包，第三方插件留给人工确认。
 *
 * 判据都**只报警不动手**：真正要不要写盘由调用方（`apply()`）决定，且必须**有备份**才动手。
 */

/** 少于这个数就认为"bundles 偏少"（官方 base + web-app = 2）。 */
export const BUNDLES_MIN = 3

/**
 * `cordis.patch.yml` 小于这个字节数就认为"小"（**单独不构成**自愈理由，见文件头）。
 *
 * 依据：2026-11-19/20/21 三次被清之后分别是 1390 / 661 / 661 字节，
 * 而完整备份是 29 977 / 36 049 字节。6000 是个安全的中间值。
 *
 * 注意：它**不是**"合法 patch 的下限"——实测有一份 67 字节的合法 patch。
 * 所以它只在"bundles 也偏少"时参与判定；`pickBestBackup` 仍用它筛掉空壳备份。
 */
export const PATCH_MIN_BYTES = 6000

/**
 * 崩溃循环熔断窗口：上次自愈后这么久之内又崩，就只恢复官方包。
 *
 * 为什么是 10 分钟：正常"崩 → 自愈 → 重启"在 1~2 分钟内完成；10 分钟足够覆盖
 * 一次重启 + 人工看一眼的时间，又短到不会把"隔天又崩"误判成循环。
 */
export const LOOP_WINDOW_MS = 10 * 60 * 1000

/**
 * 「断崖式减少」的判据（2026-11-26 补）：当前 bundles 只剩最完整备份的这么多比例以下，
 * 且至少少了 `MASSIVE_DROP_MIN` 个，才算崩溃保护摘过。
 *
 * 为什么需要它：崩溃保护摘完 profile 之后，**宿主自己会把 patch 重写一遍**
 * （把内存里的设置写回 `cordis.patch.yml`，实测 8 条 / 19 KB）。于是"patch 也小/坏"
 * 这条判据在下次启动时已经消失，只剩"bundles 从 63 掉到 4"这一个现场。
 * 只看 patch 会把这种情况永远判成"使用者主动关闭"。
 *
 * 为什么门槛这么高：恢复 bundles 是唯一会覆盖使用者意图的动作。一次关掉一半以上、
 * 且至少 5 个插件，不是"顺手关两个"能造成的；真发生了，使用者也只需要再关一次。
 */
export const MASSIVE_DROP_RATIO = 0.5
export const MASSIVE_DROP_MIN = 5
/** 备份本身少于这个数时不启用断崖判据（小 profile 关两个就过半，不能算证据）。 */
export const MASSIVE_DROP_FLOOR = 10

/** 官方包：不在 `dependencies` 里，但必须有；熔断时也只恢复它们。 */
const OFFICIAL_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']

/**
 * 判断当前 profile 是否需要自愈。
 *
 * ## 为什么"在 dependencies 里"还不够（必须验 installed）
 *
 * `dependencies` 只说明**声明过**，不说明**装得出来**。三种情况都会让宿主加载 bundle 时失败：
 * `link:` / `file:` 的源目录被删、pnpm 安装失败、包目录里没有 `package.json`。
 * 2026-11-21 的真事故就是第一种：删掉 `file:` 依赖的源目录后，整个 profile 的 pnpm 安装全部失败
 * （见 `docs/设计/装配与调试.md`）。自愈若把这种包写回 `bundles`，等于**亲手制造下一次崩溃**——
 * 崩溃保护刚把 profile 摘干净，我们又塞进一个装不出来的包。
 *
 * 所以调用方应传 `profile.installed`（node_modules 里**真的解析得到**的包名）；
 * 不传时退回旧行为（只看 deps），保证老调用方与既有单测不破。
 *
 * @param {object} input
 * @param {{ bundles?: string[], deps?: string[], installed?: string[] }} input.profile 现在 profile 上的真实状态
 *   `installed` 可选：node_modules 里真的解析得到的包名；给了就作为写回的硬门槛。
 * @param {{ enabled?: string[] }} input.manifest 期望环境清单
 * @param {{ size?: number, broken?: boolean } | null} [input.patch] 现在 `cordis.patch.yml` 的大小与结构校验结论
 *   `broken` 由 `profile.js` 用结构校验算出（不是合法 YAML patch 列表时为 true）；`undefined` 按 `false` 处理。
 * @param {{ at?: string, actions?: string[] } | null} [input.lastHeal] 上一次自愈的结论（`last.json` 的内容）
 * @param {boolean} [input.recentCrash] 最近有没有崩溃证据（`index.js` 扫 `crash-*.log` 得出）。
 *   缺省 `false`：**没有证据就不恢复 bundles**——宁可少恢复一次，也不推翻使用者主动关插件的状态。
 * @param {boolean} [input.crashSinceSnapshot] 崩溃日志是否比**最新健康快照**更新
 *   （= 上次健康之后崩过）。与 `recentCrash` 任一成立即算有证据；缺省 `false`。
 * @param {number | null} [input.bestBundles] 最完整的那份 `package.json.bak-*` 里的 bundle 数。
 *   给了才启用"断崖式减少"判据；缺省 `null`（老调用方行为不变）。
 * @param {number} [input.now] 当前毫秒时间戳（测试可注入）
 * @returns {{ needed: boolean, reasons: string[], restoreBundles: string[], loopBreak: boolean }}
 *   `restoreBundles` 是**可以安全写回**的包名：官方包总是允许；其余必须
 *   「清单里有 + profile 依赖里有 +（没给 installed 或 installed 里真的有）」，
 *   且**不在熔断窗口内**（熔断时第三方插件一律不写回）。
 */
export function planHeal({
  profile = {},
  manifest = {},
  patch = null,
  lastHeal = null,
  recentCrash = false,
  crashSinceSnapshot = false,
  bestBundles = null,
  now = Date.now(),
} = {}) {
  const bundles = Array.isArray(profile.bundles) ? profile.bundles : []
  const deps = Array.isArray(profile.deps) ? profile.deps : []
  // 没给 installed 时保持 null（= 不启用这道门槛），而不是空数组——
  // 空数组的语义是"一个都没装上"，两者不能混。
  const installed = Array.isArray(profile.installed) ? profile.installed : null
  const wanted = Array.isArray(manifest.enabled) ? manifest.enabled : []
  const reasons = []

  // ---- 1. bundles 是否偏少 ----
  const bundlesShort = bundles.length < BUNDLES_MIN
  const missing = wanted.filter((name) => !bundles.includes(name))
  const bundlesIncomplete = bundlesShort || missing.length > 0

  // ---- 2. patch 是否完整 ----
  // `broken` 由 profile.js 的结构校验给出；老调用方不传时按 false 处理（不因此判坏）。
  const patchBroken = patch?.broken === true
  const patchSize = patch && typeof patch.size === 'number' ? patch.size : null
  const patchSmall = patchSize !== null && patchSize < PATCH_MIN_BYTES
  // patch 文件整个不在（崩溃保护会把它改名成 .bak-*）也算"不完整"。
  const patchMissing = patch === null || patchSize === null
  const patchIntact = !patchBroken && !patchSmall && !patchMissing

  // ---- 3. 崩溃证据（两条任一成立）----
  const evidence = recentCrash === true || crashSinceSnapshot === true

  // ---- 4. bundles 是否断崖式减少（2026-11-26 补：宿主会把 patch 重写回"完整"）----
  const bestCount = typeof bestBundles === 'number' && bestBundles > 0 ? bestBundles : null
  const dropped = bestCount === null ? 0 : bestCount - bundles.length
  const massiveDrop =
    bestCount !== null &&
    bestCount >= MASSIVE_DROP_FLOOR &&
    dropped >= MASSIVE_DROP_MIN &&
    bundles.length <= bestCount * MASSIVE_DROP_RATIO

  // ---- 5. 判据：bundles 偏少 **且** 有崩溃证据 **且** 现场像崩溃保护干的 ----
  let needed = false
  if (bundlesIncomplete) {
    if (!evidence) {
      // 光看 bundles + patch 分不开"崩溃保护"和"使用者主动关插件"（两份真机备份同形），
      // 所以没有崩溃证据时一律不动：宁可少恢复一次，也不推翻使用者的意图。
      reasons.push('bundles 偏少但缺少崩溃证据（最近 30 分钟内没有 crash-*.log，也没有比最新健康快照更新的崩溃日志），判断为使用者主动关闭，不动')
    } else if (patchIntact && !massiveDrop) {
      // patch 完整且不是断崖式减少：崩溃保护两件事一起做，所以不是它干的，绝不能装回去。
      reasons.push(`bundles 偏少但 patch 完整（${patchSize} 字节）且不是断崖式减少（${bundles.length}/${bestCount ?? '?'}），判断为使用者主动关闭，不动`)
    } else {
      needed = true
      if (bundlesShort) {
        reasons.push(`插件清单只剩 ${bundles.length} 个 bundle（崩溃保护的招牌症状）`)
      } else {
        reasons.push(`${missing.length} 个「该装」的插件不在 bundles 里：${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ' …' : ''}`)
      }
      if (massiveDrop) {
        reasons.push(`bundles 从 ${bestCount} 个掉到 ${bundles.length} 个（断崖式减少，崩溃保护摘过）`)
      }
      if (patchBroken) {
        reasons.push('cordis.patch.yml 结构损坏（不是合法的 YAML patch 列表）')
      } else if (patchMissing) {
        reasons.push('cordis.patch.yml 不存在（崩溃保护会把它改名成 .bak-*）')
      } else if (patchSmall) {
        reasons.push(`cordis.patch.yml 只有 ${patchSize} 字节（疑似被清过）`)
      } else {
        reasons.push(`cordis.patch.yml 已被宿主重写回 ${patchSize} 字节（现场只剩 bundles 断崖），按崩溃保护处理`)
      }
    }
  } else if (!patchIntact) {
    // 问题 3 的核心：patch 小/坏但 bundles 完整 → 不是崩溃保护（它两件事一起做），不动。
    // 这里仍然写一句，让使用者知道"为什么没动"，而不是静默。
    reasons.push('cordis.patch.yml 偏小或结构异常，但 bundles 完整，判断不是崩溃保护所为，不动')
  }

  // ---- 4. 崩溃循环熔断：上次自愈有动作、且就在刚才 ----
  let loopBreak = false
  if (needed && lastHeal && Array.isArray(lastHeal.actions) && lastHeal.actions.length) {
    const at = Date.parse(lastHeal.at)
    const elapsed = now - at
    // 时钟回拨（elapsed < 0）时不熔断：宁可全量恢复，也不因为时间戳异常把插件永久关着。
    if (Number.isFinite(elapsed) && elapsed >= 0 && elapsed < LOOP_WINDOW_MS) {
      loopBreak = true
      reasons.push(
        `上次自愈后 ${Math.round(elapsed / 60000)} 分钟内又崩（熔断窗口 ${LOOP_WINDOW_MS / 60000} 分钟），` +
          '本轮只恢复官方包，第三方插件需人工确认',
      )
    }
  }

  // 只写回"清单里该有 + profile 确实装着 + 真的装得出来"的包；官方包（base / web-app）
  // 不在 dependencies 里，但必须有，所以按名字单独放行。
  // installed 是本次修复的核心：deps 里有但 node_modules 里解析不到（link: 源目录被删、
  // pnpm 装失败、包目录缺 package.json）的包写回 bundles 会直接制造下一次崩溃。
  const depsSet = new Set(deps)
  const installedSet = installed ? new Set(installed) : null
  const restoreBundles = wanted.filter((name) => {
    if (OFFICIAL_BUNDLES.includes(name)) return true
    // 熔断：第三方插件一个都不写回，等人工确认到底是哪个引起的崩溃。
    if (loopBreak) return false
    if (!depsSet.has(name)) return false
    return installedSet === null || installedSet.has(name)
  })

  return { needed, reasons, restoreBundles, loopBreak }
}

/**
 * 从 profile 目录里的备份挑出可用的那一份。
 *
 * 只认**明确更大的那一份**：崩溃保护写的空壳也会叫 `.bak-*`，
 * 拿它去恢复等于没恢复（这一条是 2026-11-21 差点踩的坑）。
 *
 * @param {Array<{ name: string, size: number, mtimeMs: number }>} files
 * @param {number} [minBytes] 低于它的视为空壳
 * @returns {{ name: string, size: number, mtimeMs: number } | null} 最新的可用备份
 */
export function pickBestBackup(files, minBytes = PATCH_MIN_BYTES) {
  const usable = (Array.isArray(files) ? files : [])
    .filter((file) => file && typeof file.size === 'number' && file.size >= minBytes)
    .sort((left, right) => (right.mtimeMs || 0) - (left.mtimeMs || 0))
  return usable.length ? usable[0] : null
}
