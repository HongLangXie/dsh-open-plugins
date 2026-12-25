/**
 * git 语义层：把 git 命令封成"可靠 + 令牌不落盘"的 Node 模块。
 *
 * 三条不能改的决策（依据 docs/设计/远程备份插件.md 第二、四、六节）：
 *
 * 1. **远端提交模型 = N 个固化提交 + 1 个滚动 tip 提交**（用户拍板）。
 *    - {@link commitRolling}：`git commit --amend` 改写那条滚动 tip，再强推 → 远端提交数**不增长**。
 *      所以"自动备份"推多少次，远端都只有一条 tip。
 *    - {@link pinSnapshot}：正常 `git commit` 新增一条 → 这条成为新的 tip，上一条永久留下 → 提交数 +1
 *      （**内容没变也要插空提交**（`--allow-empty`），所以它恒 +1 ——"没变化就不固化"是错的，
 *      用户点固化是在标记一个位置，见该函数的说明）。
 *    于是两个快照在远端就是「2 个固化提交 + 1 个滚动提交」。改这里之前先改设计文档。
 *
 * 2. **令牌不落盘、不进 argv、不写 URL**。做法：运行时生成一个**提问应答脚本**交给
 *    `GIT_ASKPASS`，令牌只经环境变量（{@link TOKEN_ENV}）流进这个脚本，`finally` 里连临时目录一起删。
 *    不拼进 URL 是因为 URL 会原样落进 `.git/config`，也会出现在进程列表里（`ps` / 任务管理器都能看见）。
 *
 * 3. **强推用 `--force` 而不是 `--force-with-lease`**。lease 的语义是"只有远端还停在我记的旧值上才准推"，
 *    可我们的滚动模型天生就是要替换远端当前那条 tip —— 上一次 commitRolling 推上去的提交**就是** ref 的当前值，
 *    而我们每次都是先 `fetch`（并且只保证 FETCH_HEAD 是新的，远端跟踪引用随时可能是陈的）。
 *    于是在最正常的场景里，lease 会用"我记的旧值"把自己挡住。既然改之前必须先 fetch，
 *    lease 能提供的保护等于零，只会制造误判，所以这里明确用 `--force`。
 *
 * 零依赖：只用 node: 内置模块，连同目录的 paths.js 都不需要（这一层只管 git，不碰 DSH 目录布局）。
 * `execFile` 直接传参数数组，**不经过 shell** —— 没有引号、通配符、命令注入那一堆问题。
 *
 * **分层**：起子进程、令牌应答脚本、错误渲染与"按退出码判定"的命令原语都在 `./git-exec.js`；
 * 本文件只把那些原语按"备份仓库要做的事"组合起来。对外的导出名一个都没变（`runGit` 与
 * {@link TOKEN_ENV} 由下面 re-export 出来，导入方不用改）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { assertBranchName } from './branch-name.js'
import {
  assertRepo,
  assertUrl,
  defaultMessage,
  fetchBranch,
  getLocalConfig,
  gitError,
  hasStagedChanges,
  headCommit,
  isOwnRepo,
  remoteBranchMissing,
  requireDir,
  runGit,
  setLocalConfig,
  stageAll,
  TOKEN_ENV,
} from './git-exec.js'

export { TOKEN_ENV, runGit }

/** 调用方没给分支名时用它。分支名是插件配置，正常都显式传。 */
export const DEFAULT_BRANCH = 'main'

/**
 * 本插件专用的提交身份（只写 `--local`，绝不碰用户的全局配置）。
 * 全新机器上 `user.name` / `user.email` 往往是空的，没有它 `git commit` 直接失败。
 */
export const BACKUP_IDENTITY = Object.freeze({ name: 'dsh-git-backup', email: 'dsh-git-backup@localhost' })

/** 备份仓库根必须有的属性文件：`* -text` = 一律当二进制、不做行尾转换。 */
const GITATTRIBUTES_FILE = '.gitattributes'
const GITATTRIBUTES_CONTENT = '* -text\n'
const GITATTRIBUTES_RULE = /^\s*\*\s+-text\s*$/m

/** 备份元信息文件名，与第四节"远端仓库布局"一致。 */
const MANIFEST_FILE = 'manifest.json'

/**
 * 确认目录是个可用的备份仓库：目录是仓库、本地身份在、行尾转换关掉、`.gitattributes` 在。
 *
 * 无远端也能用（只做本地那几件事）。**全部只写 `--local`**：用户全局配置一个字都不动。
 *
 * @param {object} options
 * @param {string} options.dir 备份仓库目录（不存在会建）
 * @param {string} [options.url] 远端地址；给了就配到 `origin`（地址里不许带凭据，见第六节）
 * @param {string} [options.branch] 分支名，默认 {@link DEFAULT_BRANCH}
 * @param {string} [options.token] 令牌（本函数用不到网络，只在配置读写时透传）
 * @returns {Promise<{ dir: string, branch: string, url: string|null, initialized: boolean, identity: {name: string, email: string} }>}
 */
export async function ensureRepo({ dir, url, branch, token } = {}) {
  const target = requireDir(dir, 'ensureRepo')
  const branchName = assertBranchName(branch, DEFAULT_BRANCH)
  const remoteUrl = url === undefined || url === null || url === '' ? undefined : assertUrl(url)

  await mkdir(target, { recursive: true })

  let initialized = false
  if (!(await isOwnRepo(target))) {
    const inside = await runGit(['rev-parse', '--absolute-git-dir'], { cwd: target, token })
    if (inside.code === 0) {
      // 目录落在**别人的**仓库里（用户可能把备份目录选进了某个工程）。在这里 commit / push 会写坏
      // 用户自己的仓库，宁可不干也不能乱来。
      throw new Error(
        `ensureRepo: ${target} 位于另一个 git 仓库内（${inside.stdout.trim()}），拒绝把它当备份仓库`,
      )
    }
    const args = ['init', '--quiet', '-b', branchName]
    const init = await runGit(args, { cwd: target, token })
    if (init.code !== 0) throw gitError('初始化 git 仓库失败', args, init)
    initialized = true
  }

  // 坑 1（防换行转换）：备份里全是字节精确的 jsonl.zstd，git 一旦按 autocrlf / eol 改写行尾，
  // 会话文件就损坏了（症状是"恢复后会话读不出来"，极难查）。两道保险：
  //   a. 本地配置 core.autocrlf=false + core.eol=lf；
  //   b. 仓库根写 `.gitattributes` = `* -text`（把一切都当二进制）。
  // 两者缺一不可：配置可能被别的工具改回去，attributes 才是个文件、跟着仓库走。
  await setLocalConfig(target, 'core.autocrlf', 'false', token)
  await setLocalConfig(target, 'core.eol', 'lf', token)
  await ensureGitAttributes(target)

  // 坑 2（提交身份）：全新机器上 user.name / user.email 常常是空的，commit 直接失败。
  // 只写 --local；已有本地身份就尊重它（不去覆盖别人特意设过的东西）。
  const identity = { ...BACKUP_IDENTITY }
  for (const key of ['name', 'email']) {
    const current = await getLocalConfig(target, `user.${key}`, token)
    if (current === undefined) await setLocalConfig(target, `user.${key}`, BACKUP_IDENTITY[key], token)
    else identity[key] = current
  }

  let configuredUrl = null
  if (remoteUrl) {
    const existing = await runGit(['remote', 'get-url', 'origin'], { cwd: target, token })
    const args =
      existing.code === 0 && existing.stdout.trim()
        ? ['remote', 'set-url', 'origin', remoteUrl]
        : ['remote', 'add', 'origin', remoteUrl]
    const out = await runGit(args, { cwd: target, token })
    if (out.code !== 0) throw gitError('配置远端 origin 失败', args, out)
    configuredUrl = remoteUrl
  }
  return { dir: target, branch: branchName, url: configuredUrl, initialized, identity }
}

/**
 * 取远端该分支到工作区，**远端赢**：`fetch` + `reset --hard FETCH_HEAD`。
 *
 * 远端还没有这个分支时不报错（全新的备份仓库就是这种情况），返回 `commit: null, empty: true`，
 * 让调用方去建第一次提交。**不做 `git clean`**：reset --hard 只让"已跟踪的文件"变成远端的版本，
 * 不删除本地多出来的文件（删用户目录里的东西风险太大，要删得调用方自己决定）。
 *
 * @param {object} options
 * @param {string} options.dir 仓库目录
 * @param {string} [options.url] 远端地址（会先 ensureRepo）
 * @param {string} [options.branch]
 * @param {string} [options.token]
 * @returns {Promise<{ branch: string, commit: string|null, empty: boolean }>}
 */
export async function fetchAndReset({ dir, url, branch, token } = {}) {
  const repo = await ensureRepo({ dir, url, branch, token })
  const fetched = await fetchBranch(repo.dir, repo.branch, token)
  if (fetched.code !== 0) {
    if (await remoteBranchMissing(repo.dir, repo.branch, token)) {
      return { branch: repo.branch, commit: null, empty: true }
    }
    throw gitError('取远端失败', ['fetch', 'origin', repo.branch], fetched)
  }

  const args = ['reset', '--hard', 'FETCH_HEAD']
  const reset = await runGit(args, { cwd: repo.dir, token })
  if (reset.code !== 0) throw gitError('把工作区对齐到远端失败', args, reset)

  // `reset --hard` 会用远端的 `.gitattributes` 覆盖我们刚写的那份；远端没这个文件时规则就丢了 ——
  // 而 checkout（也就是"按行尾转换规则写文件"）恰恰发生在 reset 里面，所以必须在这儿再补一次。
  await ensureGitAttributes(repo.dir)

  const head = await runGit(['rev-parse', 'HEAD'], { cwd: repo.dir, token })
  if (head.code !== 0) throw gitError('读取 HEAD 失败', ['rev-parse', 'HEAD'], head)
  return { branch: repo.branch, commit: head.stdout.trim(), empty: false }
}

/**
 * 把工作区当前内容提交为一条**新的固化快照**并推送：远端提交数 +1，上一条永久留下。
 *
 * 调用方必须先 `fetchAndReset`（本函数不联网，也不替调用方决定基线）。
 *
 * **"固化"固定的是"当前位置"，不是"上一份内容"** —— 这是这套滚动 tip 语义的要点：
 *
 *   1. 先把滚动 tip **对齐到工作区当前内容**（`commit --amend`）。于是被永久留在历史里的，
 *      就是用户**眼前这一份**，而不是上一次推送留下的那份（否则固化永远差一拍）。
 *   2. 再在它之上插一条**空提交**作为新的滚动 tip。下一条覆盖式推送 amend 的是它。
 *
 * 第 2 步为什么必须 `--allow-empty`：它的语义是"在这里插一个位置"，不是"有新内容"。
 * 少了这一步，下一次覆盖式推送就会 amend 掉刚刚固定好的那条 —— 快照当场失效。
 * 所以"内容没变"**不是**跳过固化的理由：用户点固化是在标记一个位置。
 *
 * 结果形态：`[固定][固定]…[滚动 tip]`，与设计文档第二节第 1 条一致。
 *
 * @param {object} options
 * @param {string} options.dir 仓库目录
 * @param {string} [options.branch]
 * @param {string} [options.token]
 * @param {string} [options.message] 提交信息
 * @returns {Promise<{ commit: string, created: boolean, pushed: boolean, branch: string }>}
 */
export async function pinSnapshot({ dir, branch, token, message } = {}) {
  const target = requireDir(dir, 'pinSnapshot')
  const branchName = assertBranchName(branch, DEFAULT_BRANCH)
  await assertRepo(target, token)
  await stageAll(target, token)

  const text = message ?? defaultMessage('snapshot')
  const head = await headCommit(target, token)

  if (!head) {
    // 还没有任何提交：没有可以"固定"的历史，这条直接建（它同时是这个新仓库的滚动 tip）
    const created = await runGit(['commit', '--allow-empty', '-m', text], { cwd: target, token })
    if (created.code !== 0) throw gitError('创建初始提交失败', ['commit', '--allow-empty'], created)
  } else {
    // 两步，缺一不可（详见上面的说明）：
    //   ① 把滚动 tip 对齐到当前内容。`--allow-empty` 不能省：当上一条固化留下的空标记提交
    //      就是 tip、而工作区又没变化时，不带这个开关 git 会拒绝（"doing so would make it empty"）。
    const aligned = await runGit(['commit', '--amend', '--no-edit', '--allow-empty'], { cwd: target, token })
    if (aligned.code !== 0) throw gitError('把滚动 tip 对齐到当前内容失败', ['commit', '--amend', '--allow-empty'], aligned)
    //   ② 插一条空提交作为新的滚动 tip —— 下一条覆盖式推送 amend 的是它，快照才不会被改掉。
    const marker = await runGit(['commit', '--allow-empty', '-m', text], { cwd: target, token })
    if (marker.code !== 0) throw gitError('插入新的滚动 tip 失败', ['commit', '--allow-empty'], marker)
  }

  const commit = await headCommit(target, token)
  if (!commit) throw new Error('pinSnapshot: 提交之后读不到 HEAD')
  // **必须强推**：第 ① 步 amend 已经改写了那条滚动 tip，所以对远端而言这次推送是非快进的。
  // 这不是"偷偷改历史"——那条 tip 本来就是随时会被覆盖的，固化只是把它落实成固定提交。
  // 前提与前一条一致：这是**单写者**的备份分支（换机场景，不是协同），远端不会有别人的提交。
  await pushBranch({ dir: target, branch: branchName, token, force: true })
  return { commit, created: true, pushed: true, branch: branchName }
}

/**
 * 把工作区当前内容 **amend 进那条滚动 tip** 再强推：远端提交数不增长。
 *
 * 坑 5：还没有任何提交时 `git commit --amend` 会失败（`fatal: You have nothing to amend.`），
 * 所以这里退化成"创建第一个提交" —— 远端的第一条提交就是这么来的。
 *
 * @param {object} options
 * @param {string} options.dir 仓库目录
 * @param {string} [options.branch]
 * @param {string} [options.token]
 * @param {string} [options.message] 提交信息
 * @returns {Promise<{ commit: string, amended: boolean, branch: string }>}
 */
export async function commitRolling({ dir, branch, token, message } = {}) {
  const target = requireDir(dir, 'commitRolling')
  const branchName = assertBranchName(branch, DEFAULT_BRANCH)
  await assertRepo(target, token)
  await stageAll(target, token)

  const text = message ?? defaultMessage('rolling tip')
  const head = await headCommit(target, token)
  if (head) {
    // --amend 改写 tip：作者与作者时间保留，提交者时间刷新，于是得到一条新提交，
    // 而远端那条被替换掉 —— 提交数不变（配合下面的 --force）。
    const args = ['commit', '--amend', '-m', text]
    const out = await runGit(args, { cwd: target, token })
    if (out.code !== 0) throw gitError('改写滚动提交失败', args, out)
  } else {
    if (!(await hasStagedChanges(target, token))) {
      throw new Error('commitRolling: 仓库里还没有任何提交，工作区也是空的，无法创建第一条提交')
    }
    const args = ['commit', '-m', text]
    const out = await runGit(args, { cwd: target, token })
    if (out.code !== 0) throw gitError('创建第一条提交失败', args, out)
  }

  const commit = await headCommit(target, token)
  if (!commit) throw new Error('commitRolling: 提交之后读不到 HEAD')
  // 强推：见文件头第 3 条，为什么是 --force 而不是 --force-with-lease。
  await pushBranch({ dir: target, branch: branchName, token, force: true })
  return { commit, amended: Boolean(head), branch: branchName }
}

/**
 * 读远端分支上的 `manifest.json`，**不动工作区**。
 *
 * 先 `fetch` 再 `git show <ref>:manifest.json`：fetch 只写 `.git` 里的引用与 FETCH_HEAD，
 * 工作区一个文件都不碰；先 fetch 才能保证读到的是**远端现在**的内容，而不是本地陈掉的副本。
 *
 * @param {object} options
 * @param {string} options.dir 仓库目录
 * @param {string} [options.branch]
 * @param {string} [options.token]
 * @returns {Promise<object|undefined>} 远端分支上没有这个文件（或分支还不存在）时返回 undefined
 */
export async function readRemoteManifest({ dir, branch, token } = {}) {
  const target = requireDir(dir, 'readRemoteManifest')
  const branchName = assertBranchName(branch, DEFAULT_BRANCH)
  await assertRepo(target, token)

  const fetched = await fetchBranch(target, branchName, token)
  if (fetched.code !== 0) {
    if (await remoteBranchMissing(target, branchName, token)) return undefined
    throw gitError('取远端失败', ['fetch', 'origin', branchName], fetched)
  }

  const args = ['show', `FETCH_HEAD:${MANIFEST_FILE}`]
  const shown = await runGit(args, { cwd: target, token })
  // 分支已经确认存在，这里再失败基本只有一种解释：这个分支上没有 manifest.json。
  if (shown.code !== 0) return undefined
  try {
    return JSON.parse(shown.stdout)
  } catch (error) {
    throw new Error(`readRemoteManifest: 远端 ${MANIFEST_FILE} 不是合法 JSON：${error.message}`)
  }
}

/**
 * 把当前 HEAD 推到远端分支。一般由 {@link pinSnapshot} / {@link commitRolling} 调用，
 * 单独导出是为了给"只想推一次"的调用方留个口子（设计文档第五节里也列了这个导出）。
 *
 * @param {object} options
 * @param {string} options.dir
 * @param {string} [options.branch]
 * @param {string} [options.token]
 * @param {boolean} [options.force] 是否强推（**只有改写历史时才用**，见文件头第 3 条）
 * @param {string} [options.remote] 远端名，默认 origin
 * @returns {Promise<{ branch: string, remote: string, forced: boolean }>}
 */
export async function pushBranch({ dir, branch, token, force = false, remote = 'origin' } = {}) {
  const target = requireDir(dir, 'pushBranch')
  const branchName = assertBranchName(branch, DEFAULT_BRANCH)
  const args = ['push']
  if (force) args.push('--force')
  args.push(remote, `HEAD:refs/heads/${branchName}`)
  const out = await runGit(args, { cwd: target, token })
  if (out.code !== 0) throw gitError('推送失败', args, out)
  return { branch: branchName, remote, forced: Boolean(force) }
}

/**
 * 某个分支上的提交数（状态显示与测试用）。
 * 分支不存在、或者仓库还没有任何提交，都算 0 条 —— 空仓库是正常状态，不该报错。
 *
 * @param {object} options
 * @param {string} options.dir 仓库目录（裸仓库也行，裸仓库里数出来的正是"远端真实条数"）
 * @param {string} [options.branch]
 * @returns {Promise<number>}
 */
export async function countCommits({ dir, branch } = {}) {
  const target = requireDir(dir, 'countCommits')
  const ref = branch === undefined || branch === null || branch === '' ? 'HEAD' : `refs/heads/${assertBranchName(branch, DEFAULT_BRANCH)}`
  const out = await runGit(['rev-list', '--count', ref], { cwd: target })
  if (out.code !== 0) return 0
  const count = Number(out.stdout.trim())
  return Number.isFinite(count) ? count : 0
}

/**
 * 工作区是否干净（含未跟踪文件）。不是仓库、或者 git 本身出错，都返回 false。
 *
 * @param {object} options
 * @param {string} options.dir
 * @returns {Promise<boolean>}
 */
export async function isClean({ dir } = {}) {
  const target = requireDir(dir, 'isClean')
  const out = await runGit(['status', '--porcelain'], { cwd: target })
  return out.code === 0 && out.stdout.trim() === ''
}

// 注：公开仓库守卫（probeRepoVisibility / guardPushTarget / isLocalTarget）在 `repo-guard.js`——
// 它是内聚的一件事（"这个远端谁能读"），而且真去连公开仓库的测试不能进套件，所以单独一层配离线测试。

// ---------------------------------------------------------------------------
// 下面都是内部小工具
// ---------------------------------------------------------------------------

/** 备份仓库根必须有 `* -text`。已存在的文件只补规则、不删别的规则（万一远端还带了别的）。 */
async function ensureGitAttributes(dir) {
  const file = path.join(dir, GITATTRIBUTES_FILE)
  let existing
  try {
    existing = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (existing === undefined) {
    // 只有十几字节、而且写在任何 git 操作之前，所以直接写；不做"临时文件 + 改名"，
    // 免得进程被杀时在备份仓库里留下一个会被 `git add -A` 收进去的 .tmp 垃圾。
    await writeFile(file, GITATTRIBUTES_CONTENT)
    return
  }
  if (GITATTRIBUTES_RULE.test(existing)) return
  const head = existing.endsWith('\n') ? existing : `${existing}\n`
  await writeFile(file, `${head}${GITATTRIBUTES_CONTENT}`)
}
