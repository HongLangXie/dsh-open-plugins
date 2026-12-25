/**
 * 健康快照的测试。
 *
 * 每个用例对应一条"真机教训"，不是在测语法：
 *   1. 内容没变不能重复存（否则每分钟一次会把目录刷满）
 *   2. 残壳（661 字节）绝不能存（把坏东西固化成"最新备份"比不存更糟）
 *   3. **截断的 patch 也绝不能存**（7134 字节、尾部停在半截，老判据会放行；
 *      崩溃后写回去宿主直接打不开，而且连退路都没有）
 *   4. 超出保留数要删**自己的**旧快照，但不许碰崩溃保护的 `.bak-<时间戳>`
 *   5. 读不到文件 / 写不进去都不许抛（这个插件挂掉就是第二次事故）
 *   6. 存出来的名字必须能被 `crash-guard` 现有的 `pickBestBackup` 选中
 *   7. 条目数要认全合法形状：`- id:` / `- insert:` / `-  id:`（两个空格）
 *   8. bundles 也要留快照，且能被 `listPackageBackups` 选中
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { PATCH_MIN_BYTES, pickBestBackup } from '../src/heal.js'
import { listPackageBackups } from '../src/profile.js'
import {
  GOOD_BUNDLES_PREFIX,
  GOOD_PREFIX,
  countEntries,
  hashText,
  judgeHealth,
  listGoodBundleSnapshots,
  listGoodSnapshots,
  snapshotBundles,
  snapshotIfHealthy,
} from '../src/snapshot.js'

/**
 * 造一份"健康"的配置：够大 + 够多条目 + **结构合法**（顶层 YAML 数组）。
 *
 * 注意这里不能塞 `[]` 之类的占位行：`judgeHealth` 现在会做结构校验，
 * 一份"顶层数组里又混进一个 flow 空数组"的文本本身就不合法。
 */
function healthyText(entries = 21) {
  const lines = ['# patch layer']
  for (let i = 0; i < entries; i += 1) {
    lines.push(`- id: plugin-${i}`)
    lines.push(`  name: "some-plugin-${i}"`)
    lines.push('  config:')
    lines.push(`    enabled: true`)
    // 每块凑够字节数，保证整份 > PATCH_MIN_BYTES（6000）。
    // 21 条 × 240 字符 ≈ 7 KB，安全越过阈值（200 字符时实测 5918，刚好卡在门槛下）。
    lines.push(`    note: "${'x'.repeat(240)}"`)
  }
  return lines.join('\n')
}

/** 造一份 profile 的 `package.json`。 */
function pkgText(bundles) {
  return `${JSON.stringify({ name: 'profile', dsh: { profile: { bundles } } }, null, 2)}\n`
}

let dir
let patchPath
let pkgPath

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'crashguard-snap-'))
  patchPath = path.join(dir, 'cordis.patch.yml')
  pkgPath = path.join(dir, 'package.json')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('countEntries', () => {
  it('只数顶层 `- id:` 行，不吃缩进里的同名文本', () => {
    const text = ['- id: a', '  config:', '    x: "- id: fake"', '- id: b'].join('\n')
    assert.equal(countEntries(text), 2)
  })

  it('`- insert:` 形式也数（全局 patch 的写法，老正则漏成 0 条）', () => {
    const text = ['- insert:', '  - id: a', '- insert:', '  - id: b', '- insert:'].join('\n')
    assert.equal(countEntries(text), 3)
  })

  it('`-  id:`（两个空格）也数', () => {
    const text = ['-  id: a', '  name: x', '-  id: b'].join('\n')
    assert.equal(countEntries(text), 2)
  })

  it('缩进里的 `- ` 不算，`---` 文档分隔符也不算', () => {
    const text = ['---', '- id: a', '  list:', '    - x', '    - y'].join('\n')
    assert.equal(countEntries(text), 1)
  })

  it('空串/非字符串都是 0（不让坏文件抛错）', () => {
    assert.equal(countEntries(''), 0)
    assert.equal(countEntries(undefined), 0)
    assert.equal(countEntries(null), 0)
  })
})

describe('judgeHealth', () => {
  it('够大且条目够多 → 健康', () => {
    const r = judgeHealth({ text: healthyText() })
    assert.equal(r.healthy, true)
    assert.ok(r.bytes >= PATCH_MIN_BYTES)
    assert.equal(r.entries, 21)
  })

  it('残壳（661 字节）→ 不健康，且说清原因', () => {
    const shell = ['- id: ui-settings', '  config:', '    enabled: false'].join('\n')
    const r = judgeHealth({ text: shell })
    assert.equal(r.healthy, false)
    assert.match(r.reason, /疑似空壳/)
  })

  it('截断的 patch（够大、条目也够，但尾部停在半截）→ 不健康', () => {
    const full = healthyText()
    // 砍掉尾部 60 字符：最后一条的 note 引号没闭合，结构已经坏了。
    const truncated = full.slice(0, full.length - 60)
    assert.ok(Buffer.byteLength(truncated, 'utf8') >= PATCH_MIN_BYTES, '前提：字节数要过老判据')
    assert.ok(countEntries(truncated) >= 2, '前提：条目数要过老判据')
    const r = judgeHealth({ text: truncated })
    assert.equal(r.healthy, false, '截断的 patch 绝不能被判成健康')
    assert.match(r.reason, /结构不合法/)
  })
})

describe('snapshotIfHealthy', () => {
  it('健康时存一份，文件名能被 pickBestBackup 选中', async () => {
    const text = healthyText()
    await writeFile(patchPath, text, 'utf8')

    const first = await snapshotIfHealthy({ patchPath })
    assert.equal(first.saved, true)
    assert.ok(first.name.startsWith(GOOD_PREFIX))

    // 关键：crash-guard 现有的择备份逻辑必须能认出它。
    // 注意只把**备份**喂给它——真实调用方传的是 `listPatchBackups()` 的结果（已过滤成
    // `cordis.patch.yml.bak-*`），主文件本身不在候选里。这里若把主文件也放进去，
    // 它会因为同样够大而被选中，测的就不是我们要的东西了。
    const names = (await readdir(dir)).filter((n) => n.startsWith('cordis.patch.yml.bak-'))
    const files = await Promise.all(
      names.map(async (name) => {
        const { stat } = await import('node:fs/promises')
        const s = await stat(path.join(dir, name))
        return { name, size: s.size, mtimeMs: s.mtimeMs }
      }),
    )
    const best = pickBestBackup(files)
    assert.ok(best, 'pickBestBackup 必须选中我们存的这份')
    assert.equal(best.name, first.name)
  })

  it('内容没变时不重复存（哈希去重）', async () => {
    await writeFile(patchPath, healthyText(), 'utf8')
    const first = await snapshotIfHealthy({ patchPath })
    assert.equal(first.saved, true)

    const second = await snapshotIfHealthy({ patchPath, now: () => Date.now() + 60_000 })
    assert.equal(second.saved, false)
    assert.match(second.reason, /内容与最新快照相同/)

    const list = await listGoodSnapshots(dir)
    assert.equal(list.length, 1, '不该多出一份')
  })

  it('内容变了会存新的一份', async () => {
    await writeFile(patchPath, healthyText(21), 'utf8')
    await snapshotIfHealthy({ patchPath, now: () => 1_000_000 })

    await writeFile(patchPath, healthyText(22), 'utf8')
    const second = await snapshotIfHealthy({ patchPath, now: () => 2_000_000 })
    assert.equal(second.saved, true)

    const list = await listGoodSnapshots(dir)
    assert.equal(list.length, 2)
  })

  it('残壳绝不存（失败时什么都不写）', async () => {
    const shell = '- id: ui-settings\n  config:\n    enabled: false\n'
    await writeFile(patchPath, shell, 'utf8')

    const r = await snapshotIfHealthy({ patchPath })
    assert.equal(r.saved, false)
    assert.match(r.reason, /疑似空壳/)

    const list = await listGoodSnapshots(dir)
    assert.equal(list.length, 0)
  })

  it('截断的 patch 绝不存（问题 1 的回归：坏文件不许被固化成健康快照）', async () => {
    const full = healthyText()
    await writeFile(patchPath, full.slice(0, full.length - 60), 'utf8')

    const r = await snapshotIfHealthy({ patchPath })
    assert.equal(r.saved, false)
    assert.match(r.reason, /结构不合法/)

    const list = await listGoodSnapshots(dir)
    assert.equal(list.length, 0, '一份都不许写')
  })

  it('超出保留数时只删自己的旧快照，不碰崩溃保护的 .bak-<时间戳>', async () => {
    // 崩溃保护留下的空壳，必须原样保留
    const crashShell = 'cordis.patch.yml.bak-1795227073215'
    await writeFile(path.join(dir, crashShell), '- id: ui-settings\n', 'utf8')

    await writeFile(patchPath, healthyText(), 'utf8')
    // 存 4 份，只保留 2 份
    for (let i = 0; i < 4; i += 1) {
      await writeFile(patchPath, healthyText(21 + i), 'utf8')
      await snapshotIfHealthy({ patchPath, keep: 2, now: () => 1_000_000 + i * 1000 })
    }

    const all = await readdir(dir)
    const goods = all.filter((n) => n.startsWith(GOOD_PREFIX))
    assert.equal(goods.length, 2, '保留数应为 2')
    assert.ok(all.includes(crashShell), '崩溃保护的备份不许被删')
  })

  it('文件读不到时不抛，返回原因', async () => {
    const r = await snapshotIfHealthy({ patchPath: path.join(dir, 'does-not-exist.yml') })
    assert.equal(r.saved, false)
    assert.match(r.reason, /读不到/)
  })

  it('空文件不存', async () => {
    await writeFile(patchPath, '', 'utf8')
    const r = await snapshotIfHealthy({ patchPath })
    assert.equal(r.saved, false)
  })
})

describe('snapshotBundles', () => {
  it('存出 package.json.bak-good-*，内容含当前 bundles，且能被 listPackageBackups 选中', async () => {
    const bundles = ['@mars-sea/dsh-commandcode-provider', 'dsh-plugin-web-toggle', 'dsh-plugin-toolbox']
    await writeFile(pkgPath, pkgText(bundles), 'utf8')

    const r = await snapshotBundles({ pkgPath })
    assert.equal(r.saved, true)
    assert.ok(r.name.startsWith(GOOD_BUNDLES_PREFIX), `文件名必须落在 ${GOOD_BUNDLES_PREFIX}* 里`)
    assert.equal(r.count, bundles.length)

    const saved = JSON.parse(await readFile(path.join(dir, r.name), 'utf8'))
    assert.deepEqual(saved.dsh.profile.bundles, bundles)

    // 关键：自愈恢复 bundles 时用的就是这个函数，它必须能认出我们的快照。
    const backups = await listPackageBackups(dir)
    assert.ok(
      backups.some((item) => item.name === r.name),
      'listPackageBackups 必须选中我们存的这份',
    )
  })

  it('bundles 内容不变时不重复存（哈希去重）', async () => {
    await writeFile(pkgPath, pkgText(['a', 'b']), 'utf8')
    const first = await snapshotBundles({ pkgPath })
    assert.equal(first.saved, true)

    const second = await snapshotBundles({ pkgPath, now: () => Date.now() + 60_000 })
    assert.equal(second.saved, false)
    assert.match(second.reason, /内容与最新快照相同/)

    const list = await listGoodBundleSnapshots(dir)
    assert.equal(list.length, 1, '不该多出一份')
  })

  it('超出保留数时只删 bak-good- 前缀，不碰崩溃保护 / 自愈留下的备份', async () => {
    const crashShell = 'package.json.bak-1795227073215'
    const healBackup = 'package.json.bak-heal-2026-11-21T10-00-00-000Z'
    await writeFile(path.join(dir, crashShell), pkgText(['only-one']), 'utf8')
    await writeFile(path.join(dir, healBackup), pkgText(['only-one']), 'utf8')

    for (let i = 0; i < 4; i += 1) {
      await writeFile(pkgPath, pkgText([`plugin-${i}`, 'common']), 'utf8')
      await snapshotBundles({ pkgPath, keep: 2, now: () => 1_000_000 + i * 1000 })
    }

    const all = await readdir(dir)
    assert.equal(all.filter((n) => n.startsWith(GOOD_BUNDLES_PREFIX)).length, 2, '保留数应为 2')
    assert.ok(all.includes(crashShell), '崩溃保护的备份不许被删')
    assert.ok(all.includes(healBackup), '自愈留下的备份不许被删')
  })

  it('没有 bundles / JSON 坏掉时不抛，返回原因', async () => {
    await writeFile(pkgPath, JSON.stringify({ name: 'profile' }), 'utf8')
    const noBundles = await snapshotBundles({ pkgPath })
    assert.equal(noBundles.saved, false)
    assert.match(noBundles.reason, /没有 dsh\.profile\.bundles/)

    await writeFile(pkgPath, '{ not json', 'utf8')
    const broken = await snapshotBundles({ pkgPath })
    assert.equal(broken.saved, false)
    assert.match(broken.reason, /不是合法 JSON/)

    const missing = await snapshotBundles({ pkgPath: path.join(dir, 'nope.json') })
    assert.equal(missing.saved, false)
    assert.match(missing.reason, /读不到/)
  })
})

describe('hashText', () => {
  it('同内容同哈希、异内容异哈希', () => {
    assert.equal(hashText('a'), hashText('a'))
    assert.notEqual(hashText('a'), hashText('b'))
  })
})
