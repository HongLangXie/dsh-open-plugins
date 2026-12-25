/**
 * dsh-plugin-crash-guard — 崩溃后的**自愈**（后台插件，**没有设置项**）。
 *
 * 2026-11-21 的取舍：其它办法一直不奏效时，改用插件方案可以接受；
 * 插件只在后台运行，设置里不需要设置项。
 *
 * ## 它解决什么（三次真机崩溃的共同后果）
 *
 * 2026-11-19 / 11-20 / 11-21：
 * 某个 `client.js` 半成品被渲染器加载 → `web boot: N entries did not activate`
 * → 崩溃保护 `sanitizeProfile()` 把 profile 的 `cordis.patch.yml` 改名成 `.bak-<时间戳>`、
 *   把 `dsh.profile.bundles` 摘成只剩官方包 → **使用者看到"所有插件都没了"**。
 *
 * 崩溃本身拦不住（渲染器侧 `qZ()` 直接 throw，没有"只丢坏的那一个"的开关；
 * 而且本插件自己就在那个被拼的客户端包里）。但 `sanitizeProfile` 是**非破坏性**的：
 * 备份还在、包还在 `node_modules` 里——所以**后果可以立刻修回来**。
 *
 * ## 为什么它必须挂在 `$DSH_HOME/cordis.patch.yml`
 *
 * profile 被摘时，profile 的 `dsh.profile.bundles` 里没有本插件 → 加载不到。
 * 全局 patch 层（home-level）在**每次启动都读**、且优先级高于 profile 的 patch
 * （实测：`dsh --profile <p> --dump-config` 里能看到 home 层插入的行），
 * 所以装到这里才真的"崩溃之后还在"。
 * 安装命令（一次性，写进 README）：
 *
 *   $DSH_HOME/cordis.patch.yml:
 *     - insert:
 *         - id: crash-guard
 *           name: dsh-plugin-crash-guard
 *
 * ## 边界（三条，按"最容易出事的顺序"）
 *
 * 1. **只自愈、不自作主张**：只新增缺失的 bundle、只从**明确更大**的备份恢复 patch；
 *    绝不删任何包、绝不删任何备份、绝不改使用者自己写的配置。
 * 2. **一次进程只成功一次**：用 `globalThis` 标记，热重载重跑 `apply()` 不会重复写盘；
 *    但**只有自愈真的跑完（`error === null`）才置位**——一次瞬时 IO 失败不该让整轮自愈永久放弃，
 *    失败时允许重试，同一进程最多 3 次。
 * 3. **写失败不抛**：所有 IO 错误只记一笔，插件把宿主搞挂是最糟的结局。
 *
 * ## 2026-11-21 事故（本插件自己造成的，已修）
 *
 * 恢复 patch 时按 `.bak-*` 前缀挑备份，把 goat 插件的**状态 JSON**
 * （`cordis.patch.yml.commandcode-goat-*.json`）当成了 patch 写回去 →
 * 宿主报 `overlay ... must be a top-level YAML array of loader patch entries` →
 * **DSH 直接打不开，连"关掉所有插件"都救不了**（坏的是 patch 文件本身）。
 *
 * 修法（两道闸，缺一不可）：
 *   - `listPatchBackups` 只认 `cordis.patch.yml.bak-*` 一种形状；
 *   - `restorePatch` 写盘前**读内容验一遍**（首行有效内容必须是 `-` 或 `[`）。
 */

import path from 'node:path'
import { readFile } from 'node:fs/promises'

import { planHeal, pickBestBackup, PATCH_MIN_BYTES } from './src/heal.js'
import { countEntries, judgeHealth, snapshotIfHealthy } from './src/snapshot.js'
import { scheduleSnapshots } from './src/snapshot-schedule.js'
import { readLedger, writeLedger } from './src/ledger.js'
import { hasCrashSinceSnapshot, hasRecentCrash, RECENT_CRASH_WINDOW_MS } from './src/evidence.js'
import { planQuarantine, quarantineExemptions, crashLogMtimes, readExemptionLedger, QUARANTINE_WINDOW_MS } from './src/exempt-rollback.js'
import {
  pickBestPackageBackup,
  readProfileState,
  resolveDshHome,
  resolveProfileName,
  restoreBundles,
  restorePatch,
} from './src/profile.js'

export { hasCrashSinceSnapshot, hasRecentCrash, RECENT_CRASH_WINDOW_MS, QUARANTINE_WINDOW_MS }

export const name = 'crash-guard'

/** 只依赖 `tools`（注册那三个查询/执行工具）；可选的其它服务一律软取。 */
export const inject = ['tools']

/** 一次进程只成功自愈一次：热重载会重跑 apply()，不能重复写盘。 */
const BOOT_MARK = '__dshCrashGuardHealed'

/** 同一进程最多试几次：失败（`error !== null`）时允许重试，但不能无限重试。 */
const BOOT_TRIES = '__dshCrashGuardHealTries'
const MAX_BOOT_TRIES = 3

/**
 * 挑"恢复 patch 用"的那份备份。
 *
 * 优先级：
 *   1. **最新一份健康快照**（`cordis.patch.yml.bak-good-*`）——它是配置健康时主动存的，
 *      最接近"上次好的样子"；2026-11-26 的现场就是它（30 KB / 21 条）；
 *   2. 没有健康快照时，挑**条目最多**的那份（同条目取更新）——与 `tools/repair-profile.mjs`
 *      同一口径：崩溃残片可能更大但条目更少，按大小挑会挑到残壳。
 *
 * 为什么不一律挑"条目最多"：更老的备份可能带着后来删掉的插件配置（实测 11-24 那份 22 条），
 * 恢复它等于把旧配置带回来。健康快照是"最近一次确认健康"，比"历史上最多"更准。
 *
 * @returns {Promise<{ name: string, size: number, mtimeMs: number, entries: number } | null>}
 */
async function pickRestorePatchBackup(dir, backups) {
  const usable = []
  for (const file of Array.isArray(backups) ? backups : []) {
    if (!file || typeof file.size !== 'number' || file.size < PATCH_MIN_BYTES) continue
    try {
      const entries = countEntries(await readFile(path.join(dir, file.name), 'utf8'))
      if (entries > 0) usable.push({ ...file, entries })
    } catch {
      // 读不到就跳过这一份
    }
  }
  if (!usable.length) return null
  const goods = usable.filter((file) => file.name.includes('.bak-good-'))
  if (goods.length) return goods.sort((left, right) => right.mtimeMs - left.mtimeMs)[0]
  return usable.sort((left, right) => right.entries - left.entries || right.mtimeMs - left.mtimeMs)[0]
}

export function apply(ctx, config = {}) {
  const home = resolveDshHome()
  const profile = resolveProfileName(process.env, config)
  // 自愈结论落盘，便于事后查证（不依赖宿主日志，宿主日志里看不到插件 ctx.logger 输出）
  const ledgerFile = path.join(home, 'crash-guard', 'last.json')

  registerTools(ctx, { home, profile, ledgerFile })

  // 低频定时快照：启动时那一次之后，配置还可能被别的插件改（见 SNAPSHOT_INTERVAL_DEFAULT_MS）。
  // 放在 BOOT_MARK 早退**之前**：热重载会重跑 apply()，旧定时器已被 ctx.effect 的清理函数
  // 清掉，这里必须重新挂上，否则热重载一次就永久失去定时快照。
  scheduleSnapshots({ ctx, config, home, profile, ledgerFile })

  if (globalThis[BOOT_MARK]) return
  const tries = Number(globalThis[BOOT_TRIES]) || 0
  if (tries >= MAX_BOOT_TRIES) return
  globalThis[BOOT_TRIES] = tries + 1

  // 后台执行：不阻塞宿主启动，也不让任何异常冒到启动路径上。
  //
  // 顺序很重要：**先自愈（用已有备份修回去），再存快照（把修好的这份留下来）**。
  // 反过来会把"刚崩完的残壳"当成健康配置存下来——那是把坏东西固化成最新备份，
  // 比不存更糟（见 src/snapshot.js 文件头）。
  void healAndSnapshot({ home, profile, config, ledgerFile, ctx }).catch(() => {})
}

/**
 * 自愈 + 快照的完整启动链（**永不抛**）。
 *
 * 与旧写法的区别：快照结果不再被丢弃，而是写进 `outcome.snapshot` 后**再落一次盘**，
 * 于是 `last.json` 里能看到 `snapshot: { saved, reason, name }`——复核时不用再靠推断。
 *
 * @returns {Promise<object>} 自愈结论（含 `snapshot` 字段）
 */
export async function healAndSnapshot({ home, profile, config = {}, ledgerFile, ctx = null } = {}) {
  const outcome = await healOnce({ home, profile, ledgerFile, ctx })
  // 只有真的跑完（没有 IO 错误）才置位：一次瞬时失败不该让整轮自愈永久放弃。
  if (outcome?.error === null) globalThis[BOOT_MARK] = true
  const snapshot = await snapshotAfterHeal({ home, profile, config, outcome })
  outcome.snapshot = snapshot
  // 第一次落盘发生在 healOnce 里（那时还没有 snapshot）；这里补写一次，让快照结果可见。
  if (ledgerFile) await writeLedger(ledgerFile, outcome)
  return outcome
}

/**
 * 自愈之后补一份**健康快照**。
 *
 * 为什么必须紧跟在自愈后面：`crash-guard` 原有能力是"崩了以后从备份修回来"，
 * 但 2026-11-21 实测发现本机**没有任何一份合格备份**（目录里所有 `.bak-*` 都只有
 * 217~1407 字节，而完整配置是 33 KB）。没东西可恢复，自愈就只能写"没有可用的 patch 备份"。
 *
 * 所以这一环补的是"健康时留一份"：配置够大、条目够多 → 存；残壳 → 一律不存。
 *
 * @returns {Promise<object>} 快照结果（**永不抛**）
 */
async function snapshotAfterHeal({ home, profile, config = {}, outcome }) {
  try {
    // 自愈报错时说明"当前配置是什么"都不确定，这时候存快照会把不确定性固化。
    if (outcome?.error) return { saved: false, reason: `自愈有错，不存快照：${outcome.error}` }
    const state = await readProfileState({ home, profile })
    if (!state?.patchPath) return { saved: false, reason: '找不到 patchPath' }
    return await snapshotIfHealthy({
      patchPath: state.patchPath,
      // 顺手把 profile 的 package.json 也存一份 `package.json.bak-good-*`：
      // 当前 bundles 里可能有历史备份里没有的包，崩溃后光靠 patch 快照回不来（见 src/snapshot.js）。
      pkgPath: state.pkgPath,
      minEntries: Number(config.snapshotMinEntries) > 0 ? Number(config.snapshotMinEntries) : 2,
      keep: Number(config.snapshotKeep) > 0 ? Number(config.snapshotKeep) : 30,
    })
  } catch (error) {
    return { saved: false, reason: `快照异常：${error?.message || error}` }
  }
}

/**
 * 跑一次自愈，并落盘结论。**永不抛**。
 *
 * @returns {Promise<object>} 结论（同时写进 `<DSH_HOME>/crash-guard/last.json`）
 */
export async function healOnce({ home, profile, ledgerFile, now = Date.now(), recentCrash, ctx = null } = {}) {
  const outcome = {
    at: new Date(now).toISOString(),
    home,
    profile,
    needed: false,
    reasons: [],
    actions: [],
    loopBreak: false,
    error: null,
  }
  try {
    let state = await readProfileState({ home, profile })
    // 最近的崩溃证据：区分"崩溃保护摘的"与"使用者主动关的"（两者 profile 字段同形）。
    // 调用方（工具/测试）可以显式传布尔值；不传才去扫日志目录。
    // 两条证据任一成立即可：① 最近 30 分钟有 crash-*.log；② 崩溃日志比最新健康快照更新
    // （2026-11-26：12:43 崩、13:31 才重启，48 分钟把 30 分钟窗口整个错过）。
    const crashEvidence = typeof recentCrash === 'boolean' ? recentCrash : await hasRecentCrash({ now })
    const crashSinceSnapshot =
      typeof recentCrash === 'boolean' ? false : await hasCrashSinceSnapshot({ dir: state.dir })

    // 0) 临时放行隔离（2026-12-22）：放行过的第三方插件若在放行后崩过，只撤销它的豁免并停用它，
    //    其余插件照常；已被隔离的同一包@版本 guard-check 不再自动放行。没有崩溃证据就不动。
    const quarantinedNames = new Set()
    try {
      const exemptLedger = await readExemptionLedger(home)
      const quarantinePlan = planQuarantine({
        ledger: exemptLedger,
        crashEvidence: crashEvidence || crashSinceSnapshot,
        crashLogMtimes: await crashLogMtimes(),
        now,
      })
      outcome.quarantine = { quarantined: [], actions: [], errors: [] }
      if (quarantinePlan.length) {
        const pm = typeof ctx?.get === 'function' ? ctx.get('pluginManager') ?? null : null
        const done = await quarantineExemptions({ home, profile, pm, plan: quarantinePlan, now: new Date(now) })
        outcome.quarantine = { quarantined: done.quarantined.map((item) => item.key), actions: done.actions, errors: done.errors }
        outcome.actions.push(...done.actions)
        for (const item of done.quarantined) quarantinedNames.add(item.name)
        if (done.errors.length) outcome.quarantine.error = done.errors.join('；')
        // 隔离写了盘（撤销豁免/停用 bundle），重新读一遍现场再交给下面的自愈判据。
        state = await readProfileState({ home, profile })
      }
    } catch (error) {
      outcome.quarantine = { quarantined: [], actions: [], errors: [String(error?.message ?? error)] }
    }

    // 恢复 bundles 的主来源是 `package.json.bak-*`（本机真实历史，不需要谁维护），
    // 清单只作为补充。2026-11-21 的教训：清单文件不存在时，只靠清单会"什么都没恢复"。
    const bestPkg = pickBestPackageBackup(state.packageBackups)
    const manifest = await readManifest(home)
    const wanted = mergeWanted(bestPkg?.bundles, manifest?.enabled).filter((name) => !quarantinedNames.has(name))
    // 上一次自愈的结论：用来判"刚修完又崩"（崩溃循环熔断）。
    const lastHeal = ledgerFile ? await readLedger(ledgerFile) : null
    const plan = planHeal({
      // `installed` 是 node_modules 里真的装得出来的包：只把能装的写回 bundles，
      // 否则写进去一个解析不了的包 = 制造下一次崩溃（见 src/profile.js 的 listInstalledPackages）。
      profile: { bundles: state.bundles, deps: state.deps, installed: state.installed },
      manifest: { enabled: wanted },
      patch: state.patch,
      lastHeal,
      recentCrash: crashEvidence,
      crashSinceSnapshot,
      // 断崖式减少的参照：最完整的那份 package.json.bak-* 里有几个 bundle。
      bestBundles: bestPkg ? bestPkg.bundles.length : null,
      now,
    })

    outcome.needed = plan.needed
    outcome.reasons = plan.reasons
    outcome.loopBreak = plan.loopBreak === true
    outcome.bundlesBefore = state.bundles.length
    outcome.crashSinceSnapshot = crashSinceSnapshot
    if (bestPkg) outcome.packageBackup = `${bestPkg.name}（${bestPkg.bundles.length} 个 bundle）`

    if (plan.needed) {
      // 只有**真的写盘**才算"需要重启"；"没有可用备份""熔断跳过 patch"这类只是报告。
      let wrote = false
      if (plan.restoreBundles.length) {
        const result = await restoreBundles({ pkgPath: state.pkgPath, pkg: state.pkg, wanted: plan.restoreBundles })
        if (result.changed) {
          outcome.actions.push(`bundles +${result.added.length}（${result.added.join(', ')}）`)
          wrote = true
        }
        if (result.error) outcome.error = result.error
      }

      // patch 的现场有三种：不存在 / 太小或结构坏 / **被宿主重写回完整大小但条目少了一半**
      // （2026-11-26）。第三种按"条目比最完整备份少 3 条以上"判，恢复时挑条目最多的那份。
      const richest = await pickRestorePatchBackup(state.dir, state.backups)
      const patchEntries = state.patch?.entries ?? 0
      const patchShrunk = richest !== null && richest.entries >= 5 && patchEntries < richest.entries - 2
      const needsPatch =
        state.patch === null ||
        state.patch.size < PATCH_MIN_BYTES ||
        state.patch.broken === true ||
        patchShrunk
      if (needsPatch && plan.loopBreak) {
        // 熔断时连 patch 也不恢复：patch 里的 insert 条目会直接加载第三方插件，
        // 恢复它等于绕过"本轮只恢复官方包"。
        outcome.actions.push('崩溃循环熔断：本轮不恢复 cordis.patch.yml（它可能重新加载第三方插件）')
      } else if (needsPatch) {
        const best = richest ?? pickBestBackup(state.backups)
        if (best) {
          const result = await restorePatch({ patchPath: state.patchPath, backupName: best.name })
          // 只有真的写进去了才记这条动作；被内容校验拒掉时把原因留进 error
          if (result.changed) {
            outcome.actions.push(
              `cordis.patch.yml ← ${best.name}（${best.size} 字节 / ${best.entries ?? '?'} 条，原 ${patchEntries} 条）`,
            )
            wrote = true
          } else if (result.error) outcome.error = result.error
        } else {
          outcome.actions.push('没有可用的 patch 备份（不猜、不造）')
        }
      }
      outcome.needsRestart = wrote
    }
  } catch (error) {
    outcome.error = String(error?.message || error)
  }
  if (ledgerFile) await writeLedger(ledgerFile, outcome)
  return outcome
}

/**
 * 合并两个"该装哪些"的来源，去重。
 *
 * 顺序：备份在前（它是本机真实历史），清单在后（补备份里没有的新插件）。
 */
function mergeWanted(fromBackup, fromManifest) {
  const out = []
  for (const list of [fromBackup, fromManifest]) {
    if (!Array.isArray(list)) continue
    for (const name of list) {
      if (typeof name === 'string' && name && !out.includes(name)) out.push(name)
    }
  }
  return out
}

/** 读期望环境清单（仓库那份 `tools/profile-manifest.json` 的运行时副本）。 */
async function readManifest(home) {
  const file = path.join(home, 'crash-guard', 'manifest.json')
  try {
    const { readFile } = await import('node:fs/promises')
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return { enabled: [] }
  }
}

/**
 * 三个工具（**没有设置页**，全靠工具与 `last.json`）。
 *
 * 为什么还要工具：使用者/agent 需要能问"上次自愈做了什么、现在还需不需要"。
 */
function registerTools(ctx, { home, profile, ledgerFile }) {
  if (!ctx?.tools?.register) return

  ctx.effect(() =>
    ctx.tools.register({
      name: 'crash_guard_status',
      description:
        '看崩溃自愈的状态（只读）：本机 profile 现在是否处于"被崩溃保护摘过"的状态、上次自愈做了什么、期望清单里还差哪些包。',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      output: {
        schema: {
          type: 'object',
          properties: {
            profile: { type: 'string' },
            healthy: { type: 'boolean' },
            reasons: { type: 'array', items: { type: 'string' } },
            missing: { type: 'array', items: { type: 'string' } },
            // 宿主只支持 type/oneOf/properties/required/additionalProperties/items/enum/const
            //（既不吃 type 数组，也不吃 nullable），所以"可能是 null"用 oneOf 表达。
            last: {
              oneOf: [
                { type: 'object', additionalProperties: true },
                { type: 'null' },
              ],
            },
          },
          required: ['profile', 'healthy', 'reasons', 'missing'],
        },
        render(_args, value) {
          const lines = [
            value.healthy ? `✓ ${value.profile} 状态正常` : `✗ ${value.profile} 需要自愈`,
            ...(value.reasons || []).map((line) => `  · ${line}`),
            ...(value.missing?.length ? [`  缺：${value.missing.join(', ')}`] : []),
          ]
          if (value.last) lines.push(`  上次自愈：${value.last.at} → ${(value.last.actions || []).join('；') || '无需动作'}`)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute() {
        const state = await readProfileState({ home, profile })
        const manifest = await readManifest(home)
        // 与 healOnce 同一口径：带上 lastHeal（熔断）、两条崩溃证据与断崖参照，
        // 否则工具会说"需要自愈"而实际自愈不会动手（或反过来）。
        const last = await readLedger(ledgerFile)
        const bestPkg = pickBestPackageBackup(state.packageBackups)
        const wanted = mergeWanted(bestPkg?.bundles, manifest?.enabled)
        const plan = planHeal({
          // 与 healOnce 同一口径：带上 installed，避免把装不出来的包算成"该装"
          profile: { bundles: state.bundles, deps: state.deps, installed: state.installed },
          manifest: { enabled: wanted },
          patch: state.patch,
          lastHeal: last,
          recentCrash: await hasRecentCrash(),
          crashSinceSnapshot: await hasCrashSinceSnapshot({ dir: state.dir }),
          bestBundles: bestPkg ? bestPkg.bundles.length : null,
        })
        return {
          profile,
          healthy: !plan.needed,
          reasons: plan.reasons,
          missing: wanted.filter((name) => !state.bundles.includes(name)),
          last,
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'crash_guard_heal',
      description:
        '立刻跑一次崩溃自愈（写操作）：只新增缺失的 bundle、只从明确更大的备份恢复 cordis.patch.yml；不删包、不删备份。需要 confirm=true。',
      parameters: {
        type: 'object',
        properties: { confirm: { type: 'boolean', description: '必须为 true 才真的写盘' } },
        required: ['confirm'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            applied: { type: 'boolean' },
            reasons: { type: 'array', items: { type: 'string' } },
            actions: { type: 'array', items: { type: 'string' } },
            needsRestart: { type: 'boolean' },
            // 同上：宿主不支持 type 数组与 nullable
            error: {
              oneOf: [
                { type: 'string' },
                { type: 'null' },
              ],
            },
          },
          required: ['applied', 'reasons', 'actions', 'needsRestart'],
        },
        render(_args, value) {
          if (!value.applied) return [{ type: 'text', text: '没有写盘（confirm 不是 true）' }]
          const lines = [
            value.actions.length ? `已自愈：${value.actions.join('；')}` : '检查通过，无需动作',
            value.needsRestart ? '→ 需要重启 DSH 才会加载回来' : '',
            value.error ? `注意：${value.error}` : '',
          ].filter(Boolean)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute({ confirm } = {}) {
        if (confirm !== true) {
          return { applied: false, reasons: [], actions: [], needsRestart: false, error: null }
        }
        const outcome = await healOnce({ home, profile, ledgerFile, ctx })
        // 手动自愈也要顺手补一份健康快照：这才是"以后崩了有东西可恢复"的前提。
        const snap = await snapshotAfterHeal({ home, profile, config, outcome })
        // 与启动链同一口径：快照结果也落进 last.json，复核时能看到"存了没、为什么没存"。
        outcome.snapshot = snap
        if (ledgerFile) await writeLedger(ledgerFile, outcome)
        return {
          applied: true,
          reasons: outcome.reasons,
          actions: snap?.saved ? [...outcome.actions, `健康快照 ${snap.name}（${snap.entries} 条）`] : outcome.actions,
          needsRestart: Boolean(outcome.needsRestart),
          error: outcome.error ?? null,
        }
      },
    }),
  )

  // 只读：看健康快照的家底。存在意义是"崩溃之后不用猜有没有东西可恢复"。
  ctx.effect(() =>
    ctx.tools.register({
      name: 'crash_guard_snapshots',
      description:
        '看健康快照清单（只读）：有几份合格备份、最新一份什么时候、当前配置条目数够不够格再存一份。崩溃后想确认"有没有东西可恢复"先看它。',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      output: {
        schema: {
          type: 'object',
          properties: {
            snapshots: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  bytes: { type: 'number' },
                  at: { type: 'string' },
                },
                required: ['name', 'bytes', 'at'],
              },
            },
            current: {
              type: 'object',
              properties: {
                bytes: { type: 'number' },
                entries: { type: 'number' },
                healthy: { type: 'boolean' },
                reason: { type: 'string' },
              },
              required: ['bytes', 'entries', 'healthy', 'reason'],
            },
            verdict: { type: 'string' },
          },
          required: ['snapshots', 'current', 'verdict'],
        },
        render(_args, value) {
          const lines = [
            value.snapshots.length
              ? `健康快照 ${value.snapshots.length} 份（最新 ${value.snapshots[0]?.at}，${value.snapshots[0]?.bytes} 字节）`
              : '⚠ 一份健康快照都没有——下次崩溃将无从恢复',
            `当前配置：${value.current.bytes} 字节 / ${value.current.entries} 条${value.current.healthy ? '（健康）' : `（不合格：${value.current.reason}）`}`,
            value.verdict,
          ]
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute() {
        const state = await readProfileState({ home, profile })
        const dir = state?.patchPath ? path.dirname(state.patchPath) : null
        const names = dir ? await listGoodSnapshots(dir) : []
        const snapshots = []
        for (const name of names.slice(0, 10)) {
          try {
            const st = await stat(path.join(dir, name))
            snapshots.push({ name, bytes: st.size, at: st.mtime.toISOString() })
          } catch {
            /* 读不到就跳过这一份 */
          }
        }
        let text = ''
        try {
          text = await readFile(state.patchPath, 'utf8')
        } catch {
          text = ''
        }
        const health = judgeHealth({ text })
        const verdict = snapshots.length > 0 && health.healthy
          ? '可以恢复：有快照、当前配置也健康'
          : snapshots.length > 0
            ? '当前配置不合格，但**有快照可恢复**（必要时跑 crash_guard_heal）'
            : health.healthy
              ? '当前配置健康但还没存快照——重启一次就会自动存'
              : '⚠ 当前配置不合格且没有快照：只能靠 .bak-* 里那些残缺备份'
        return {
          snapshots,
          current: { bytes: health.bytes, entries: health.entries, healthy: health.healthy, reason: health.reason },
          verdict,
        }
      },
    }),
  )
}
