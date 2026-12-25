/**
 * `scan.js` 的测试。
 *
 * 造的是**真东西**：真断链（junction 指向不存在的目标）、真孤立目录、真安装日志。
 * 这类逻辑靠 mock 测不出来——把文件系统替身写得比真环境宽松，就正好漏掉要测的东西
 * （这个教训本项目已经吃过一次：假 ctx 比真宿主宽松，于是 80 个单测全绿、真机一调用就炸）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { baseNamesOf, commonAncestor, scanResidue, summarizeAudit } from '../src/scan.js'
import { inventory, ownershipOf, shortNamesOf } from '../src/inventory-lite.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'residue-scan-'))

/** 把目录的 mtime 拨到 N 天前——"最近 7 天有写入就保留"的判据要用它。 */
async function ageDir(target, days = 30) {
  const { utimes } = await import('node:fs/promises')
  const when = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  await utimes(target, when, when)
}

/** 造一个假 DSH_HOME。 */
async function makeHome({ withResidueDir = false } = {}) {
  const home = await makeTmp()
  const desktop = path.join(home, 'profiles', 'desktop')
  await mkdir(desktop, { recursive: true })
  await writeFile(path.join(desktop, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dependencies: { 'dsh-our-free-model': '^2.0.0', 'dsh-plugin': '^1.6.5' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-plugin'] } },
  }))
  if (withResidueDir) {
    await mkdir(path.join(home, 'residue', 'quarantine', 'batch-1'), { recursive: true })
    await writeFile(path.join(home, 'residue', 'quarantine', 'batch-1', 'manifest.json'), '{}')
  }
  return home
}

/** 造一个断链（junction 不需要管理员权限；目标可以不存在）。 */
async function makeDanglingLink(linkPath) {
  await mkdir(path.dirname(linkPath), { recursive: true })
  await symlink(path.join(path.dirname(linkPath), '__definitely-missing-target__'), linkPath, 'junction')
}

/** 造一个有效的链接（目标存在）——它**不该**被报出来。 */
async function makeLiveLink(linkPath) {
  const target = `${linkPath}__target`
  await mkdir(target, { recursive: true })
  // 里面放个文件：真实装好的包不是空目录，否则会被"空壳目录"那一档正确地报出来（夹具要像真的）
  await writeFile(path.join(target, 'index.js'), 'module.exports = 1\n')
  await symlink(target, linkPath, 'junction')
}

test('shortNamesOf / ownershipOf：把"谁有主"这件事算清楚', () => {
  assert.deepEqual(shortNamesOf('dsh-plugin-git-backup').sort(), ['dsh-plugin-git-backup', 'git-backup'].sort())
  assert.deepEqual(shortNamesOf('@michengai/dsh-archive-manager').sort(), ['@michengai/dsh-archive-manager', 'archive-manager', 'dsh-archive-manager'].sort())

  const inv = { shortNames: new Set(['our-free-model', 'plugin', 'git-backup']) }
  assert.equal(ownershipOf('our-free-model', inv), 'installed')
  assert.equal(ownershipOf('git-backup', inv), 'installed')
  assert.equal(ownershipOf('dsh-runtimes', inv), 'core', 'DSH 自己的目录永远是核心')
  assert.equal(ownershipOf('sessions', inv), 'core')
  assert.equal(ownershipOf('.credentials.yaml', inv), 'core', '点开头的一律不碰')
  // 2026-11-11：三个"名字不像插件、但删了就真丢东西"的目录，必须硬编码成核心（启发式判不出来）。
  assert.equal(ownershipOf('attachments', inv), 'core', 'DSH 自己的附件存储')
  assert.equal(ownershipOf('plugins', inv), 'core', 'profile 用 file: 引用里面的 tgz，删了插件失去安装源')
  assert.equal(ownershipOf('remote-workspaces', inv), 'core', 'remote-ssh 的镜像根，删了工作区内容一起没了')
  assert.equal(ownershipOf('dsh-sync', inv), undefined, '卸载掉的插件留下的目录：无主')
})

test('inventory：把 profile 的依赖与 bundles 都算成"装着的东西"', async () => {
  const home = await makeHome()
  try {
    const inv = await inventory(home)
    assert.deepEqual(inv.profiles, ['desktop'])
    assert.ok(inv.packages.has('dsh-our-free-model'))
    assert.ok(inv.packages.has('dsh-plugin'))
    assert.ok(inv.packages.has('@deepseek-ai/dsh-base'), 'bundles 里的官方内置包也算')
    assert.equal(inv.perProfile.desktop.dependencies.length, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('commonAncestor：按段比，不做字符串前缀那种假共同点', () => {
  assert.equal(commonAncestor(['C:\\a\\b\\c', 'C:\\a\\b\\d']), 'C:\\a\\b')
  assert.equal(commonAncestor(['C:\\drop\\x', 'C:\\dropbox\\y']), 'C:\\', 'drop 与 dropbox 不该被当成共同前缀')
  assert.equal(commonAncestor(['C:\\only\\one']), 'C:\\only\\one')
  assert.equal(commonAncestor([]), '')
})

test('审计：断链进"安全"档、**按复活根分组**、有效链接不能误报', async () => {
  const home = await makeHome()
  try {
    const shared = path.join(home, 'profiles', 'node_modules')
    await makeDanglingLink(path.join(shared, 'dsh-some-deleted-plugin'))
    await makeDanglingLink(path.join(shared, '@deepseek-ai', 'dsh-home-paths'))
    await makeLiveLink(path.join(shared, 'dsh-still-there'))
    await mkdir(path.join(shared, 'plain-real-dir'), { recursive: true })
    await writeFile(path.join(shared, 'plain-real-dir', 'index.js'), 'x')

    const audit = await scanResidue(home)
    const dangling = audit.items.filter((item) => item.kind === 'dangling-link')
    assert.equal(dangling.length, 1, '指向同一个根的多个断链要归成一组（真机上一次扫出 247 条，逐条列只会刷屏）')
    assert.equal(dangling[0].count, 2)
    assert.equal(dangling[0].targets.length, 2, '组里必须带着真正要动的那些路径')
    assert.equal(dangling[0].tier, 'safe')
    assert.match(dangling[0].detail, /复活/, '必须提醒：那棵树若恢复到同一路径，这些链接会自动复活')
    assert.ok(dangling[0].samples.some((sample) => sample.includes('@deepseek-ai/dsh-home-paths')), '带 scope 的那层也要扫到')

    // 断言要精确到类别：别用子串乱扫，否则"空壳目录"那档会误伤（这个夹具改过两轮才写对）
    const touched = dangling.flatMap((item) => item.targets ?? [])
    assert.ok(!touched.some((target) => target.includes('dsh-still-there')), '目标还在的链接绝不能误报')
    assert.ok(!touched.some((target) => target.includes('plain-real-dir')), '普通目录不是链接，不该进结果')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计：安装日志只留最近 N 个，其余进"安全"档', async () => {
  const home = await makeHome()
  try {
    const logs = path.join(home, 'profiles', 'desktop', '.plugin-manager', 'logs')
    for (let i = 1; i <= 8; i++) {
      const dir = path.join(logs, `operation-${String(i).padStart(3, '0')}`)
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'pnpm.log'), `log ${i}\n`)
      // 让 mtime 有确定的先后：i 越大越新
      const when = new Date(Date.now() - (8 - i) * 60_000)
      const { utimes } = await import('node:fs/promises')
      await utimes(path.join(dir, 'pnpm.log'), when, when)
      await utimes(dir, when, when)
    }

    const audit = await scanResidue(home, { keepLogs: 5 })
    const old = audit.items.filter((item) => item.kind === 'old-install-log')
    assert.equal(old.length, 3, '8 个日志、保留 5 个 → 3 个可清')
    assert.ok(old.every((item) => item.tier === 'safe'))
    // 留下的必须是最新的那 5 个（001..005 应被判为"旧"）
    assert.deepEqual(old.map((item) => item.label.split('/').pop()).sort(), ['operation-001', 'operation-002', 'operation-003'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计：孤儿数据目录与空目录进"需确认"；有主的与核心目录**不进结果**', async () => {
  const home = await makeHome()
  try {
    // 无主、非空 → 孤儿数据目录（mtime 拨旧：最近 7 天有写入的会被降为 keep）
    await mkdir(path.join(home, 'dsh-sync'), { recursive: true })
    await writeFile(path.join(home, 'dsh-sync', 'settings.json'), '{"token":"x"}')
    await ageDir(path.join(home, 'dsh-sync'))
    // 无主、空 → 空目录
    await mkdir(path.join(home, 'openai-gateway'), { recursive: true })
    await ageDir(path.join(home, 'openai-gateway'))
    // 有主（装了 dsh-our-free-model）→ 不该出现
    await mkdir(path.join(home, 'our-free-model'), { recursive: true })
    await writeFile(path.join(home, 'our-free-model', 'catalog.json'), '{}')
    // 核心目录 → 不该出现
    await mkdir(path.join(home, 'dsh-runtimes'), { recursive: true })
    await mkdir(path.join(home, 'sessions'), { recursive: true })

    const audit = await scanResidue(home)
    const labels = audit.items.map((item) => item.label)
    const orphan = audit.items.find((item) => item.label === 'dsh-sync')
    assert.ok(orphan, '无主的 dsh-sync 目录应当被报出来')
    assert.equal(orphan.tier, 'confirm', '孤儿数据目录只能进"需确认"——名字对应只是启发式')
    assert.equal(orphan.kind, 'orphan-data-dir')
    assert.ok(orphan.detail.includes('启发式'), '要说清为什么不敢自动清')

    const empty = audit.items.find((item) => item.label === 'openai-gateway')
    assert.equal(empty?.kind, 'empty-dir')
    assert.equal(empty?.tier, 'confirm')

    assert.ok(!labels.includes('our-free-model'), '属于已装插件的目录不能被报成残留')
    assert.ok(!labels.includes('dsh-runtimes'), 'DSH 核心目录不能被报成残留')
    assert.ok(!labels.includes('sessions'))
    assert.ok(!labels.includes('profiles'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计：最近 7 天有写入的目录降为 keep（mtime 比"名字像不像插件"更硬）', async () => {
  const home = await makeHome()
  try {
    // 刚创建、无主 → 可能是插件正在用，不能当孤儿
    await mkdir(path.join(home, 'plugin-guard'), { recursive: true })
    await writeFile(path.join(home, 'plugin-guard', 'state.json'), '{}')
    // 无主、但很久没动 → 仍需确认
    await mkdir(path.join(home, 'dsh-sync'), { recursive: true })
    await writeFile(path.join(home, 'dsh-sync', 'settings.json'), '{}')
    await ageDir(path.join(home, 'dsh-sync'))

    const audit = await scanResidue(home)
    const fresh = audit.items.find((item) => item.label === 'plugin-guard')
    assert.ok(fresh, '最近有写入的目录仍要出现在结果里（只是降档）')
    assert.equal(fresh.tier, 'keep', '最近 7 天有写入 → keep，不能进需确认')
    assert.match(fresh.detail, /最近 7 天/)

    const old = audit.items.find((item) => item.label === 'dsh-sync')
    assert.equal(old?.tier, 'confirm', '很久没动的无主目录仍是需确认')
    assert.equal(audit.counts.keep, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计：本插件自己的隔离区必须被标出来（不能被当成孤儿自动清掉）', async () => {
  const home = await makeHome({ withResidueDir: true })
  try {
    const audit = await scanResidue(home)
    const own = audit.items.find((item) => item.kind === 'own-quarantine')
    assert.ok(own, '隔离区必须出现在结果里')
    assert.equal(own.tier, 'confirm', '里面可能有尚未还原的东西，绝不能进"安全"档')
    assert.match(own.detail, /尚未还原|确认/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计：**hoisted 陷阱**——"不在 dependencies 里"必须留在"需确认"，绝不能进"安全"', async () => {
  const home = await makeHome()
  try {
    const nodeModules = path.join(home, 'profiles', 'desktop', 'node_modules')
    // 看起来像插件、却不在依赖表里（真实原因可能是被提升上来的传递依赖）
    await mkdir(path.join(nodeModules, 'dsh-some-transitive'), { recursive: true })
    await writeFile(path.join(nodeModules, 'dsh-some-transitive', 'index.js'), 'x')
    await mkdir(path.join(nodeModules, '@scope', 'dsh-scoped-transitive'), { recursive: true })
    await writeFile(path.join(nodeModules, '@scope', 'dsh-scoped-transitive', 'index.js'), 'x')
    // 在依赖表里的，不该被报（装好的包有内容，不是空壳）
    await mkdir(path.join(nodeModules, 'dsh-plugin'), { recursive: true })
    await writeFile(path.join(nodeModules, 'dsh-plugin', 'index.js'), 'x')

    const audit = await scanResidue(home)
    const suspicious = audit.items.filter((item) => item.kind === 'undeclared-package')
    assert.equal(suspicious.length, 2, '两个未声明但像插件的条目都要报出来')
    assert.ok(suspicious.every((item) => item.tier === 'confirm'), '它们**必须**留在需确认档')
    assert.ok(suspicious.every((item) => /hoisted/.test(item.detail)), '理由里必须点明 hoisted 这个坑')
    assert.ok(!suspicious.some((item) => item.label.endsWith('dsh-plugin')), '在依赖表里的不该被报')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计：`dsh.profile.bundles` 里的包**不算**未声明（官方内置包本来就不在 dependencies 里）', async () => {
  const home = await makeHome()
  try {
    const nodeModules = path.join(home, 'profiles', 'desktop', 'node_modules')
    // bundles 里的官方包：真机审计曾把这类活依赖当成"没人要的包"
    await mkdir(path.join(nodeModules, '@deepseek-ai', 'dsh-base'), { recursive: true })
    await writeFile(path.join(nodeModules, '@deepseek-ai', 'dsh-base', 'index.js'), 'x')
    // 依赖表里的包
    await mkdir(path.join(nodeModules, 'dsh-plugin'), { recursive: true })
    await writeFile(path.join(nodeModules, 'dsh-plugin', 'index.js'), 'x')
    // 真正没声明的
    await mkdir(path.join(nodeModules, 'dsh-some-transitive'), { recursive: true })
    await writeFile(path.join(nodeModules, 'dsh-some-transitive', 'index.js'), 'x')

    const audit = await scanResidue(home)
    const suspicious = audit.items.filter((item) => item.kind === 'undeclared-package')
    assert.deepEqual(suspicious.map((item) => item.label), ['desktop: dsh-some-transitive'])
    assert.ok(!suspicious.some((item) => item.label.includes('dsh-base')), 'bundles 里的包不能被判未声明')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('baseNamesOf：逐段剥后缀', () => {
  assert.deepEqual(baseNamesOf('package.json.healthy-123'), ['package.json', 'package'])
  assert.deepEqual(baseNamesOf('cordis.patch.yml.bak-1'), ['cordis.patch.yml', 'cordis.patch', 'cordis'])
  assert.deepEqual(baseNamesOf('plain'), [])
})

test('审计：旧副本用**结构判据**认，不靠列名字（列名字永远列不全）', async () => {
  const home = await makeHome()
  try {
    const desktop = path.join(home, 'profiles', 'desktop')
    await writeFile(path.join(desktop, 'cordis.patch.yml'), '[]\n')
    await writeFile(path.join(desktop, 'package.json'), '{}')
    await writeFile(path.join(desktop, 'pnpm-lock.yaml'), 'x\n')
    // 崩溃恢复源：**不是旧副本**（真机审计曾把唯一健康快照当旧副本搬走）
    await writeFile(path.join(desktop, 'cordis.patch.yml.bak-1791886805833'), 'old\n')
    await writeFile(path.join(desktop, 'cordis.patch.yml.bak-good-20261121-054317-635'), 'good\n')
    await writeFile(path.join(desktop, 'package.json.bak-1791887986634'), 'old\n')
    // 真正的手工备份：宿主留的、我起的（.healthy 不在任何"备份后缀"名单里）
    await writeFile(path.join(desktop, 'package.json.healthy-1791887986634'), 'old\n')
    await writeFile(path.join(desktop, 'pnpm-lock.yaml.1791887448661'), 'old\n')
    // 基底已不在，但后缀本身就是备份语义
    await writeFile(path.join(desktop, 'gone-config.yml.orig'), 'old\n')
    // 不该被误判的
    await writeFile(path.join(desktop, 'README.md'), 'x\n')

    const audit = await scanResidue(home)
    const backups = audit.items.filter((item) => item.kind === 'stale-backup')
    const labels = backups.map((item) => item.label.split('/').pop()).sort()
    assert.deepEqual(labels, [
      'gone-config.yml.orig',
      'package.json.healthy-1791887986634',
      'pnpm-lock.yaml.1791887448661',
    ].sort())
    assert.ok(backups.every((item) => item.tier === 'confirm'), '可能是有意留的手工备份，只能需确认')
    // 崩溃恢复源必须**不在** stale-backup 里，而是单独标成 keep
    assert.ok(!labels.some((label) => label.startsWith('cordis.patch.yml.bak-')), 'cordis.patch.yml.bak-* 是崩溃恢复源')
    assert.ok(!labels.some((label) => label.startsWith('package.json.bak-')), 'package.json.bak-* 是崩溃恢复源')
    const crash = audit.items.filter((item) => item.kind === 'crash-backup')
    assert.deepEqual(crash.map((item) => item.label.split('/').pop()).sort(), [
      'cordis.patch.yml.bak-1791886805833',
      'cordis.patch.yml.bak-good-20261121-054317-635',
      'package.json.bak-1791887986634',
    ].sort())
    assert.ok(crash.every((item) => item.tier === 'keep'), '崩溃恢复源只能保留')
    // 结构判据要能说出"它是谁的副本"
    const healthy = backups.find((item) => item.label.includes('healthy'))
    assert.equal(healthy.base, 'package.json', '要认出它是 package.json 的副本')
    assert.match(healthy.detail, /package\.json 的旧副本/)
    // 当前生效的文件、以及不相干文件都不能被当备份
    assert.ok(!backups.some((item) => item.label.endsWith('cordis.patch.yml')))
    assert.ok(!backups.some((item) => item.label.endsWith('README.md')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计：node_modules 里的**空壳目录**要看得见（清理自己制造的那一类）', async () => {
  const home = await makeHome()
  try {
    const shared = path.join(home, 'profiles', 'node_modules')
    // 搬走链接之后留下的空作用域目录（真机上搬走 247 条断链后就留下 11 个这样的空壳）
    await mkdir(path.join(shared, '@deepseek-ai'), { recursive: true })
    await mkdir(path.join(shared, '@babel'), { recursive: true })
    await mkdir(path.join(shared, '@vscode', 'empty-pkg'), { recursive: true })
    // 有内容的不能被误报
    await mkdir(path.join(shared, '@joplin', 'real-pkg'), { recursive: true })
    await writeFile(path.join(shared, '@joplin', 'real-pkg', 'index.js'), 'x')
    await mkdir(path.join(shared, 'plain-pkg'), { recursive: true })
    await writeFile(path.join(shared, 'plain-pkg', 'index.js'), 'x')

    const audit = await scanResidue(home)
    const empty = audit.items.filter((item) => item.kind === 'empty-dir' && item.where?.includes('node_modules'))
    assert.deepEqual(empty.map((item) => item.label).sort(), ['@babel/', '@deepseek-ai/', '@vscode/empty-pkg'].sort())
    assert.ok(empty.every((item) => item.tier === 'confirm'), '空壳只能"需确认"')
    assert.ok(empty.some((item) => /清理搬走/.test(item.detail)), '要说清它常常是上次清理留下的')
    assert.ok(!empty.some((item) => item.label.includes('joplin')), '有内容的目录不能误报')
    assert.ok(!empty.some((item) => item.label.includes('plain-pkg')))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('summarizeAudit：给出一眼能看的汇总', async () => {
  const home = await makeHome()
  try {
    const shared = path.join(home, 'profiles', 'node_modules')
    await makeDanglingLink(path.join(shared, 'dsh-gone'))
    await mkdir(path.join(home, 'dsh-sync'), { recursive: true })
    await writeFile(path.join(home, 'dsh-sync', 'x.json'), '{}')
    await ageDir(path.join(home, 'dsh-sync'))

    const audit = await scanResidue(home)
    const summary = summarizeAudit(audit)
    assert.equal(summary.profiles, 1)
    assert.ok(summary.packages >= 3)
    assert.equal(summary.safeCount, 1)
    assert.equal(summary.confirmCount, 1)
    assert.equal(summary.danglingGroups, 1, '断链按组计')
    assert.equal(summary.danglingLinks, 1, '链接条数单独给（组数会让人低估）')
    assert.match(summary.byKind, /dangling-link=1/)
    assert.match(summary.byKind, /orphan-data-dir=1/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计：空 home / 不存在的 home 都不能崩', async () => {
  const home = await makeTmp()
  try {
    const empty = await scanResidue(home)
    assert.deepEqual(empty.items, [])
    assert.equal(empty.counts.safe, 0)

    const missing = await scanResidue(path.join(home, 'nope'))
    assert.deepEqual(missing.items, [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('审计：排序——安全的排前面，同档位体积大的排前面', async () => {
  const home = await makeHome()
  try {
    const shared = path.join(home, 'profiles', 'node_modules')
    await makeDanglingLink(path.join(shared, 'dsh-gone'))
    // 两个孤儿目录，一个明显更大（mtime 拨旧，否则会被"最近 7 天"降为 keep）
    for (const [name, size] of [['small-orphan', 10], ['big-orphan', 5000]]) {
      await mkdir(path.join(home, name), { recursive: true })
      await writeFile(path.join(home, name, 'blob.bin'), Buffer.alloc(size))
      await ageDir(path.join(home, name))
    }
    const audit = await scanResidue(home)
    assert.equal(audit.items[0].tier, 'safe', '安全档必须排在前面')
    const confirms = audit.items.filter((item) => item.tier === 'confirm')
    assert.equal(confirms[0].label, 'big-orphan', '同档位按体积从大到小')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
