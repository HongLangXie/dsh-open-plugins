/**
 * 「检测」这一层里能离线测的部分：`git ls-remote --heads` 的输出解析。
 *
 * 真去连远端的测试不能进套件（慢、依赖网络、对端会变），所以把解析单独抽出来测。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { listRemoteBranches, parseRemoteBranches } from '../src/branches.js'
import { assertBranchName, isValidBranchName } from '../src/branch-name.js'

test('分支名规则：只放行保守的一组字符（以 - 开头的会被 git 当选项吃掉）', () => {
  for (const good of ['main', 'master', 'office', 'sync/x/1791861053862', 'v1.2', 'a_b-c']) {
    assert.equal(isValidBranchName(good), true, `应当合法：${good}`)
  }
  for (const bad of ['-oops', '有中文', 'has space', 'a..b', 'ends/', '', 'x:y', 'HEAD~1']) {
    assert.equal(isValidBranchName(bad), false, `应当不合法：${bad}`)
  }
  // 空值走 fallback（别的调用点会传默认分支名）
  assert.equal(assertBranchName('', 'main'), 'main')
  assert.throws(() => assertBranchName('-oops', 'main'), /分支名不合法/)
})

test('parseRemoteBranches：把 ls-remote 的输出解析成分支名', () => {
  const out = [
    'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2\trefs/heads/main',
    'ffffffffffffffffffffffffffffffffffffffff\trefs/heads/office',
    '1111111111111111111111111111111111111111\trefs/tags/v1.0.0',
    '',
  ].join('\n')
  assert.deepEqual(parseRemoteBranches(out), ['main', 'office'], '只认 refs/heads，标签不算分支')
})

test('parseRemoteBranches：分支名里有斜杠、重复行、乱七八糟的输入都不出错', () => {
  const out = [
    'aaa\trefs/heads/sync/xhl/1791861053862',
    'bbb\trefs/heads/main',
    'ccc\trefs/heads/main',      // 重复
    'ddd\tHEAD',                 // 不是 heads
    '乱七八糟的一行',
    '',
  ].join('\n')
  assert.deepEqual(parseRemoteBranches(out), ['main', 'sync/xhl/1791861053862'], '带斜杠的分支名要完整保留，重复要去掉')

  assert.deepEqual(parseRemoteBranches(''), [], '空输出 = 没有分支')
  assert.deepEqual(parseRemoteBranches(undefined), [], '没有输出也不能崩')
  assert.deepEqual(parseRemoteBranches('fatal: Authentication failed'), [], 'git 的报错行不会被当成分支')
})
