/**
 * 动作层（`operations.js`）的测试。
 *
 * 重点是"姿态"：审计只读、清理默认只出计划、**彻底清空要两个开关**。
 * 隔离区本身的正确性在 `quarantine.test.mjs` 里测，这里测的是它被怎么用。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  SAFE_KINDS,
  applyCleanup,
  getAudit,
  listQuarantine,
  planCleanup,
  purgeQuarantine,
  restoreQuarantine,
  selectItems,
} from '../src/operations.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'residue-ops-'))
const exists = async (target) => {
  try {
    await readFile(target)
    return true
  } catch {
    const { lstat } = await import('node:fs/promises')
    try {
      await lstat(target)
      return true
    } catch {
      return false
    }
  }
}

/** 造一个有"安全档 + 需确认档"的小 HOME。 */
async function makeHome() {
  const home = await makeTmp()
  const desktop = path.join(home, 'profiles', 'desktop')
  await mkdir(desktop, { recursive: true })
  await writeFile(path.join(desktop, 'package.json'), JSON.stringify({ name: 'p', dependencies: {} }))
  // 8 个安装日志 + 默认保留 5 个 → 恰好 3 个进"安全"档。
  // mtime 要显式设，否则同一秒内写入的顺序不稳，"哪 3 个算旧"就飘了。
  const { utimes } = await import('node:fs/promises')
  const logs = path.join(desktop, '.plugin-manager', 'logs')
  for (let i = 1; i <= 8; i++) {
    const dir = path.join(logs, `operation-${String(i).padStart(3, '0')}`)
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, 'pnpm.log')
    await writeFile(file, `log ${i}\n`)
    const when = new Date(Date.now() - (8 - i) * 60_000)
    await utimes(file, when, when)
    await utimes(dir, when, when)
  }
  const link = path.join(home, 'profiles', 'node_modules', 'dsh-gone')
  await mkdir(path.dirname(link), { recursive: true })
  await symlink(path.join(home, 'gone-tree'), link, 'junction')
  const orphan = path.join(home, 'dsh-sync')
  await mkdir(orphan, { recursive: true })
  await writeFile(path.join(orphan, 'settings.json'), '{}')
  return home
}

test('selectItems：默认只挑安全档；点名时不看档位', () => {
  const items = [
    { kind: 'dangling-link', tier: 'safe', targets: ['/a'] },
    { kind: 'old-install-log', tier: 'safe', targets: ['/b'] },
    { kind: 'orphan-data-dir', tier: 'confirm', targets: ['/c'] },
    { kind: 'stale-backup', tier: 'confirm', targets: ['/d'] },
  ]
  assert.deepEqual(selectItems(items).items.map((item) => item.kind), ['dangling-link', 'old-install-log'])
  assert.deepEqual(selectItems(items).unmatched, [])
  // `kinds` 只允许安全档：传危险/需确认档必须**拒绝并说明原因**，不能静默替换
  assert.throws(() => selectItems(items, { kinds: ['orphan-data-dir'] }), /refuse-unsafe-kind/)
  assert.throws(() => selectItems(items, { kinds: ['undeclared-package'] }), /targets 逐个点名/)
  // 点名一个具体路径：就连"需确认"档也会被选中（调用方明确知道自己在点什么）
  const named = selectItems(items, { targets: ['/c'] })
  assert.deepEqual(named.items.map((item) => item.kind), ['orphan-data-dir'])
  assert.deepEqual(named.items[0].targets, ['/c'], '只选中被点名的那些路径，不整组搬')
  assert.deepEqual(named.unmatched, [])
  // 点名了审计里没有的路径：**必须报出来**，不能静默忽略
  //（真机上踩过：以为清了 12 个，实际只清了 11 个，而且没有任何提示）
  const partial = selectItems(items, { targets: ['/c', '/not/in/audit'] })
  assert.deepEqual(partial.items.map((item) => item.kind), ['orphan-data-dir'])
  assert.deepEqual(partial.unmatched, ['/not/in/audit'])
  assert.deepEqual(SAFE_KINDS, ['dangling-link', 'old-install-log'])
})

test('kinds 传危险档：planCleanup / applyCleanup 都**拒绝并说明原因**，一个字节都不动', async () => {
  const home = await makeHome()
  try {
    for (const kinds of [['undeclared-package'], ['stale-backup'], ['orphan-data-dir']]) {
      const plan = await planCleanup(home, { kinds })
      assert.equal(plan.ok, false, `${kinds} 必须被拒绝`)
      assert.equal(plan.error.code, 'unsafe-kind')
      assert.match(plan.error.message, /targets 逐个点名/)

      const applied = await applyCleanup(home, { kinds, apply: true })
      assert.equal(applied.ok, false, `${kinds} 带 apply: true 也必须被拒绝`)
      assert.equal(applied.error.code, 'unsafe-kind')
    }
    // 拒绝之后什么都没动：隔离区没建、孤儿目录还在
    assert.equal(await exists(path.join(home, 'residue')), false)
    assert.equal(await exists(path.join(home, 'dsh-sync')), true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计是只读的：跑完连隔离区目录都不该出现', async () => {
  const home = await makeHome()
  try {
    const result = await getAudit(home)
    assert.equal(result.ok, true)
    // 按类别断言，别写魔数：1 组断链（安全）+ 3 个旧日志（安全）+ 1 个孤儿目录（需确认）
    const byKind = {}
    for (const item of result.value.items) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1
    assert.deepEqual(byKind, { 'dangling-link': 1, 'old-install-log': 3, 'orphan-data-dir': 1 })
    assert.equal(await exists(path.join(home, 'residue')), false, '只读审计绝不能建隔离区目录')
    assert.deepEqual(result.value.quarantine, { batches: 0, bytes: 0, files: 0 })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('清理默认只出计划：**一个字节都不动**', async () => {
  const home = await makeHome()
  try {
    const plan = await planCleanup(home)
    assert.equal(plan.ok, true)
    // 默认只挑安全档：3 个旧日志 + 1 组断链；孤儿目录（需确认）不在里面
    assert.equal(plan.value.items, 4)
    assert.equal(plan.value.targets, 4, '3 个日志目录 + 1 个断链路径')
    assert.ok(!plan.value.detail.some((item) => item.kind === 'orphan-data-dir'), '需确认档默认不进计划')
    assert.equal(await exists(path.join(home, 'residue')), false, '出计划不该建隔离区')
    assert.equal(await exists(path.join(home, 'dsh-sync')), true)

    // applyCleanup 不带 apply: true —— 也必须只出计划
    const notApplied = await applyCleanup(home, {})
    assert.equal(notApplied.ok, true)
    assert.equal(notApplied.value.applied, false, '没有 apply: true 就不能动手')
    assert.equal(await exists(path.join(home, 'dsh-sync')), true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('清理真的搬：安全档进隔离区、原位空了；点名清"需确认"档也可以', async () => {
  const home = await makeHome()
  try {
    const result = await applyCleanup(home, { apply: true, note: '测试' })
    assert.equal(result.ok, true)
    assert.equal(result.value.applied, true)
    assert.equal(result.value.moved, 4, '3 个旧日志 + 1 个断链')
    assert.equal(result.value.skipped.length, 0)

    // 安全档的东西原位都空了
    assert.equal(await exists(path.join(home, 'profiles', 'node_modules', 'dsh-gone')), false)
    const logs = path.join(home, 'profiles', 'desktop', '.plugin-manager', 'logs')
    const { readdir } = await import('node:fs/promises')
    const left = (await readdir(logs)).sort()
    assert.equal(left.length, 5, '保留最近 5 个')
    assert.deepEqual(left, ['operation-004', 'operation-005', 'operation-006', 'operation-007', 'operation-008'], '走的必须是最旧那 3 个')
    // "需确认"档的孤儿目录**没被动**（没点名）
    assert.equal(await exists(path.join(home, 'dsh-sync')), true, '没点名就不该动需确认档')

    // 点名清那个孤儿目录
    const named = await applyCleanup(home, { apply: true, targets: [path.join(home, 'dsh-sync')], note: '孤儿目录' })
    assert.equal(named.value.moved, 1)
    assert.equal(await exists(path.join(home, 'dsh-sync')), false)

    const listed = await listQuarantine(home)
    assert.equal(listed.value.batches.length, 2, '两个批次各自独立')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('还原：默认只出计划；apply 之后逐字节回到原位', async () => {
  const home = await makeHome()
  try {
    const orphan = path.join(home, 'dsh-sync')
    const before = await readFile(path.join(orphan, 'settings.json'), 'utf8')
    const applied = await applyCleanup(home, { apply: true, targets: [orphan] })
    const batch = applied.value.batch
    assert.equal(await exists(orphan), false)

    const plan = await restoreQuarantine(home, batch)
    assert.equal(plan.ok, true)
    assert.equal(plan.value.applied, false, '默认只出计划')
    assert.equal(await exists(orphan), false, '出计划时还没还原')

    const done = await restoreQuarantine(home, batch, { apply: true })
    assert.equal(done.value.applied, true)
    assert.equal(done.value.restored.length, 1)
    assert.deepEqual(done.value.failed, [])
    assert.equal(await readFile(path.join(orphan, 'settings.json'), 'utf8'), before, '内容一模一样地回来了')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('彻底清空：**必须两个开关同时给**，且只销毁隔离区里的批次', async () => {
  const home = await makeHome()
  try {
    const orphan = path.join(home, 'dsh-sync')
    const applied = await applyCleanup(home, { apply: true, targets: [orphan] })
    const batch = applied.value.batch

    for (const flags of [{}, { apply: true }, { confirm: true }]) {
      const refused = await purgeQuarantine(home, batch, flags)
      assert.equal(refused.ok, false, `只有 ${JSON.stringify(flags)} 时必须拒绝`)
      assert.equal(refused.error.code, 'need-confirm')
    }
    assert.equal(await exists(orphan), false)

    const purged = await purgeQuarantine(home, batch, { apply: true, confirm: true })
    assert.equal(purged.ok, true)
    assert.equal(purged.value.purged.length, 1)
    const listed = await listQuarantine(home)
    assert.equal(listed.value.batches.length, 0, '批次没了')
    assert.equal(await exists(orphan), false, '原路径不会被"复活"')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('还原一个不存在的批次：给清楚的错，而不是崩', async () => {
  const home = await makeHome()
  try {
    const missing = await restoreQuarantine(home, 'no-such-batch', { apply: true })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'no-such-batch')
    const noId = await restoreQuarantine(home, '', {})
    assert.equal(noId.error.code, 'missing-batch')
    const nothing = await applyCleanup(home, { apply: true, targets: ['/definitely/not/here'] })
    assert.equal(nothing.ok, false)
    assert.equal(nothing.error.code, 'nothing-to-clean')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

/**
 * 宿主要求工具返回值是**无损 JSON**：`{ kinds: undefined }` 序列化后那个键会消失，
 * 于是"往返不一致"、工具调用直接报 `value is not lossless JSON`。
 * 这个坑是在真机上撞出来的（第一次跑 `residue_clean` 就炸了），所以拿测试把它钉住。
 */
function assertLossless(value, where = '$') {
  if (value === undefined) assert.fail(`${where} 是 undefined——宿主会判定"不是无损 JSON"`)
  if (typeof value === 'number' && !Number.isFinite(value)) assert.fail(`${where} 是 ${value}——JSON 会把它变成 null`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertLossless(item, `${where}[${index}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) assertLossless(inner, `${where}.${key}`)
  }
}

test('无损 JSON：所有动作的返回值里都不许有 undefined / NaN（真机上撞过的坑）', async () => {
  const home = await makeHome()
  try {
    // 故意不传任何可选参数：最容易漏出 undefined 的路径
    assertLossless((await getAudit(home)).value, 'getAudit')
    assertLossless((await planCleanup(home)).value, 'planCleanup')
    const planned = await applyCleanup(home, {})
    assertLossless(planned.value, 'applyCleanup.plan')
    const applied = await applyCleanup(home, { apply: true })
    assertLossless(applied.value, 'applyCleanup.applied')
    assertLossless((await listQuarantine(home)).value, 'listQuarantine')
    assertLossless((await restoreQuarantine(home, applied.value.batch)).value, 'restoreQuarantine.plan')
    assertLossless((await restoreQuarantine(home, applied.value.batch, { apply: true })).value, 'restoreQuarantine.done')
    // 错误信封也要无损
    assertLossless((await restoreQuarantine(home, 'nope')).error, 'error')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
