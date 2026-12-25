/**
 * restore.js 的测试。
 *
 * 全部跑在**临时沙箱的假 DSH_HOME** 上（`mkdtemp`），一个字节都不碰真实的
 * `C:\Users\<user>\.dsh` —— 这是设计文档第六节第 1 条，也是这个插件最容易犯的错。
 *
 * 会话文件用 `paths.js` 的 `compress()` 自己造 zstd，结构与真机一致：
 * `sessions/<projectKey(cwd)>/<encodeSegment(id)>/session[.vN].jsonl.zstd`，首行是 header。
 *
 * 跑法：node --test plugins/git-backup/test/restore.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  compress,
  decompress,
  encodeSegment,
  projectKey,
  readJson,
  readSessionHeader,
  sessionDir,
  sessionRoot,
  writeJsonAtomic,
} from '../src/paths.js'
import { applyRestore, describePlan, planRestore } from '../src/restore.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-restore-'))
const WS_ID_A = '9af1250c-d458-44b0-ab33-925377faedce'
const WS_ID_B = '7634781f-29ed-4d7e-9475-c7fbb2edd7b7'
const PATH_A = 'D:\\Sandbox\\A'
const PATH_B = 'D:\\Sandbox\\B'
const PATH_NEW = 'D:\\Sandbox\\New'
const S1 = 'session-11111111-1111-1111-1111-111111111111'
const S2 = 'session-22222222-2222-2222-2222-222222222222'
const S3 = 'session-33333333-3333-3333-3333-333333333333'

/** 把一个会话写成备份树里的样子（内存 Buffer），versions 默认只有 v4。 */
function sessionFiles({ id, cwd, versions = [4], body = '{"type":"event","seq":1}', fileName }) {
  const out = []
  for (const version of versions) {
    const header = {
      type: 'session',
      version,
      id,
      createdAt: 1786702981124,
      cwd,
      delegationDepth: 0,
      agentPreset: 'standard',
      ...(version > 0 ? { isSeeded: false } : {}),
    }
    const name = fileName ?? (version === 0 ? 'session.jsonl.zstd' : `session.v${version}.jsonl.zstd`)
    out.push({
      rel: `sessions/${projectKey(cwd)}/${encodeSegment(id)}/${name}`,
      name,
      buffer: compress(Buffer.from(`${JSON.stringify(header)}\n${body}\n`, 'utf8'), 'zstd'),
    })
  }
  return out
}

/** 组装一棵备份树（与设计文档第四节的远端布局一致）。 */
function buildTree({ sessions = [], profiles = {}, workspaces, settings, skills = {}, manifest = { formatVersion: 1 } }) {
  const files = new Map()
  for (const entry of sessions) {
    for (const file of sessionFiles(entry)) files.set(file.rel, file.buffer)
  }
  for (const [profile, entries] of Object.entries(profiles)) {
    for (const [name, content] of Object.entries(entries)) {
      files.set(`profile/${profile}/${name}`, Buffer.from(typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, 'utf8'))
    }
  }
  if (workspaces !== undefined) files.set('workspaces.json', Buffer.from(`${JSON.stringify(workspaces, null, 2)}\n`, 'utf8'))
  if (settings !== undefined) files.set('settings.yaml', Buffer.from(settings, 'utf8'))
  for (const [name, content] of Object.entries(skills)) files.set(`skills/${name}/SKILL.md`, Buffer.from(content, 'utf8'))
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest), 'utf8'))
  files.set('README.md', Buffer.from('# 这份备份是什么\n', 'utf8'))
  return { files, manifest }
}

/** 造一份备份里的 workspace.json 原样副本。 */
function backupRegistry(workspaces) {
  return {
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: Object.keys(workspaces), archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces },
  }
}

function workspaceEntry(workspacePath, sessionIds = [], extra = {}) {
  return {
    path: workspacePath,
    title: path.basename(workspacePath),
    sessionIds,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...extra,
  }
}

/** 在假 DSH_HOME 里落一个"本机已有"的会话（用于验证 add-only）。 */
async function seedSession(home, { id, cwd, body }) {
  const dir = sessionDir(sessionRoot(home), cwd, id)
  await mkdir(dir, { recursive: true })
  const header = { type: 'session', version: 4, id, createdAt: 1, cwd, isSeeded: false, delegationDepth: 0 }
  await writeFile(path.join(dir, 'session.v4.jsonl.zstd'), compress(Buffer.from(`${JSON.stringify(header)}\n${body}\n`, 'utf8'), 'zstd'))
  return dir
}

const readLog = async (file) => decompress(await readFile(file), 'zstd').toString('utf8')

test('rebuild：会话按 header 的 cwd 回原桶，工作区按原 path 注册（含备份里的空工作区）', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({
      sessions: [
        { id: S1, cwd: PATH_A },
        { id: S2, cwd: PATH_B },
        // 不属于任何工作区目录的会话（真机上确实存在）也要按 cwd 落桶
        { id: S3, cwd: PATH_B },
      ],
      workspaces: backupRegistry({
        [WS_ID_A]: workspaceEntry(PATH_A, [S1]),
        [WS_ID_B]: workspaceEntry(PATH_B, [S2]),
      }),
    })
    const plan = await planRestore(tree, { dshHome: home, mode: 'rebuild' })
    assert.equal(plan.mode, 'rebuild')
    assert.equal(plan.sessions.length, 3)
    assert.match(plan.summaryText, /恢复计划（模式：按原路径重建 rebuild）/)

    const applied = await applyRestore(plan, { dshHome: home })
    assert.equal(plan.sessions.reduce((count, item) => count + item.files.length, 0), 3)
    assert.equal(applied.writtenPaths.filter((file) => file.includes(`${path.sep}sessions${path.sep}`)).length, 3, '三个会话文件都要写')

    for (const [id, cwd] of [
      [S1, PATH_A],
      [S2, PATH_B],
      [S3, PATH_B],
    ]) {
      const file = path.join(sessionDir(sessionRoot(home), cwd, id), 'session.v4.jsonl.zstd')
      assert.equal(readSessionHeader(file).header.cwd, cwd, `${id} 必须落在 projectKey(${cwd}) 桶里`)
    }

    const registry = await readJson(path.join(home, 'storages', 'workspace.json'))
    const byPath = new Map(Object.entries(registry.tables.workspaces).map(([id, entry]) => [entry.path, { id, ...entry }]))
    assert.deepEqual(byPath.get(PATH_A).sessionIds, [S1])
    assert.deepEqual(byPath.get(PATH_B).sessionIds, [S2, S3], '同 cwd 的会话并进同一个工作区')
    assert.equal(byPath.get(PATH_A).id, WS_ID_A, '本机没有同 uuid 的工作区时沿用备份里的 uuid')
    assert.equal(byPath.get(PATH_B).id, WS_ID_B)
    assert.deepEqual([...registry.global.workspaceIds].sort(), [WS_ID_A, WS_ID_B].sort())
    // 本机没有 workspace.json → 没有原文件可备份
    assert.equal(plan.registry.backupTo, null)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('repath：桶目录名、header 的 cwd、workspace.json 三处一起变（含 v0 世代）', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({
      sessions: [
        { id: S1, cwd: PATH_A, versions: [0, 4] },
        { id: S2, cwd: PATH_B },
      ],
      workspaces: backupRegistry({
        [WS_ID_A]: workspaceEntry(PATH_A, [S1]),
        [WS_ID_B]: workspaceEntry(PATH_B, [S2]),
      }),
    })
    const plan = await planRestore(tree, { dshHome: home, mode: 'repath', targetPath: PATH_NEW })
    assert.equal(plan.targetPath, PATH_NEW)
    // 计划里就该能看见改写后的内容（apply 只按计划写盘）
    assert.match(decompress(plan.sessions[0].files.at(-1).content, 'zstd').toString('utf8'), /Sandbox\\\\New/)

    await applyRestore(plan, { dshHome: home })

    // ① 桶目录名：全部进了 projectKey(targetPath) 这一个桶
    const targetBucket = path.join(sessionRoot(home), projectKey(PATH_NEW))
    assert.deepEqual((await readdir(targetBucket)).sort(), [encodeSegment(S1), encodeSegment(S2)].sort())
    assert.equal(await stat(path.join(sessionRoot(home), projectKey(PATH_A))).catch(() => 'absent'), 'absent', '原桶不许再出现')

    // ② header 里的 cwd：新老世代都改，事件行一字节不动
    for (const id of [S1, S2]) {
      const dir = path.join(targetBucket, encodeSegment(id))
      for (const name of await readdir(dir)) {
        const file = path.join(dir, name)
        assert.equal(readSessionHeader(file).header.cwd, PATH_NEW, `${name} 的 header cwd 要改`)
        const lines = (await readLog(file)).split('\n')
        assert.equal(lines[1], '{"type":"event","seq":1}', '事件行必须一字节不动')
        assert.equal(lines[2], '')
      }
    }
    assert.deepEqual((await readdir(path.join(targetBucket, encodeSegment(S1)))).sort(), ['session.jsonl.zstd', 'session.v4.jsonl.zstd'])

    // ③ workspace.json：只注册 targetPath 这一个工作区，两个会话都归它
    const registry = await readJson(path.join(home, 'storages', 'workspace.json'))
    const entries = Object.values(registry.tables.workspaces)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].path, PATH_NEW)
    assert.deepEqual(entries[0].sessionIds, [S1, S2])
    assert.deepEqual(registry.global.workspaceIds, Object.keys(registry.tables.workspaces))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('repath 必须给 targetPath；profileOnly 时不需要', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({ sessions: [{ id: S1, cwd: PATH_A }] })
    await assert.rejects(planRestore(tree, { dshHome: home, mode: 'repath' }), /必须给 targetPath/)
    await assert.rejects(planRestore(tree, { dshHome: home, mode: 'repath', targetPath: '   ' }), /必须给 targetPath/)
    await assert.rejects(planRestore(tree, { dshHome: home, mode: '别乱来' }), /不认识的工作区模式/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('merge：同 path 并入本机已有工作区（sessionIds 取并集），不凭空造空工作区', async () => {
  const home = await makeTmp()
  try {
    const localId = 'aaaaaaaa-0000-4000-8000-000000000001'
    await writeJsonAtomic(path.join(home, 'storages', 'workspace.json'), {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [localId], archivedSessionIds: ['session-archived-old'], pinnedSessionIds: [] },
      tables: { workspaces: { [localId]: workspaceEntry(PATH_A, ['session-local-old'], { title: '我改过的标题' }) } },
    })
    const tree = buildTree({
      sessions: [
        { id: S1, cwd: PATH_A },
        { id: S2, cwd: PATH_B },
      ],
      workspaces: {
        ...backupRegistry({
          // 与备份树里没有任何会话对应、本机也没有的空工作区：merge 不重建它
          [WS_ID_A]: workspaceEntry('D:\\Sandbox\\Empty', []),
        }),
        global: { initialized: true, workspaceIds: [WS_ID_A], archivedSessionIds: ['session-archived-from-backup'], pinnedSessionIds: ['session-pinned-from-backup'] },
      },
    })
    const plan = await planRestore(tree, { dshHome: home, mode: 'merge' })
    const merged = plan.workspaces.find((item) => item.path === PATH_A)
    assert.equal(merged.action, 'merge')
    assert.equal(merged.id, localId, '同 path 认本机的 uuid，不认备份的')
    assert.deepEqual(merged.sessionIds, ['session-local-old', S1], '本机原有的在前，导入的在后')
    assert.deepEqual(merged.added, [S1])
    assert.equal(merged.title, '我改过的标题')
    assert.equal(plan.workspaces.some((item) => item.path === 'D:\\Sandbox\\Empty'), false)
    assert.equal(plan.workspaces.find((item) => item.path === PATH_B).action, 'create')

    await applyRestore(plan, { dshHome: home })
    const registry = await readJson(path.join(home, 'storages', 'workspace.json'))
    assert.deepEqual(registry.tables.workspaces[localId].sessionIds, ['session-local-old', S1])
    assert.equal(registry.tables.workspaces[localId].title, '我改过的标题', 'tables 的其它字段保持不动')
    assert.deepEqual(registry.unit, { name: 'workspace', version: 2 })
    assert.deepEqual(registry.global.archivedSessionIds, ['session-archived-old', 'session-archived-from-backup'], 'global 取并集')
    assert.deepEqual(registry.global.pinnedSessionIds, ['session-pinned-from-backup'])
    assert.equal(Object.keys(registry.tables.workspaces).length, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('add-only：本机已有同名会话就不覆盖，并如实报进 skippedSessions', async () => {
  const home = await makeTmp()
  try {
    const dir = await seedSession(home, { id: S1, cwd: PATH_A, body: '{"type":"event","谁":"本机的老内容"}' })
    const tree = buildTree({
      sessions: [{ id: S1, cwd: PATH_A, body: '{"type":"event","谁":"备份里的新内容"}' }],
      workspaces: backupRegistry({ [WS_ID_A]: workspaceEntry(PATH_A, [S1]) }),
    })
    const plan = await planRestore(tree, { dshHome: home, mode: 'rebuild' })
    assert.equal(plan.sessions.length, 0)
    assert.equal(plan.skippedSessions.length, 1)
    assert.equal(plan.skippedSessions[0].id, S1)
    assert.match(plan.skippedSessions[0].reason, /add-only/)
    assert.match(plan.summaryText, /\[跳过\] session-1111/)

    const applied = await applyRestore(plan, { dshHome: home })
    assert.deepEqual(applied.writtenPaths.filter((file) => file.includes(`${path.sep}sessions${path.sep}`)), [], '跳过就不许写会话文件')
    assert.match(await readLog(path.join(dir, 'session.v4.jsonl.zstd')), /本机的老内容/)
    // 会话内容一个字没动，但它是本机真有的会话，所以归属照样按备份登记（两处都要对得上）
    const registry = await readJson(path.join(home, 'storages', 'workspace.json'))
    assert.deepEqual(registry.tables.workspaces[WS_ID_A].sessionIds, [S1])
    assert.deepEqual(registry.tables.workspaces[WS_ID_A].path, PATH_A)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('overwriteSessions: true 才覆盖同名会话', async () => {
  const home = await makeTmp()
  try {
    const dir = await seedSession(home, { id: S1, cwd: PATH_A, body: '{"type":"event","谁":"旧"}' })
    const tree = buildTree({ sessions: [{ id: S1, cwd: PATH_A, body: '{"type":"event","谁":"备份里的新内容"}' }] })
    const plan = await planRestore(tree, { dshHome: home, mode: 'rebuild', overwriteSessions: true })
    assert.equal(plan.sessions.length, 1)
    assert.equal(plan.sessions[0].action, 'overwrite')
    assert.equal(plan.counts.sessionsOverwrite, 1)
    await applyRestore(plan, { dshHome: home })
    assert.match(await readLog(path.join(dir, 'session.v4.jsonl.zstd')), /备份里的新内容/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('写 workspace.json 与 profile/package.json 之前都留 .bak-<时间戳> 备份', async () => {
  const home = await makeTmp()
  try {
    const storages = path.join(home, 'storages')
    const profileDir = path.join(home, 'profiles', 'default')
    await writeJsonAtomic(path.join(storages, 'workspace.json'), {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: {} },
    })
    await writeJsonAtomic(path.join(profileDir, 'package.json'), { name: 'dsh-profile-default', dependencies: { 'dsh-todo': '^1.0.0' } })
    const before = await readJson(path.join(storages, 'workspace.json'))
    const beforePkg = await readJson(path.join(profileDir, 'package.json'))

    const tree = buildTree({
      sessions: [{ id: S1, cwd: PATH_A }],
      profiles: {
        default: {
          'package.json': { name: 'dsh-profile-default', dependencies: { 'dsh-todo': '^1.0.0', 'dsh-local-thing': 'file:D:\\我本机的插件' } },
          'cordis.patch.yml': '- insert:\n    - dsh-todo\n',
        },
      },
      settings: 'theme: dark\n',
      skills: { 整理: '# 整理\n' },
    })
    const plan = await planRestore(tree, { dshHome: home, mode: 'rebuild' })
    assert.equal(plan.registry.changed, true)
    assert.ok(plan.registry.backupTo?.includes('workspace.json.bak-'))
    assert.equal(plan.profileFiles.length, 2)
    const pkgFile = plan.profileFiles.find((item) => item.to.endsWith('package.json'))
    assert.ok(pkgFile.backupTo?.endsWith('package.json.bak-' + plan.registry.backupTo.split('workspace.json.bak-')[1]))
    assert.equal(plan.manualActions.length, 1, 'file: 依赖必须被标出来')
    assert.equal(plan.manualActions[0].name, 'dsh-local-thing')
    assert.match(plan.summaryText, /需要人工处理（1）/)

    await applyRestore(plan, { dshHome: home })
    const backupFiles = (await readdir(storages)).filter((name) => name.startsWith('workspace.json.bak-'))
    assert.equal(backupFiles.length, 1)
    assert.deepEqual(await readJson(path.join(storages, backupFiles[0])), before, '备份必须是原文件的原样副本')
    const profileBackups = (await readdir(profileDir)).filter((name) => name.includes('package.json.bak-'))
    assert.equal(profileBackups.length, 1)
    assert.deepEqual(await readJson(path.join(profileDir, profileBackups[0])), beforePkg)
    // 写回的是备份里的 profile 内容；settings.yaml 与 skills 也照原样写回
    assert.equal((await readJson(path.join(profileDir, 'package.json'))).dependencies['dsh-local-thing'], 'file:D:\\我本机的插件')
    assert.equal(await readFile(path.join(home, 'settings.yaml'), 'utf8'), 'theme: dark\n')
    assert.equal(await readFile(path.join(home, 'skills', '整理', 'SKILL.md'), 'utf8'), '# 整理\n')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('profileOnly：只写 profile/配置，一个会话文件与 workspace.json 都不碰', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({
      sessions: [{ id: S1, cwd: PATH_A }],
      profiles: { default: { 'package.json': { name: 'p' } } },
      workspaces: backupRegistry({ [WS_ID_A]: workspaceEntry(PATH_A, [S1]) }),
    })
    const plan = await planRestore(tree, { dshHome: home, mode: 'repath', profileOnly: true })
    assert.equal(plan.sessions.length, 0)
    assert.equal(plan.workspaces.length, 0)
    assert.equal(plan.registry, null)
    assert.equal(plan.profileFiles.length, 1)
    assert.match(plan.summaryText, /只恢复插件\/配置/)

    await applyRestore(plan, { dshHome: home })
    assert.equal(await stat(path.join(home, 'profiles', 'default', 'package.json')).then((s) => s.isFile()), true)
    assert.equal(await stat(sessionRoot(home)).catch(() => 'absent'), 'absent')
    assert.equal(await stat(path.join(home, 'storages')).catch(() => 'absent'), 'absent')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('dryRun：只报要做什么，一个文件都不写', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({ sessions: [{ id: S1, cwd: PATH_A }], profiles: { default: { 'package.json': { name: 'p' } } } })
    const plan = await planRestore(tree, { dshHome: home, mode: 'rebuild' })
    const applied = await applyRestore(plan, { dshHome: home, dryRun: true })
    assert.equal(applied.dryRun, true)
    assert.deepEqual(applied.writtenPaths, [])
    assert.deepEqual(applied.backupPaths, [])
    assert.ok(applied.actions.filter((action) => action.kind === 'write').length >= 3, '要列清楚将写哪些文件')
    assert.equal(await stat(sessionRoot(home)).catch(() => 'absent'), 'absent')
    assert.equal(await stat(path.join(home, 'profiles')).catch(() => 'absent'), 'absent')
    assert.match(applied.summaryText, /未写任何文件/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('防目录穿越：备份树越界一律报错（不静默跳过），apply 还会再校验一次计划', async () => {
  const home = await makeTmp()
  try {
    const okTree = buildTree({ sessions: [{ id: S1, cwd: PATH_A }] })
    okTree.files.set('profile/../../evil/package.json', Buffer.from('{"name":"evil"}', 'utf8'))
    await assert.rejects(planRestore(okTree, { dshHome: home, mode: 'rebuild' }), /拒绝/)

    const okTree2 = buildTree({ sessions: [{ id: S1, cwd: PATH_A }] })
    okTree2.files.set('sessions/../../evil/abc/session.v4.jsonl.zstd', Buffer.from('x', 'utf8'))
    await assert.rejects(planRestore(okTree2, { dshHome: home, mode: 'rebuild' }), /拒绝/)

    const okTree3 = buildTree({ sessions: [{ id: S1, cwd: PATH_A }] })
    okTree3.files.set('C:\\evil.txt', Buffer.from('x', 'utf8'))
    await assert.rejects(planRestore(okTree3, { dshHome: home, mode: 'rebuild' }), /绝对路径/)

    const okTree4 = buildTree({ sessions: [{ id: S1, cwd: PATH_A }] })
    okTree4.files.set('settings.yaml/x', Buffer.from('x', 'utf8'))
    await assert.rejects(planRestore(okTree4, { dshHome: home, mode: 'rebuild' }), /settings\.yaml 只能是/)

    // 计划是外部数据也能进来（比如从磁盘读回来），apply 必须自己再校验一遍
    const plan = await planRestore(buildTree({ sessions: [{ id: S1, cwd: PATH_A }] }), { dshHome: home, mode: 'rebuild' })
    const evilTarget = path.join(home, '..', 'evil-restore', 'package.json')
    plan.profileFiles = [{ from: 'profile/default/package.json', to: evilTarget, backupTo: null, content: Buffer.from('{}') }]
    await assert.rejects(applyRestore(plan, { dshHome: home }), /越出/)
    assert.equal(await stat(evilTarget).catch(() => 'absent'), 'absent')

    // dshHome 与计划不一致也要拒绝：否则写的是另一台机器的目录
    await assert.rejects(applyRestore(plan, { dshHome: await makeTmp() }), /不一致/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('空备份树不炸：计划空、apply 不写任何文件、也不凭空建注册表', async () => {
  const home = await makeTmp()
  try {
    const tree = { files: new Map(), manifest: {} }
    const plan = await planRestore(tree, { dshHome: home, mode: 'merge' })
    assert.equal(plan.sessions.length, 0)
    assert.equal(plan.profileFiles.length, 0)
    assert.equal(plan.workspaces.length, 0)
    assert.equal(plan.registry.changed, false)
    assert.ok(describePlan(plan).length > 0)
    const applied = await applyRestore(plan, { dshHome: home })
    assert.deepEqual(applied.writtenPaths, [])
    assert.deepEqual(await readdir(home), [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('会话 header 读不出来就跳过并报明原因（不猜、不半写）', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({ sessions: [{ id: S1, cwd: PATH_A }], workspaces: backupRegistry({ [WS_ID_A]: workspaceEntry(PATH_A, [S1]) }) })
    tree.files.set(`sessions/${projectKey(PATH_A)}/${encodeSegment(S1)}/session.v4.jsonl.zstd`, compress(Buffer.from('这不是 JSON\n', 'utf8'), 'zstd'))
    const plan = await planRestore(tree, { dshHome: home, mode: 'rebuild' })
    assert.equal(plan.sessions.length, 0)
    assert.equal(plan.skippedSessions.length, 1)
    assert.match(plan.skippedSessions[0].reason, /header 读不出来/)
    // 备份注册表里说 PATH_A 有个会话，但那个会话这次没导进来 → 不许登记成"打不开的会话"
    assert.equal(plan.workspaces.length, 1)
    assert.deepEqual(plan.workspaces[0].sessionIds, [], '没导进来就不许写进 sessionIds')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('workspaces.json 解析不了要报错（备份损坏不猜着恢复）', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({ sessions: [{ id: S1, cwd: PATH_A }], workspaces: {} })
    tree.files.set('workspaces.json', Buffer.from('{坏掉的 json', 'utf8'))
    await assert.rejects(planRestore(tree, { dshHome: home, mode: 'rebuild' }), /workspaces\.json 解析不了/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('webview 数据：恢复写回 <DSH_HOME>/webview/；本机已有同名文件就另存 sidecar，绝不覆盖', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({ sessions: [] })
    tree.files.set('webview/sessions.json', Buffer.from('{"example.com":{"cookie":"SECRET=1"}}', 'utf8'))
    tree.files.set('webview/library.json', Buffer.from('{"sites":[],"favorites":[]}', 'utf8'))

    // 计划阶段（dry-run）就要能列出这件事
    const plan = await planRestore(tree, { dshHome: home, mode: 'merge' })
    assert.equal(plan.webviewFiles.length, 2)
    assert.equal(plan.counts.webviewFiles, 2)
    assert.equal(plan.webviewFiles.every((item) => item.sidecar === false), true, '本机还没有 → 直接写到 webview/')
    assert.match(plan.summaryText, /webview\/sessions\.json/, '计划摘要里要列出 webview 文件')
    // webview 条目不许再被当成"备份布局里没有这个位置"
    assert.equal(plan.ignored.some((item) => item.from.startsWith('webview/')), false)

    const applied = await applyRestore(plan, { dshHome: home })
    assert.equal(await readFile(path.join(home, 'webview', 'sessions.json'), 'utf8'), '{"example.com":{"cookie":"SECRET=1"}}')
    assert.deepEqual(applied.webviewNotes, [], '没有冲突时不该有任何"另存"说明')

    // 第二次恢复：本机已有同名文件 → 只增不改，另存 `.restored-<时间戳>`
    const plan2 = await planRestore(tree, { dshHome: home, mode: 'merge' })
    const withCookie = plan2.webviewFiles.find((item) => item.name === 'sessions.json')
    assert.equal(withCookie.sidecar, true, '本机已有同名文件必须标成 sidecar')
    assert.match(withCookie.to, /sessions\.json\.restored-/)
    assert.match(plan2.summaryText, /另存为/, '计划里就要说清会另存')
    const applied2 = await applyRestore(plan2, { dshHome: home })
    assert.equal(applied2.webviewNotes.length, 2, '两份文件都已有 → 两条"已另存"说明')
    assert.equal(
      await readFile(path.join(home, 'webview', 'sessions.json'), 'utf8'),
      '{"example.com":{"cookie":"SECRET=1"}}',
      '原文件一个字节都不许动',
    )
    const names = await readdir(path.join(home, 'webview'))
    assert.equal(names.filter((name) => name.startsWith('sessions.json.restored-')).length, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('webview 里出现清单外的文件要报错（备份树是外部输入，不猜）', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({ sessions: [] })
    tree.files.set('webview/unknown.vault', Buffer.from('{}', 'utf8'))
    await assert.rejects(planRestore(tree, { dshHome: home, mode: 'merge' }), /不认识 webview 里的文件/)

    const nested = buildTree({ sessions: [] })
    nested.files.set('webview/sub/sessions.json', Buffer.from('{}', 'utf8'))
    await assert.rejects(planRestore(nested, { dshHome: home, mode: 'merge' }), /webview\/ 下只放/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('engram 记忆：恢复写回 <DSH_HOME>/engram/；本机已有同名文件就另存 sidecar，绝不覆盖', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({ sessions: [] })
    tree.files.set('engram/memory.md', Buffer.from('# 使用者记忆（方向）\n\n- 来自备份的记忆\n', 'utf8'))
    tree.files.set('engram/archive.md', Buffer.from('# 已归档的记忆\n', 'utf8'))
    tree.files.set('engram/state.json', Buffer.from('{"version":1,"entries":{},"pending":{}}', 'utf8'))

    // 新机器：计划阶段就要列出 engram 文件，apply 后逐字节写回
    const plan = await planRestore(tree, { dshHome: home, mode: 'merge' })
    assert.equal(plan.engramFiles.length, 3)
    assert.equal(plan.counts.engramFiles, 3)
    assert.equal(plan.engramFiles.every((item) => item.sidecar === false), true, '本机还没有 → 直接写到 engram/')
    assert.match(plan.summaryText, /engram\/memory\.md/, '计划摘要里要列出 engram 文件')
    assert.equal(plan.ignored.some((item) => item.from.startsWith('engram/')), false)

    const applied = await applyRestore(plan, { dshHome: home })
    assert.equal(
      await readFile(path.join(home, 'engram', 'memory.md'), 'utf8'),
      '# 使用者记忆（方向）\n\n- 来自备份的记忆\n',
    )
    assert.deepEqual(applied.engramNotes, [], '没有冲突时不该有任何"另存"说明')

    // 已有记忆的机器：原文件一个字节都不许动，只另存 .restored-<时间戳>
    await writeFile(path.join(home, 'engram', 'memory.md'), '# 本地记忆\n\n- 本机后来写的\n', 'utf8')
    const plan2 = await planRestore(tree, { dshHome: home, mode: 'merge' })
    const withMemory = plan2.engramFiles.find((item) => item.name === 'memory.md')
    assert.equal(withMemory.sidecar, true, '本机已有同名文件必须标成 sidecar')
    assert.match(withMemory.to, /memory\.md\.restored-/)
    assert.match(plan2.summaryText, /另存为/, '计划里就要说清会另存')
    const applied2 = await applyRestore(plan2, { dshHome: home })
    assert.equal(applied2.engramNotes.length, 3, '三份文件都已有 → 三条"已另存"说明')
    assert.equal(
      await readFile(path.join(home, 'engram', 'memory.md'), 'utf8'),
      '# 本地记忆\n\n- 本机后来写的\n',
      '本机记忆不许被覆盖',
    )
    const names = await readdir(path.join(home, 'engram'))
    assert.equal(names.filter((name) => name.startsWith('memory.md.restored-')).length, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('engram 里出现清单外的文件要报错（备份树是外部输入，不猜）', async () => {
  const home = await makeTmp()
  try {
    const tree = buildTree({ sessions: [] })
    tree.files.set('engram/unknown.txt', Buffer.from('x', 'utf8'))
    await assert.rejects(planRestore(tree, { dshHome: home, mode: 'merge' }), /不认识 engram 里的文件/)

    const nested = buildTree({ sessions: [] })
    nested.files.set('engram/sub/memory.md', Buffer.from('x', 'utf8'))
    await assert.rejects(planRestore(nested, { dshHome: home, mode: 'merge' }), /engram\/ 下只放/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
