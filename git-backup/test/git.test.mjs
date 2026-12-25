/**
 * git.js 的测试。
 *
 * 全部在临时沙箱里对着**本地裸仓库**跑（`git init --bare` + `file:///` URL），
 * 不联网、不碰任何真实远端（设计文档第六节第 1 条的硬约束）。
 *
 * 重点是把用户拍板的**提交模型**钉死：覆盖式推送远端提交数不增长、固化快照 +1 且历史不丢；
 * 以及令牌那条硬约束：临时应答脚本用完即删、令牌不进 `.git/config`、不进 argv。
 *
 * 跑法：node --test plugins/git-backup/test/git.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  BACKUP_IDENTITY,
  commitRolling,
  countCommits,
  ensureRepo,
  fetchAndReset,
  isClean,
  pinSnapshot,
  readRemoteManifest,
  runGit,
} from '../src/git.js'

const BRANCH = 'main'
const manifestPath = 'manifest.json'

/** 一个沙箱 = 一个裸仓库（当"远端"）+ 若干工作目录。 */
async function makeSandbox() {
  const root = await mkdtemp(path.join(tmpdir(), 'git-backup-git-'))
  const bare = path.join(root, 'remote.git')
  const work = path.join(root, 'work')
  const init = await runGit(['init', '--bare', '--quiet', '-b', BRANCH, bare], { cwd: root })
  assert.equal(init.code, 0, `裸仓库初始化失败：${init.stderr}`)
  return {
    root,
    bare,
    work,
    url: pathToFileURL(bare).href,
    /** 在工作目录里写一个 JSON 文件（备份集里全是这种东西）。 */
    async writeJson(rel, value) {
      const file = path.join(work, rel)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

/** 远端的提交数：直接在裸仓库里数 —— 这才是"远端"的真相，不看本地 HEAD。 */
function remoteCount(bare) {
  return countCommits({ dir: bare, branch: BRANCH })
}

/** 读裸仓库里某个 rev 上的文件内容。`rev` 形如 `main`、`main~1`。 */
async function showJson(bare, rev, file = 'manifest.json') {
  const out = await runGit(['show', `${rev}:${file}`], { cwd: bare })
  assert.equal(out.code, 0, `git show ${rev}:${file} 失败：${out.stderr}`)
  return JSON.parse(out.stdout)
}

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

const readLocal = async (dir, key) => {
  const out = await runGit(['config', '--local', '--get', key], { cwd: dir })
  return out.stdout.trim()
}

test('ensureRepo：建仓库、下身份、防换行、写 .gitattributes，且绝不碰全局配置', async () => {
  const box = await makeSandbox()
  try {
    const globalBefore = await runGit(['config', '--global', '--get', 'user.name'], { cwd: box.root })

    const repo = await ensureRepo({ dir: box.work, url: box.url, branch: BRANCH })
    assert.equal(repo.initialized, true)
    assert.equal(repo.branch, BRANCH)
    assert.equal(repo.url, box.url)

    // 坑 1：防换行转换的两道保险
    assert.equal(await readFile(path.join(box.work, '.gitattributes'), 'utf8'), '* -text\n')
    assert.equal(await readLocal(box.work, 'core.autocrlf'), 'false')
    assert.equal(await readLocal(box.work, 'core.eol'), 'lf')

    // 坑 2：提交身份（只在 --local 层）
    assert.equal(await readLocal(box.work, 'user.name'), BACKUP_IDENTITY.name)
    assert.equal(await readLocal(box.work, 'user.email'), BACKUP_IDENTITY.email)

    const globalAfter = await runGit(['config', '--global', '--get', 'user.name'], { cwd: box.root })
    assert.equal(globalAfter.code, globalBefore.code, '不许改用户的全局配置')
    assert.equal(globalAfter.stdout, globalBefore.stdout, '全局 user.name 必须一字不动')

    // 幂等：第二次调用不再 init，也不会把 .gitattributes 写坏
    const again = await ensureRepo({ dir: box.work, url: box.url, branch: BRANCH })
    assert.equal(again.initialized, false)
    assert.equal(await readFile(path.join(box.work, '.gitattributes'), 'utf8'), '* -text\n')

    // 已有的本地身份要尊重，不覆盖
    await runGit(['config', '--local', 'user.name', '别人设过的名字'], { cwd: box.work })
    const kept = await ensureRepo({ dir: box.work, url: box.url, branch: BRANCH })
    assert.equal(kept.identity.name, '别人设过的名字')
  } finally {
    await box.cleanup()
  }
})

test('ensureRepo 无远端也能用：本地身份配好了，连全局身份都没有也提交得动', async () => {
  const box = await makeSandbox()
  try {
    const offline = path.join(box.root, 'offline')
    const repo = await ensureRepo({ dir: offline })
    assert.equal(repo.url, null)
    assert.equal(await readLocal(offline, 'core.autocrlf'), 'false')

    // 把"全局身份"藏起来：HOME/USERPROFILE 指到空目录 + 关掉 system 配置。
    // 这样才真的证明：能提交靠的是我们写进 --local 的身份，而不是碰巧机器上配过。
    const emptyHome = path.join(box.root, 'empty-home')
    await mkdir(emptyHome, { recursive: true })
    const hidden = { HOME: emptyHome, USERPROFILE: emptyHome, GIT_CONFIG_NOSYSTEM: '1' }

    // 先自证这个环境确实看不见任何身份：一个没被 ensureRepo 处理过的仓库提交必然失败
    const naive = path.join(box.root, 'naive')
    await runGit(['init', '--quiet', '-b', BRANCH, naive], { cwd: box.root })
    await writeFile(path.join(naive, 'a.txt'), 'x\n')
    await runGit(['add', '-A'], { cwd: naive, env: hidden })
    const failed = await runGit(['commit', '-m', '应该失败'], { cwd: naive, env: hidden })
    assert.notEqual(failed.code, 0, '这个自检本身失效了：环境里还看得见提交身份')

    await writeFile(path.join(offline, 'a.txt'), 'x\n')
    await runGit(['add', '-A'], { cwd: offline, env: hidden })
    const committed = await runGit(['commit', '-m', '离线提交'], { cwd: offline, env: hidden })
    assert.equal(committed.code, 0, committed.stderr)
    assert.equal(await countCommits({ dir: offline, branch: BRANCH }), 1)
  } finally {
    await box.cleanup()
  }
})

test('覆盖式推送：commitRolling 连推两次，远端提交数始终是 1', async () => {
  const box = await makeSandbox()
  try {
    await ensureRepo({ dir: box.work, url: box.url, branch: BRANCH })

    await box.writeJson('manifest.json', { round: 1 })
    const first = await commitRolling({ dir: box.work, branch: BRANCH, message: '第 1 次滚动' })
    assert.equal(first.amended, false, '还没有提交时应当退化成创建第一条提交')
    assert.equal(await remoteCount(box.bare), 1, '第一次提交推送后，远端应当有 1 条提交')
    assert.equal((await showJson(box.bare, BRANCH)).round, 1)

    await box.writeJson('manifest.json', { round: 2 })
    const second = await commitRolling({ dir: box.work, branch: BRANCH, message: '第 2 次滚动' })
    assert.equal(second.amended, true)
    assert.equal(await remoteCount(box.bare), 1, '覆盖式推送绝不能增长远端提交数')
    assert.notEqual(second.commit, first.commit, 'tip 必须真的被改写了')
    assert.equal((await showJson(box.bare, BRANCH)).round, 2, '远端内容应当是新一轮的')

    // 再来一轮，仍然只有 1 条
    await box.writeJson('manifest.json', { round: 3 })
    await commitRolling({ dir: box.work, branch: BRANCH, message: '第 3 次滚动' })
    assert.equal(await remoteCount(box.bare), 1)
  } finally {
    await box.cleanup()
  }
})

test('固化快照：pinSnapshot 让远端 +1，且固化下来的内容在后续覆盖里一直取得到', async () => {
  const box = await makeSandbox()
  try {
    await ensureRepo({ dir: box.work, url: box.url, branch: BRANCH })

    await box.writeJson('manifest.json', { round: 1 })
    await commitRolling({ dir: box.work, branch: BRANCH, message: 'r1' })
    await box.writeJson('manifest.json', { round: 2 })
    await commitRolling({ dir: box.work, branch: BRANCH, message: 'r2' })
    assert.equal(await remoteCount(box.bare), 1)

    // 固化一次：先把滚动 tip **对齐到工作区当前内容**（round 3），这条随即被永久固定，
    // 再在它之上插一条新的滚动 tip。于是："固定的那条"就是眼前这一份，远端 +1。
    await box.writeJson('manifest.json', { round: 3 })
    const pinned = await pinSnapshot({ dir: box.work, branch: BRANCH, message: '固化 1' })
    assert.equal(pinned.created, true)
    assert.equal(pinned.pushed, true)
    assert.equal(await remoteCount(box.bare), 2, '固化一次应当 +1')
    assert.equal((await showJson(box.bare, BRANCH)).round, 3, '顶端是新的滚动 tip')
    assert.equal((await showJson(box.bare, `${BRANCH}~1`)).round, 3, '被固定的那条内容必须是"眼前这一份"')

    // 固化之后继续覆盖式：提交数不增长，且那条固化提交的内容仍然取得到
    await box.writeJson('manifest.json', { round: 4 })
    await commitRolling({ dir: box.work, branch: BRANCH, message: 'r4' })
    assert.equal(await remoteCount(box.bare), 2, '固化之后覆盖式推送仍然不增长')
    assert.equal((await showJson(box.bare, BRANCH)).round, 4)
    assert.equal((await showJson(box.bare, `${BRANCH}~1`)).round, 3, '被固化的内容必须一直在（覆盖式改的是它上面那条）')

    // 再固化一次 → 3 条 = 两个固定提交 + 一个滚动 tip（正是用户描述的形态）
    await box.writeJson('manifest.json', { round: 5 })
    await pinSnapshot({ dir: box.work, branch: BRANCH, message: '固化 2' })
    assert.equal(await remoteCount(box.bare), 3, '再固化一次应当到 3 条')
    assert.equal((await showJson(box.bare, `${BRANCH}~2`)).round, 3, '第一次固化下来的内容仍能取到')

    // 工作区**没有变化**时仍然固化：固化标记的是"位置"，不是"新内容"。
    // 跳过它反而危险——下一条覆盖式推送会 amend 掉刚固定好的提交，快照当场失效。
    const repeat = await pinSnapshot({ dir: box.work, branch: BRANCH, message: '重复固化' })
    assert.equal(repeat.created, true)
    assert.equal(repeat.pushed, true)
    assert.equal(await remoteCount(box.bare), 4, '没有新内容也要 +1（在当前位置插一个新标记）')
    assert.equal((await showJson(box.bare, BRANCH)).round, 5)
    assert.equal((await showJson(box.bare, `${BRANCH}~1`)).round, 5, '被固定的仍是眼前这一份')
  } finally {
    await box.cleanup()
  }
})

test('fetchAndReset：换机视角把远端取回本地（远端赢、字节精确），readRemoteManifest 不动工作区', async () => {
  const box = await makeSandbox()
  try {
    await ensureRepo({ dir: box.work, url: box.url, branch: BRANCH })
    await box.writeJson('manifest.json', { round: 1, sessions: 1 })

    // 行尾是 CRLF 的 jsonl：git 若做换行转换就会把它改坏（坑 1 的真实场景）
    const crlf = Buffer.from('{"type":"session","cwd":"D:\\\\Sandbox"}\r\n{"type":"event"}\r\n', 'utf8')
    const sessionRel = path.join('sessions', 'demo', 'session.v4.jsonl')
    await mkdir(path.dirname(path.join(box.work, sessionRel)), { recursive: true })
    await writeFile(path.join(box.work, sessionRel), crlf)

    const pushed = await pinSnapshot({ dir: box.work, branch: BRANCH, message: '有内容的固化' })
    assert.equal(pushed.created, true)

    // 换一台"机器"：另一个目录，先 ensureRepo 再 fetchAndReset
    const other = path.join(box.root, 'other')
    const restored = await fetchAndReset({ dir: other, url: box.url, branch: BRANCH })
    assert.equal(restored.empty, false)
    assert.equal(restored.commit, pushed.commit)
    assert.equal(JSON.parse(await readFile(path.join(other, 'manifest.json'), 'utf8')).round, 1)
    assert.deepEqual(await readFile(path.join(other, sessionRel)), crlf, 'CRLF 必须字节精确地回来')
    assert.equal(await isClean({ dir: other }), true, '刚对齐完远端应当是干净的')

    // 远端赢：本地被改坏的内容会被 reset --hard 冲掉
    await writeFile(path.join(other, 'manifest.json'), '{"round":999}\n')
    assert.equal(await isClean({ dir: other }), false)
    const again = await fetchAndReset({ dir: other, url: box.url, branch: BRANCH })
    assert.equal(again.commit, pushed.commit)
    assert.equal(JSON.parse(await readFile(path.join(other, 'manifest.json'), 'utf8')).round, 1)

    // readRemoteManifest：先 fetch 再 git show，工作区一个字节都不动
    const before = await readFile(path.join(other, manifestPath))
    const manifest = await readRemoteManifest({ dir: other, branch: BRANCH })
    assert.equal(manifest.round, 1)
    assert.equal(manifest.sessions, 1)
    assert.deepEqual(await readFile(path.join(other, manifestPath)), before)

    // 远端还没有这个分支 → undefined（不是抛异常）
    assert.equal(await readRemoteManifest({ dir: other, branch: 'no-such-branch' }), undefined)

    // 全新的备份仓库：远端分支还不存在时 fetchAndReset 也不报错
    const fresh = await fetchAndReset({ dir: path.join(box.root, 'fresh-empty'), url: box.url, branch: 'unused' })
    assert.deepEqual(fresh, { branch: 'unused', commit: null, empty: true })
  } finally {
    await box.cleanup()
  }
})

test('countCommits / isClean：口径正确（还没有提交时算 0 条）', async () => {
  const box = await makeSandbox()
  try {
    await ensureRepo({ dir: box.work, url: box.url, branch: BRANCH })
    assert.equal(await countCommits({ dir: box.work, branch: BRANCH }), 0)
    assert.equal(await countCommits({ dir: box.bare, branch: BRANCH }), 0)
    // 还没提交的 .gitattributes 是未跟踪文件 → 不算干净（这就是"有东西等着提交"的正常状态）
    assert.equal(await isClean({ dir: box.work }), false)

    await box.writeJson('manifest.json', { round: 1 })
    await commitRolling({ dir: box.work, branch: BRANCH })
    assert.equal(await countCommits({ dir: box.work, branch: BRANCH }), 1)
    assert.equal(await countCommits({ dir: box.bare, branch: BRANCH }), 1)
    assert.equal(await isClean({ dir: box.work }), true)

    await writeFile(path.join(box.work, 'dirty.txt'), 'x\n')
    assert.equal(await isClean({ dir: box.work }), false)
    // 默认分支名兜底：不传 branch 时数 HEAD
    assert.equal(await countCommits({ dir: box.work }), 1)
  } finally {
    await box.cleanup()
  }
})

test('令牌：临时应答脚本用完即删，脚本本体没有令牌，令牌也进不了 .git/config 与 argv', async () => {
  const box = await makeSandbox()
  const token = 'tok-A1b2&c3%d4'
  try {
    await ensureRepo({ dir: box.work, url: box.url, branch: BRANCH })

    // 1) 脚本确实被生成、确实被 git 用上：借 git 的别名把 GIT_ASKPASS 指的文件读出来
    const pathProbe = await runGit(['-c', 'alias.probe=!echo $GIT_ASKPASS', 'probe'], { cwd: box.work, token })
    assert.equal(pathProbe.code, 0, pathProbe.stderr)
    const askpass = pathProbe.stdout.trim()
    assert.ok(askpass.length > 0, 'GIT_ASKPASS 必须指向运行时生成的脚本')
    assert.ok(askpass.endsWith('.cmd') || askpass.endsWith('.sh'), `应答脚本产物不对：${askpass}`)

    const contentProbe = await runGit(['-c', 'alias.probe=!cat "$GIT_ASKPASS"', 'probe'], { cwd: box.work, token })
    assert.equal(contentProbe.code, 0, contentProbe.stderr)
    assert.ok(contentProbe.stdout.includes('DSH_GIT_BACKUP_TOKEN'), '脚本应当从环境变量取令牌')
    assert.ok(!contentProbe.stdout.includes(token), '脚本本体里绝不能出现令牌')

    // 用完即删：脚本本身和它的临时目录都得没了
    assert.equal(await exists(askpass), false, '临时脚本必须在调用结束后删掉')
    assert.equal(await exists(path.dirname(askpass)), false, '临时目录也要删掉')

    // 2) 脚本真的把令牌喂给 git 了：走一条不需要联网的凭据问答路径
    const fill = await runGit(['-c', 'credential.helper=', 'credential', 'fill'], {
      cwd: box.work,
      token,
      input: 'protocol=https\nhost=example.com\n\n',
    })
    assert.equal(fill.code, 0, fill.stderr)
    const lines = fill.stdout.split('\n').map((line) => line.trim())
    assert.ok(lines.includes(`username=${token}`), `应答脚本没把令牌交给 git：${fill.stdout}`)
    assert.ok(lines.includes(`password=${token}`), `应答脚本没把令牌交给 git：${fill.stdout}`)

    // 3) 带令牌真的走一遍推 + 取，令牌不能落进任何一份 .git/config
    await box.writeJson('manifest.json', { round: 1 })
    await commitRolling({ dir: box.work, branch: BRANCH, token, message: '带令牌推一次' })
    const other = path.join(box.root, 'other')
    await fetchAndReset({ dir: other, url: box.url, branch: BRANCH, token })
    assert.equal(await remoteCount(box.bare), 1)

    for (const dir of [box.work, other]) {
      const config = await readFile(path.join(dir, '.git', 'config'), 'utf8')
      assert.ok(!config.includes(token), `${dir}/.git/config 里绝不能出现令牌`)
      assert.ok(config.includes(box.url), '配置里存的应当是原始 URL（不含任何凭据）')
    }

    // 4) 令牌也不许出现在 argv 里：这层保护是真在的（宁可报错也不带出去）
    await assert.rejects(() => runGit(['commit', '-m', token], { cwd: box.work, token }), /令牌不能出现在 git 参数里/)
  } finally {
    await box.cleanup()
  }
})

test('安全检查：拒绝带凭据的 URL、拒绝在别人的仓库里建备份仓库、拒绝可疑分支名', async () => {
  const box = await makeSandbox()
  try {
    await assert.rejects(
      () => ensureRepo({ dir: box.work, url: 'https://someone:secret@example.com/x.git', branch: BRANCH }),
      /不能带用户名\/密码/,
    )
    await assert.rejects(
      () => ensureRepo({ dir: box.work, url: box.url, branch: '--upload-pack=touch /tmp/pwned' }),
      /分支名不合法/,
    )
    await assert.rejects(() => ensureRepo({ dir: path.join(box.root, 'x'), url: '-oops' }), /仓库地址不合法/)

    // 用户的仓库里绝不能被我们 init / commit
    const userRepo = path.join(box.root, 'user-repo')
    await runGit(['init', '--quiet', '-b', BRANCH, userRepo], { cwd: box.root })
    await assert.rejects(
      () => ensureRepo({ dir: path.join(userRepo, 'sub'), url: box.url, branch: BRANCH }),
      /位于另一个 git 仓库内/,
    )
  } finally {
    await box.cleanup()
  }
})
