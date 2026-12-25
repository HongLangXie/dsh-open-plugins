/**
 * 公开仓库守卫的测试。
 *
 * 为什么这道守卫是必需的：这份备份里**有会话正文**（用户的对话原文）。用户很可能只是
 * "随手填了个仓库地址"，而一个匿名可读的仓库就等于把这些对话公开。
 *
 * 全部用注入的假 runner 测——**真去连一个公开仓库的测试不能进测试套件**（慢、依赖网络、
 * 还会因为对端变化而飘）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { guardPushTarget, isLocalTarget, probeRepoVisibility } from '../src/repo-guard.js'

/** 记录调用的假 runner。 */
function fakeRun(result, calls = []) {
  return async (args, options) => {
    calls.push({ args, options })
    if (result instanceof Error) throw result
    return result
  }
}

test('isLocalTarget：本地路径都要认出来（守卫要跳过它们）', () => {
  for (const url of [
    'file:///C:/tmp/x.git',
    'file:///home/x/backup.git',
    'D:\\backups\\dsh.git',
    'd:/backups/dsh.git',
    '/home/x/backup.git',
    '\\\\server\\share\\x.git',
  ]) {
    assert.equal(isLocalTarget(url), true, `应认成本地路径: ${url}`)
  }
  for (const url of [
    'https://gitee.com/u/r.git',
    'git@github.com:u/r.git',
    'ssh://git@host/u/r.git',
    '',
  ]) {
    assert.equal(isLocalTarget(url), false, `不该认成本地路径: ${url}`)
  }
})

test('probeRepoVisibility：本地路径直接跳过，连 git 都不跑', async () => {
  const calls = []
  const result = await probeRepoVisibility({ url: 'file:///C:/tmp/x.git', run: fakeRun({ code: 0 }, calls) })
  assert.equal(result.verdict, 'local')
  assert.equal(calls.length, 0, '本地路径不该去联网探测')
})

test('probeRepoVisibility：**探测必须是真匿名**（清掉凭据助手 + 禁掉交互）', async () => {
  const calls = []
  await probeRepoVisibility({ url: 'https://gitee.com/u/r.git', run: fakeRun({ code: 0, stdout: '', stderr: '' }, calls) })
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.deepEqual(call.args.slice(0, 2), ['-c', 'credential.helper='], '必须显式清掉凭据助手，否则本机缓存过的凭据会把私有仓库测成公开')
  assert.ok(call.args.includes('ls-remote'), '用 ls-remote 探测')
  assert.equal(call.args.at(-1), 'https://gitee.com/u/r.git')
  assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0', '不许交互提问')
  assert.equal(call.options.token, undefined, '不许带 token')
})

test('probeRepoVisibility：三种结论都要分清', async () => {
  const publicResult = await probeRepoVisibility({ url: 'https://gitee.com/u/pub.git', run: fakeRun({ code: 0, stdout: 'abc\trefs/heads/main', stderr: '' }) })
  assert.equal(publicResult.verdict, 'public')

  for (const stderr of [
    'fatal: Authentication failed for ...',
    "fatal: could not read Username for 'https://gitee.com': terminal prompts disabled",
    'remote: Access denied',
    'fatal: repository not found',
  ]) {
    const result = await probeRepoVisibility({ url: 'https://gitee.com/u/priv.git', run: fakeRun({ code: 128, stdout: '', stderr }) })
    assert.equal(result.verdict, 'private', `应判定为私有: ${stderr}`)
  }

  const unknown = await probeRepoVisibility({ url: 'https://example.invalid/x.git', run: fakeRun({ code: 128, stdout: '', stderr: 'Could not resolve host' }) })
  assert.equal(unknown.verdict, 'unknown', '网络错不能当成"私有"——那会让守卫在某天静默失效')
  assert.match(unknown.detail, /Could not resolve host/)

  const threw = await probeRepoVisibility({ url: 'https://x/y.git', run: fakeRun(new Error('spawn failed')) })
  assert.equal(threw.verdict, 'unknown')
  assert.match(threw.detail, /spawn failed/)
})

test('guardPushTarget：公开仓库一律拒推——没有放行开关，怎么配都拒', () => {
  const publicVisibility = { verdict: 'public', detail: '不带任何凭据就能列出它的分支' }
  // 契约：公开仓库**一律拒推**（设置里那个 `allowPublicRepo` 已经彻底删掉了）。
  // 所以这里把"什么都不配"和"配了旧字段"都摆上来：落到哪一边都必须是被拦下。
  for (const settings of [undefined, {}, { allowPublicRepo: false }, { allowPublicRepo: true }]) {
    const refused = guardPushTarget({ settings, visibility: publicVisibility })
    assert.equal(refused.ok, false, `settings=${JSON.stringify(settings)} 也必须拒推`)
    assert.equal(refused.code, 'public-repo')
    assert.match(refused.message, /会话正文/, '必须点明危险来自会话正文')
    assert.match(refused.message, /公开/)
  }

  // 旧设置文件里残留的 `allowPublicRepo: true` 不许复活成权限（这个字段已经不在契约里了），
  // 报错里也不许再叫用户去打开一个已经不存在的开关。
  const stale = guardPushTarget({ settings: { allowPublicRepo: true }, visibility: publicVisibility })
  assert.equal(stale.ok, false, '盘上残留的旧字段不能当放行凭证')
  assert.doesNotMatch(stale.message, /allowPublicRepo/, '这个开关已经删了，报错里不许再出现它')
  assert.doesNotMatch(stale.message, /放行|打开/, '不许给出一个"打开某个开关"的出路')
})

test('guardPushTarget：只有 private / local 放行；"不确定"也拒推（不能当成私有）', () => {
  // 放行集合只有两档：本地路径（不涉及公开暴露）与判定为私有。
  for (const verdict of ['private', 'local']) {
    const result = guardPushTarget({ settings: {}, visibility: { verdict, detail: 'x' } })
    assert.equal(result.ok, true, `${verdict} 不该被拦`)
    assert.equal(result.warning, undefined, `${verdict} 不该有警告`)
  }

  // "无法判定"必须落在**拒推**那一侧：判不出是不是私有，就不能当私有。
  // 这条是守卫唯一不能松的地方——探测失败时静默放行，等于这道守卫某天自己消失了。
  for (const visibility of [
    { verdict: 'unknown', detail: 'Could not resolve host' },
    undefined,                       // 探测被跳过
  ]) {
    const result = guardPushTarget({ settings: {}, visibility })
    assert.equal(result.ok, false, '判不出是否私有时必须拒推')
    // code 只钉"给了调用方一个可区分的值"：public 与 unknown 是不同情形，具体叫什么由 src 定。
    assert.equal(typeof result.code, 'string', '拒绝必须带一个 code 给调用方区分')
    assert.ok(result.code.length > 0, 'code 不许是空串')
    assert.match(result.message, /私有/, '要说清拒绝的理由与"是不是私有"有关')
    assert.match(result.message, /无法判定|不确定/, '要说清是"判不出来"，不是"确认公开"')
    assert.doesNotMatch(result.message, /allowPublicRepo/, '这个放行开关已经删了')
  }
})
