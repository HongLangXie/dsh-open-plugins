/**
 * 端到端验收：假 DSH_HOME → 推到本地裸仓库 → 恢复到另一个空 DSH_HOME。
 *
 * 这是设计文档第七节的验收标准，也是**唯一能证明"换机可用"的测试**：
 * 单测各自绿并不等于串起来能用。全程用本地裸仓库（`file://` 地址），不联网、不碰真实远端、
 * 更不碰用户真实的 `C:\Users\...\.dsh`。
 *
 * 覆盖：
 * ① 覆盖式推送：内容变了但远端提交数**不增长**；
 * ② 内容没变时推送：**不产生新提交**（不制造空快照）；
 * ③ 固化快照：远端提交数 **+1**，且上一个快照仍取得到；
 * ④ 按原路径恢复：会话内容逐字节一致；
 * ⑤ 重新指定工作区：桶名、header 里的 cwd、workspace.json 三处同时改变；
 * ⑥ 只增不改：重复恢复第二次全部跳过，不产生重复会话。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { compress, decompress, encodeSegment, listSessions, projectKey, readJson, readSessionHeader } from '../src/paths.js'
import { collectBackup } from '../src/collect.js'
import { readBackupTree, syncWorkTree } from '../src/worktree.js'
import { commitRolling, countCommits, ensureRepo, fetchAndReset, pinSnapshot } from '../src/git.js'
import { pushBackup } from '../src/operations.js'
import { applyRestore, planRestore } from '../src/restore.js'
import { workTreeDir } from '../src/settings.js'
// 测试自己起 git 子进程，同样要净化宿主注入的残缺 GIT_CONFIG_*（否则任何 git 命令都失败）。
import { sanitizeGitEnv } from '../src/git-env.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-e2e-'))

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: sanitizeGitEnv() })
}

const WORKSPACE_ONE = 'D:\\proj-one'
const WORKSPACE_TWO = 'D:\\proj-two'

/** 造一个假 DSH_HOME：两个工作区、三个会话（形态与真机一致）。 */
async function makeHome(label) {
  const home = await makeTmp()
  const profileDir = path.join(home, 'profiles', 'desktop')
  await mkdir(profileDir, { recursive: true })
  await writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dependencies: { 'from-github': 'github:owner/repo' },
    dsh: { profile: { bundles: ['from-github'] } },
  }))
  await writeFile(path.join(profileDir, 'cordis.patch.yml'), `- id: marker\n  config:\n    from: ${label}\n`)
  await writeFile(path.join(home, 'settings.yaml'), `ui-theme:\n  preference: dark\n# ${label}\n`)

  await mkdir(path.join(home, 'storages'), { recursive: true })
  await writeRegistry(home, [
    { uuid: 'uuid-w1', path: WORKSPACE_ONE, sessionIds: ['session-e2e-1', 'session-e2e-2'] },
    { uuid: 'uuid-w2', path: WORKSPACE_TWO, sessionIds: ['session-e2e-3'] },
  ])
  for (const [workspacePath, id] of [
    [WORKSPACE_ONE, 'session-e2e-1'],
    [WORKSPACE_ONE, 'session-e2e-2'],
    [WORKSPACE_TWO, 'session-e2e-3'],
  ]) {
    await writeSession(home, workspacePath, id)
  }
  return home
}

/** 写工作区注册表（也用于追加会话归属）。 */
async function writeRegistry(home, workspaces) {
  const table = {}
  const ids = []
  for (const workspace of workspaces) {
    table[workspace.uuid] = {
      path: workspace.path,
      title: path.basename(workspace.path),
      sessionIds: workspace.sessionIds,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    ids.push(workspace.uuid)
  }
  await writeFile(path.join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ids, archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: table },
  }, null, 2))
}

async function readRegistry(home) {
  return readJson(path.join(home, 'storages', 'workspace.json'))
}

/** 写一个会话（v4 世代）。事件行故意带中文与反斜杠，用来验证字节级往返。 */
async function writeSession(home, workspacePath, id) {
  const dir = path.join(home, 'sessions', projectKey(workspacePath), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  const header = { type: 'session', version: 4, id, createdAt: 1786702981124, cwd: workspacePath, isSeeded: false, delegationDepth: 0 }
  const body = `${JSON.stringify(header)}\n{"type":"event","seq":1,"text":"来自 ${workspacePath} 的内容 \\\\ 反斜杠"}\n`
  await writeFile(path.join(dir, 'session.v4.jsonl.zstd'), compress(Buffer.from(body, 'utf8'), 'zstd'))
  return dir
}

/** 模拟"这台机器又用了一会儿"：新增一个会话并登记到它所属的工作区。 */
async function addSession(home, workspacePath, id) {
  await writeSession(home, workspacePath, id)
  const registry = await readRegistry(home)
  const workspaces = Object.entries(registry.tables.workspaces).map(([uuid, entry]) => ({
    uuid,
    path: entry.path,
    sessionIds: [...entry.sessionIds],
  }))
  const target = workspaces.find((workspace) => workspace.path === workspacePath)
  target.sessionIds.push(id)
  await writeRegistry(home, workspaces)
}

async function makeBareRepo() {
  const dir = await makeTmp()
  const bare = path.join(dir, 'backup.git')
  git(['init', '--bare', '-b', 'main', bare])
  return { url: `file:///${bare.replace(/\\/g, '/')}` }
}

/** 走一遍"采集 → 写进工作树 → 提交"的标准动作。 */
async function pushOnce(home, workDir, branch, mode, message) {
  const tree = await collectBackup(home, { machine: 'machine-A' })
  await syncWorkTree(workDir, tree.files)
  const result = mode === 'pin'
    ? await pinSnapshot({ dir: workDir, branch, message })
    : await commitRolling({ dir: workDir, branch, message })
  return { tree, result }
}

test('端到端：覆盖式 → 固化 → 按原路径恢复 → 重新指定工作区 → 只增不改', async () => {
  const homeA = await makeHome('machine-A')
  const homeB = await makeTmp()
  const homeC = await makeTmp()
  const workA = await makeTmp()
  const { url } = await makeBareRepo()
  const branch = 'main'

  try {
    await ensureRepo({ dir: workA, url, branch })
    await fetchAndReset({ dir: workA, url, branch })

    // ---------- ① 首次覆盖式 ----------
    const first = await pushOnce(homeA, workA, branch, 'rolling', 'r1')
    assert.ok(first.result?.commit, '第一次覆盖式推送应当产生一个提交')
    assert.equal(await countCommits({ dir: workA, branch }), 1)

    // ---------- ② 内容变了，提交数仍不变（这是用户最核心的要求）----------
    await addSession(homeA, WORKSPACE_ONE, 'session-e2e-4')
    const second = await pushOnce(homeA, workA, branch, 'rolling', 'r2')
    assert.ok(second.tree.files.has(`sessions/${projectKey(WORKSPACE_ONE)}/${encodeSegment('session-e2e-4')}/session.v4.jsonl.zstd`), '新增的会话应当进了备份树')
    assert.equal(await countCommits({ dir: workA, branch }), 1, '覆盖式推送必须不增加提交数')

    // ---------- ③ 内容没变时"固化"：仍然 +1，而且固定下来的正是眼前这一份 ----------
    // 固化标记的是"位置"而不是"新内容"，所以没有变化也必须固定（否则下面的滚动推送会把它 amend 掉）
    const commitsBeforePin = await countCommits({ dir: workA, branch })
    const noChange = await pinSnapshot({ dir: workA, branch, message: 'pin-without-new-content' })
    assert.equal(noChange.created, true, '固化标记的是位置，内容没变也要固定下来')
    assert.equal(await countCommits({ dir: workA, branch }), commitsBeforePin + 1, '固化一次应当 +1')
    // 被固定住的那条（HEAD~1）必须等于当前工作树 —— 也就是用户眼前这一份
    const fixedManifest = git(['show', 'HEAD~1:manifest.json'], workA)
    const worktreeManifest = await readFile(path.join(workA, 'manifest.json'), 'utf8')
    assert.equal(fixedManifest, worktreeManifest, '被固定的必须是"眼前这一份"，不是上一次推送留下的那份')

    // ---------- ④ 有变化时固化：仍然 +1，且旧快照仍可回溯 ----------
    const commitsBeforePinned = await countCommits({ dir: workA, branch })
    await addSession(homeA, WORKSPACE_TWO, 'session-e2e-5')
    const pinned = await pushOnce(homeA, workA, branch, 'pin', 'snapshot-1')
    assert.equal(pinned.result.created, true, '有变化时固化应当真的创建提交')
    assert.equal(await countCommits({ dir: workA, branch }), commitsBeforePinned + 1, '固化一次应当 +1')

    await addSession(homeA, WORKSPACE_ONE, 'session-e2e-6')
    await pushOnce(homeA, workA, branch, 'pin', 'snapshot-2')
    assert.equal(await countCommits({ dir: workA, branch }), commitsBeforePinned + 2)

    // 再覆盖式：条数不变（3 条 = 2 个快照 + 1 个滚动 tip，加上第一次固化 = 4 → 见下）
    const beforeRolling = await countCommits({ dir: workA, branch })
    await addSession(homeA, WORKSPACE_TWO, 'session-e2e-7')
    await pushOnce(homeA, workA, branch, 'rolling', 'r3')
    assert.equal(await countCommits({ dir: workA, branch }), beforeRolling, '覆盖式推送不增加提交数')

    // 第一个固化快照仍然取得到（历史没被强推抹掉）
    const firstSnapshotFiles = git(['ls-tree', '-r', '--name-only', 'HEAD~2'], workA)
    assert.match(firstSnapshotFiles, /manifest\.json/, '第一个固化快照的内容仍在历史里')

    // ---------- ⑤ 恢复到空机器 B：按原路径重建 ----------
    const sessionsA = await listSessions(homeA)
    assert.equal(sessionsA.length, 7)

    const workB = await makeTmp()
    await ensureRepo({ dir: workB, url, branch })
    await fetchAndReset({ dir: workB, url, branch })
    const tree = await readBackupTree(workB)
    assert.ok(tree.manifest, '应当能从远端读出我们的备份')
    assert.equal(tree.missing.length, 0, `远端清单里的文件应当都在：${tree.missing.join(', ')}`)

    const planB = await planRestore(tree, { dshHome: homeB, mode: 'rebuild' })
    const resultB = await applyRestore(planB, { dshHome: homeB })
    assert.ok(resultB, 'applyRestore 应当返回结果')

    const sessionsB = await listSessions(homeB)
    assert.equal(sessionsB.length, 7, `B 上应当有 7 个会话，实际 ${sessionsB.length}`)
    for (const original of sessionsA) {
      const copy = sessionsB.find((session) => session.id === original.id)
      assert.ok(copy, `会话 ${original.id} 没恢复出来`)
      assert.equal(copy.cwd, original.cwd, '按原路径恢复时 cwd 不该变')
      for (const file of original.files) {
        const from = await readFile(path.join(original.dir, file))
        const to = await readFile(path.join(copy.dir, file))
        assert.ok(from.equals(to), `会话 ${original.id} 的 ${file} 不是逐字节一致`)
      }
    }

    // 工作区注册表
    const registryB = await readRegistry(homeB)
    const pathsB = Object.values(registryB.tables.workspaces).map((workspace) => workspace.path).sort()
    assert.deepEqual(pathsB, [WORKSPACE_ONE, WORKSPACE_TWO].sort())
    const idsA = Object.values((await readRegistry(homeA)).tables.workspaces).flatMap((workspace) => workspace.sessionIds).sort()
    const idsB = Object.values(registryB.tables.workspaces).flatMap((workspace) => workspace.sessionIds).sort()
    assert.deepEqual(idsB, idsA, '会话归属应当原样搬过去')

    // 配置文件也回来了
    assert.match(await readFile(path.join(homeB, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'), /machine-A/)
    assert.match(await readFile(path.join(homeB, 'settings.yaml'), 'utf8'), /machine-A/)

    // ---------- ⑥ 只增不改：再恢复一次，全部跳过 ----------
    const planAgain = await planRestore(tree, { dshHome: homeB, mode: 'rebuild' })
    await applyRestore(planAgain, { dshHome: homeB })
    assert.equal((await listSessions(homeB)).length, 7, '重复恢复不能产生重复会话')

    // ---------- ⑦ 重新指定工作区：三处同时改变 ----------
    const target = 'E:\\relocated'
    const planC = await planRestore(tree, { dshHome: homeC, mode: 'repath', targetPath: target })
    await applyRestore(planC, { dshHome: homeC })

    const sessionsC = await listSessions(homeC)
    assert.equal(sessionsC.length, 7)
    for (const session of sessionsC) {
      // (a) header 里的 cwd 变了
      assert.equal(session.cwd, target, `会话 ${session.id} 的 cwd 没改到新路径`)
      // (b) 桶目录名也变了（listSessions 按目录扫、cwd 又来自 header，两者一致才算对）
      const header = readSessionHeader(path.join(session.dir, session.files[0]))
      assert.equal(header.header.cwd, target)
      assert.ok(session.dir.includes(projectKey(target)), `会话 ${session.id} 没放进新桶：${session.dir}`)
    }
    // (c) workspace.json 指向新路径
    const registryC = await readRegistry(homeC)
    const pathsC = Object.values(registryC.tables.workspaces).map((workspace) => workspace.path)
    assert.deepEqual(pathsC, [target], `repath 之后应当只剩一个工作区指向 ${target}，实际 ${JSON.stringify(pathsC)}`)

    // 事件行仍然一字节不动（只有 header 的 cwd 变了）
    for (const original of sessionsA) {
      const copy = sessionsC.find((session) => session.id === original.id)
      const originalLines = decompress(await readFile(path.join(original.dir, 'session.v4.jsonl.zstd')), 'zstd').toString('utf8').split('\n')
      const copyLines = decompress(await readFile(path.join(copy.dir, 'session.v4.jsonl.zstd')), 'zstd').toString('utf8').split('\n')
      assert.equal(copyLines.length, originalLines.length, '事件行数不该变')
      assert.equal(copyLines[1], originalLines[1], '事件行必须一字节不动')
    }

    // ---------- ⑧ 合并模式：同路径并进去，不新建 ----------
    const homeD = await makeHome('machine-D')
    const planD = await planRestore(tree, { dshHome: homeD, mode: 'merge' })
    await applyRestore(planD, { dshHome: homeD })
    const registryD = await readRegistry(homeD)
    assert.equal(Object.keys(registryD.tables.workspaces).length, 2, '同路径应当并入已有工作区，而不是新建一份')
    assert.equal((await listSessions(homeD)).length, 7, '会话数与来源一致')
  } finally {
    for (const dir of [homeA, homeB, homeC, workA]) await rm(dir, { recursive: true, force: true })
  }
})

test('端到端：内容与远端一致时，自动备份那条路跳过推送（不对着没变的内容强推）', async () => {
  const home = await makeHome('machine-A')
  const { url } = await makeBareRepo()
  const branch = 'main'
  // 假 ctx：没有 credentials 服务 → 走匿名路径（本地裸仓库不需要令牌）
  const ctx = { get: () => undefined }
  try {
    // pushBackup 从盘上读设置，所以把仓库写进这个假 DSH_HOME
    await mkdir(path.join(home, 'git-backup'), { recursive: true })
    await writeFile(path.join(home, 'git-backup', 'settings.json'), JSON.stringify({ repoUrl: url, branch }))
    const work = workTreeDir(home, url)

    const first = await pushBackup(ctx, { dshHome: home, mode: 'rolling', skipIfUnchanged: true })
    assert.equal(first.ok, true)
    assert.equal(first.value.skipped, null, '远端还没有备份时"无从判重"，必须真的推')
    assert.ok(first.value.written > 0)
    const commits = await countCommits({ dir: work, branch })
    assert.equal(commits, 1)

    // 第二次：内容一模一样（真正会变的只有 manifest 自己的 createdAt）→ 跳过
    const second = await pushBackup(ctx, { dshHome: home, mode: 'rolling', skipIfUnchanged: true })
    assert.equal(second.ok, true)
    assert.equal(second.value.skipped, 'unchanged')
    assert.equal(second.value.written, 0, '跳过时一个文件都不该改')
    assert.equal(await countCommits({ dir: work, branch }), commits, '跳过时远端一条提交都不该多')

    // 有真变化之后就不跳了
    await addSession(home, WORKSPACE_ONE, 'session-skip-1')
    const third = await pushBackup(ctx, { dshHome: home, mode: 'rolling', skipIfUnchanged: true })
    assert.equal(third.value.skipped, null, '有新会话就必须真的推')
    assert.ok(third.value.written > 0)
    assert.equal(await countCommits({ dir: work, branch }), commits, '覆盖式推送仍然不涨提交数')

    // 手动那条路（不传 skipIfUnchanged）永远真的推：用户点了按钮就该有动作
    const manual = await pushBackup(ctx, { dshHome: home, mode: 'rolling' })
    assert.equal(manual.value.skipped, null)
    assert.ok(manual.value.unchanged > 0, '内容与远端一致，但手动推送照样走一遍')

    // 固化那条路也不跳过（固化的语义是"标记一个位置"，内容没变也要留）
    const pinned = await pushBackup(ctx, { dshHome: home, mode: 'pin', skipIfUnchanged: true })
    assert.equal(pinned.value.skipped, null)
    assert.equal(await countCommits({ dir: work, branch }), commits + 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
