/**
 * 隔离区的测试。**这是整个插件里唯一会动磁盘的部分，所以测试要比代码更狠。**
 *
 * 要证明的四件事（设计文档第四节）：
 * 1. 搬进去的东西能**一模一样地回来**（逐字节），包括**断链**——链接搬的是链接本身，不跟随目标。
 * 2. 摘要对不上就**不还原**（宁可停在"没清"，不可停在"清坏了"）。
 * 3. "彻底清空"**只销毁隔离区里已有的批次**，不碰任何活数据。
 * 4. 几条硬性拒收真的拒得住（隔离区自己、`$DSH_HOME` 本身、`$DSH_HOME` 之外）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  assertCleanable,
  batchDir,
  hashEntry,
  isInside,
  listBatches,
  newBatchId,
  purgeBatch,
  quarantineItems,
  quarantineRoot,
  quarantineSize,
  readBatch,
  restoreBatch,
} from '../src/quarantine.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'residue-quarantine-'))
const exists = async (target) => {
  try {
    await readFile(target)
    return true
  } catch {
    try {
      const { lstat } = await import('node:fs/promises')
      await lstat(target)
      return true
    } catch {
      return false
    }
  }
}

test('isInside：按路径段比，不做字符串包含那种假包含', () => {
  assert.equal(isInside('/a/b', '/a/b'), true)
  assert.equal(isInside('/a/b', '/a/b/c'), true)
  assert.equal(isInside('/a/b', '/a/dropbox'), false, 'dropbox 不在 drop 里面')
  assert.equal(isInside('C:\\a\\b', 'C:\\a\\bc'), false)
  assert.equal(isInside('C:\\a\\b', 'C:\\a\\b\\c\\d'), true)
})

test('assertCleanable：四条硬性拒收真的拒得住', async () => {
  const home = await makeTmp()
  try {
    assert.throws(() => assertCleanable(home, ''), /refuse-empty-path/)
    assert.throws(() => assertCleanable(home, home), /refuse-home/, '$DSH_HOME 本身不能动')
    assert.throws(() => assertCleanable(home, quarantineRoot(home)), /refuse-own-quarantine/, '隔离区自己不能动')
    assert.throws(() => assertCleanable(home, path.join(quarantineRoot(home), 'x')), /refuse-own-quarantine/)
    assert.throws(() => assertCleanable(home, path.join(home, '..', 'outside')), /refuse-outside-home/, 'HOME 之外不能动')
    // 正常目标不抛
    assert.doesNotThrow(() => assertCleanable(home, path.join(home, 'dsh-sync')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('assertCleanable：profile 的**活依赖与活配置**一律拒收（一条调用就能搞崩 DSH 的那类）', async () => {
  const home = await makeTmp()
  try {
    const desktop = path.join(home, 'profiles', 'desktop')
    const nodeModules = path.join(desktop, 'node_modules')
    // bundles 里的官方包
    await mkdir(path.join(nodeModules, '@deepseek-ai', 'dsh-base'), { recursive: true })
    await writeFile(path.join(nodeModules, '@deepseek-ai', 'dsh-base', 'index.js'), 'x')
    // bundles 里的包，它的硬依赖只存在于 node_modules（真机上的 dsh-bash-native → dsh-sandbox）
    await mkdir(path.join(nodeModules, 'dsh-bash-native'), { recursive: true })
    await writeFile(path.join(nodeModules, 'dsh-bash-native', 'package.json'), JSON.stringify({
      name: 'dsh-bash-native',
      dependencies: { '@deepseek-ai/dsh-sandbox': '1.0.0' },
    }))
    await mkdir(path.join(nodeModules, '@deepseek-ai', 'dsh-sandbox'), { recursive: true })
    await writeFile(path.join(nodeModules, '@deepseek-ai', 'dsh-sandbox', 'index.js'), 'x')
    // 依赖表里的包
    await mkdir(path.join(nodeModules, 'dsh-plugin'), { recursive: true })
    await writeFile(path.join(nodeModules, 'dsh-plugin', 'index.js'), 'x')
    await writeFile(path.join(desktop, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dependencies: { 'dsh-plugin': '^1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-bash-native'] } },
    }))

    // ① node_modules 里的活依赖：bundles、依赖表、传递依赖都拒
    assert.throws(() => assertCleanable(home, path.join(nodeModules, '@deepseek-ai', 'dsh-base')), /refuse-live-package/)
    assert.throws(() => assertCleanable(home, path.join(nodeModules, 'dsh-bash-native')), /refuse-live-package/)
    assert.throws(() => assertCleanable(home, path.join(nodeModules, 'dsh-plugin')), /refuse-live-package/)
    assert.throws(
      () => assertCleanable(home, path.join(nodeModules, '@deepseek-ai', 'dsh-sandbox')),
      /refuse-live-package/,
      '已装包的 dependencies（传递依赖）也是活的',
    )

    // ② profile 本身、profiles 根、直接子文件、整个 node_modules
    assert.throws(() => assertCleanable(home, path.join(home, 'profiles')), /refuse-profiles-root/)
    assert.throws(() => assertCleanable(home, desktop), /refuse-profile/)
    assert.throws(() => assertCleanable(home, nodeModules), /refuse-node-modules/)
    for (const file of ['package.json', 'cordis.patch.yml', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
      assert.throws(() => assertCleanable(home, path.join(desktop, file)), /refuse-profile-file/, `${file} 是活配置`)
    }

    // ③ 崩溃恢复源
    assert.throws(
      () => assertCleanable(home, path.join(desktop, 'cordis.patch.yml.bak-good-20261121-054317-635')),
      /refuse-crash-backup/,
    )
    assert.throws(() => assertCleanable(home, path.join(desktop, 'package.json.bak-1791887986634')), /refuse-crash-backup/)

    // ④ 真正无主的包仍然可以动（保护不能把正常清理也堵死）
    assert.doesNotThrow(() => assertCleanable(home, path.join(nodeModules, 'dsh-uninstalled')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('quarantineItems：活依赖进 skipped，不会被搬走', async () => {
  const home = await makeTmp()
  try {
    const desktop = path.join(home, 'profiles', 'desktop')
    const live = path.join(desktop, 'node_modules', '@deepseek-ai', 'dsh-base')
    await mkdir(live, { recursive: true })
    await writeFile(path.join(live, 'index.js'), 'x')
    await writeFile(path.join(desktop, 'package.json'), JSON.stringify({
      name: 'p',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    }))
    const orphan = path.join(home, 'dsh-sync')
    await mkdir(orphan, { recursive: true })
    await writeFile(path.join(orphan, 'x.json'), '{}')

    const { manifest } = await quarantineItems(home, [
      { kind: 'undeclared-package', label: 'live', targets: [live] },
      { kind: 'orphan-data-dir', label: 'orphan', targets: [orphan] },
    ])
    assert.equal(manifest.totals.count, 1, '只有真正无主的那一个被搬走')
    assert.equal(manifest.skipped.length, 1)
    assert.match(manifest.skipped[0].reason, /refuse-live-package/)
    assert.equal(await exists(live), true, '活依赖必须留在原位')
    assert.equal(await exists(orphan), false)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('hashEntry：文件算内容、链接算指向、目录算整棵树；内容变了摘要就变', async () => {
  const home = await makeTmp()
  try {
    const file = path.join(home, 'a.txt')
    await writeFile(file, 'hello')
    const fileHash = await hashEntry(file)
    assert.equal(fileHash.kind, 'file')
    assert.equal(fileHash.bytes, 5)
    await writeFile(file, 'hello2')
    assert.notEqual((await hashEntry(file)).hash, fileHash.hash, '内容变了摘要必须变')

    const link = path.join(home, 'dangling')
    await symlink(path.join(home, 'nope'), link, 'junction')
    const linkHash = await hashEntry(link)
    assert.equal(linkHash.kind, 'link')
    assert.equal(linkHash.bytes, 0, '链接不占空间')
    assert.ok(linkHash.linkTarget)

    const dir = path.join(home, 'tree')
    await mkdir(path.join(dir, 'inner'), { recursive: true })
    await writeFile(path.join(dir, 'x.txt'), 'x')
    await writeFile(path.join(dir, 'inner', 'y.txt'), 'y')
    const dirHash = await hashEntry(dir)
    assert.equal(dirHash.kind, 'dir')
    assert.equal(dirHash.files, 2)
    assert.equal(dirHash.bytes, 2)
    await writeFile(path.join(dir, 'inner', 'y.txt'), 'YY')
    assert.notEqual((await hashEntry(dir)).hash, dirHash.hash)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('**逐字节回环**：文件、目录树、断链搬进去再还原，内容一模一样', async () => {
  const home = await makeTmp()
  try {
    // 三类东西各造一个
    const file = path.join(home, 'openai-gateway', 'config.json')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, '{"a":1}', 'utf8')

    const dir = path.join(home, 'dsh-sync')
    await mkdir(path.join(dir, 'nested'), { recursive: true })
    await writeFile(path.join(dir, 'settings.json'), '{"token":"SECRET"}', 'utf8')
    await writeFile(path.join(dir, 'nested', 'x.bin'), Buffer.from([0, 1, 2, 255]))

    const link = path.join(home, 'profiles', 'node_modules', 'dsh-gone')
    await mkdir(path.dirname(link), { recursive: true })
    await symlink(path.join(home, 'gone-tree'), link, 'junction')
    const linkTargetBefore = await readlink(link)

    // 记下搬之前的摘要
    const before = {
      file: await hashEntry(file),
      dir: await hashEntry(dir),
      link: await hashEntry(link),
    }

    const { dir: batchPath, manifest } = await quarantineItems(home, [
      { kind: 'orphan-data-dir', label: 'openai-gateway', targets: [path.dirname(file)] },
      { kind: 'orphan-data-dir', label: 'dsh-sync', targets: [dir] },
      { kind: 'dangling-link', label: 'dsh-gone', targets: [link] },
    ])
    assert.equal(manifest.totals.count, 3)
    assert.equal(manifest.totals.links, 1)
    assert.deepEqual(manifest.skipped, [], '三类东西都该搬成功')
    assert.ok(await exists(path.join(batchPath, 'manifest.json')), '清单要落盘')

    // 原位必须空了
    assert.equal(await exists(path.dirname(file)), false)
    assert.equal(await exists(dir), false)
    assert.equal(await exists(link), false)

    // 还原
    const restored = await restoreBatch(home, manifest.id)
    assert.deepEqual(restored.failed, [], '不该有失败项')
    assert.equal(restored.restored.length, 3)

    // 逐字节校验
    assert.deepEqual(await hashEntry(file), before.file)
    assert.deepEqual(await hashEntry(dir), before.dir)
    assert.deepEqual(await hashEntry(link), before.link)
    assert.equal(await readlink(link), linkTargetBefore, '链接必须还原成同一个指向')
    assert.equal(await readFile(path.join(dir, 'settings.json'), 'utf8'), '{"token":"SECRET"}')
    const bin = await readFile(path.join(dir, 'nested', 'x.bin'))
    assert.deepEqual([...bin], [0, 1, 2, 255], '二进制内容要一模一样')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('还原：原位已经有东西时**默认不覆盖**；显式 force 才覆盖', async () => {
  const home = await makeTmp()
  try {
    const file = path.join(home, 'thing.txt')
    await writeFile(file, 'original')
    const { manifest } = await quarantineItems(home, [{ kind: 'orphan-data-dir', label: 'thing', targets: [file] }])

    // 原位又出现了新东西
    await writeFile(file, 'newcomer')
    const refused = await restoreBatch(home, manifest.id)
    assert.equal(refused.restored.length, 0)
    assert.match(refused.failed[0].reason, /target-exists/)
    assert.equal(await readFile(file, 'utf8'), 'newcomer', '没被覆盖')

    const forced = await restoreBatch(home, manifest.id, { force: true })
    assert.equal(forced.restored.length, 1)
    assert.equal(await readFile(file, 'utf8'), 'original', 'force 之后才覆盖')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('还原：隔离区里的东西被人动过 → **摘要不符就拒绝还原**（不做静默放行）', async () => {
  const home = await makeTmp()
  try {
    const file = path.join(home, 'thing.txt')
    await writeFile(file, 'original')
    const { dir: batchPath, manifest } = await quarantineItems(home, [{ kind: 'orphan-data-dir', label: 'thing', targets: [file] }])

    // 篡改隔离区里的副本
    const stored = path.join(batchPath, manifest.entries[0].storedAs)
    await writeFile(stored, 'tampered!')

    const result = await restoreBatch(home, manifest.id)
    assert.equal(result.restored.length, 0, '摘要不符绝不能还原')
    assert.match(result.failed[0].reason, /hash-mismatch/)
    assert.equal(await exists(file), false, '原位必须保持为空（宁可没清，不可清坏）')
    assert.equal(await readFile(stored, 'utf8'), 'tampered!', '篡改过的副本留在隔离区里等人工处理')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('彻底清空：**只销毁隔离区里已有的批次**，不碰活数据', async () => {
  const home = await makeTmp()
  try {
    const victim = path.join(home, 'dsh-sync')
    await mkdir(victim, { recursive: true })
    await writeFile(path.join(victim, 'a.json'), '{}')
    const bystander = path.join(home, 'sessions', 'keep-me.json')
    await mkdir(path.dirname(bystander), { recursive: true })
    await writeFile(bystander, 'important')

    const { dir: batchPath, manifest } = await quarantineItems(home, [{ kind: 'orphan-data-dir', label: 'dsh-sync', targets: [victim] }])
    assert.ok(await exists(path.join(batchPath, 'manifest.json')))

    const purged = await purgeBatch(home, manifest.id)
    assert.equal(purged.purged.length, 1)
    assert.ok(purged.totals.bytes > 0)
    assert.equal(await exists(batchPath), false, '批次目录要被销毁')
    assert.equal(await exists(victim), false, '原路径不该被"复活"')
    assert.equal(await readFile(bystander, 'utf8'), 'important', '隔离区之外的东西一个字节都不能动')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('搬不动的目标进 skipped，不当成成功（例如 HOME 之外的东西）', async () => {
  const home = await makeTmp()
  try {
    const inside = path.join(home, 'ok.txt')
    await writeFile(inside, 'x')
    const { manifest } = await quarantineItems(home, [
      { kind: 'orphan-data-dir', label: 'ok', targets: [inside] },
      { kind: 'orphan-data-dir', label: 'outside', targets: [path.join(home, '..', 'nope-outside')] },
      { kind: 'own-quarantine', label: 'residue', targets: [quarantineRoot(home)] },
    ])
    assert.equal(manifest.totals.count, 1, '只有能搬的那一个被搬走')
    assert.equal(manifest.skipped.length, 2)
    assert.ok(manifest.skipped.some((item) => /refuse-outside-home/.test(item.reason)))
    assert.ok(manifest.skipped.some((item) => /refuse-own-quarantine/.test(item.reason)), '隔离区自己永远搬不动')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('批次列表与体积：界面要看到的东西', async () => {
  const home = await makeTmp()
  try {
    assert.deepEqual(await listBatches(home), [], '还没有批次')
    assert.deepEqual(await quarantineSize(home), { bytes: 0, files: 0 })

    const file = path.join(home, 'a.txt')
    await writeFile(file, 'x'.repeat(100))
    const { manifest } = await quarantineItems(home, [{ kind: 'orphan-data-dir', label: 'a', targets: [file] }], { note: '测试批次' })

    const batches = await listBatches(home)
    assert.equal(batches.length, 1)
    assert.equal(batches[0].id, manifest.id)
    assert.equal(batches[0].note, '测试批次')
    assert.equal(batches[0].totals.count, 1)

    const detail = await readBatch(home, manifest.id)
    assert.deepEqual(detail.missing, [], '东西都还在隔离区里')
    assert.equal(detail.manifest.entries[0].originalPath, file)

    const size = await quarantineSize(home)
    assert.ok(size.bytes >= 100, `隔离区应占至少 100 字节，实际 ${size.bytes}`)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('newBatchId：可读、可并排多个', () => {
  const id = newBatchId(new Date('2026-10-13T11:22:33.456Z'))
  assert.match(id, /^20261013-112233-[0-9a-f]{4}$/)
  assert.notEqual(newBatchId(), newBatchId(), '两次生成的号不该相同')
})
