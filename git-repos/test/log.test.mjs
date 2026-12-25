import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// 宿主可能注入"半套" GIT_CONFIG_*（有 COUNT/VALUE、没有 KEY），那会让任何 git 命令直接失败。
import { sanitizeGitEnv } from '../src/git-env.js'

import { logOf } from '../src/gitops.js'

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', env: sanitizeGitEnv() })
    return true
  } catch {
    return false
  }
}

/** Windows 上临时目录可能刚写完还被占用，rm 会抛 EPERM；重试几次再放弃。 */
async function rmWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  // 最后一次仍失败就吞掉：清理失败不该让用例红（临时目录由系统回收）
}

function repoWith(t, commits) {
  const root = mkdtempSync(join(tmpdir(), 'git-repos-log-'))
  t.after(() => rmWithRetry(root))
  execFileSync('git', ['init', '-q'], { cwd: root, env: sanitizeGitEnv() })
  const run = (args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore', env: sanitizeGitEnv() })
  for (const [subject, body] of commits) {
    writeFileSync(join(root, 'a.txt'), subject + '\n')
    run(['add', 'a.txt'])
    run(body ? ['commit', '-m', subject, '-m', body] : ['commit', '-m', subject])
  }
  return root
}

test('log splits subject and body, and a multi-line body does not corrupt later records', async (t) => {
  if (!gitAvailable()) return t.skip('git is not installed')
  const root = repoWith(t, [
    ['feat: 第一行标题', '第二段正文\n第三行正文'],
    ['fix: 第二个提交', null],
  ])

  const out = await logOf(root, 10)
  assert.equal(out.ok, true)
  assert.equal(out.commits.length, 2, 'the NUL framing must keep both commits apart')
  assert.equal(out.commits[0].subject, 'fix: 第二个提交')
  assert.equal(out.commits[0].body, '')
  assert.equal(out.commits[1].subject, 'feat: 第一行标题')
  assert.match(out.commits[1].body, /第二段正文/)
  assert.match(out.commits[1].body, /第三行正文/)
  for (const commit of out.commits) {
    assert.match(commit.hash, /^[0-9a-f]{7,40}$/)
    assert.equal(typeof commit.author, 'string')
    assert.ok(commit.date.length >= 8)
  }
})

test('log on a repository without commits is an empty list, not an error', async (t) => {
  if (!gitAvailable()) return t.skip('git is not installed')
  const root = mkdtempSync(join(tmpdir(), 'git-repos-log-empty-'))
  t.after(() => rmWithRetry(root))
  mkdirSync(join(root, '.git'), { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: root, env: sanitizeGitEnv() })

  const out = await logOf(root, 10)
  assert.equal(out.ok, true)
  assert.deepEqual(out.commits, [])
})
