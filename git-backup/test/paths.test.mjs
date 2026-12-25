/**
 * paths.js 的测试。
 *
 * 重点不是覆盖率，而是**把三个复刻算法钉死**：projectKey、encodeSegment、
 * generationLogFilename。它们一旦和 DSH 的实现不一致，症状是"会话写到另一个目录去了"——
 * 插件这边一切正常，DSH 那边就是看不见，很难查。所以这里的期望值是**照本机实测数据写的**。
 *
 * 跑法：node --test plugins/git-backup/test/
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  compress,
  decodeSegment,
  decompress,
  encodeSegment,
  generationLogFilename,
  parseGenerationLogFilename,
  projectKey,
  readSessionHeader,
  rewriteSessionCwd,
  sessionDir,
  writeJsonAtomic,
  readJson,
  isInside,
  listSessions,
  sha256,
} from '../src/paths.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'git-backup-test-'))

test('projectKey 复刻官方规则：实测的两个桶名必须一模一样', () => {
  // 这两条期望值来自本机 C:\Users\<user>\.dsh\sessions 下真实存在的目录名
  assert.equal(projectKey('D:\\DeepSeekHarness'), '--D-DeepSeekHarness--')
  assert.equal(projectKey('D:\\DeepSeekHarness-plug-in'), '--D-DeepSeekHarness-plug-in--')
})

test('projectKey 的边界：连续分隔符折叠、首尾包 --、空路径报错', () => {
  assert.equal(projectKey('/home/xr/proj'), '--home-xr-proj--')
  // 'C:' 与 '\' 是连续分隔符 → 只出一个 '-'，但它是开头，被掐掉后剩 'C-'，两端仍包 --
  assert.equal(projectKey('C:\\'), '--C---')
  assert.equal(projectKey('////'), '--root--')
  assert.throws(() => projectKey(''), /不能为空/)
})

test('encodeSegment 复刻官方规则：安全字符原样，其余 ~XXXX，. 与 .. 特判', () => {
  assert.equal(encodeSegment('session-0181888e-59af-4771-9d79-0980df5fdc02'), 'session-0181888e-59af-4771-9d79-0980df5fdc02')
  assert.equal(encodeSegment('.'), '~002E')
  assert.equal(encodeSegment('..'), '~002E~002E')
  assert.equal(encodeSegment('a/b'), 'a~002Fb')
  assert.equal(encodeSegment('a\\b'), 'a~005Cb')
  assert.equal(encodeSegment('~'), '~007E')
  assert.equal(encodeSegment('中'), '~4E2D')
  assert.throws(() => encodeSegment(''), /不能编码空字符串/)
})

test('decodeSegment 是 encodeSegment 的逆运算', () => {
  for (const raw of ['session-abc', 'a/b', 'a\\b', '~x', '中文名', 'a b', '..', '.']) {
    assert.equal(decodeSegment(encodeSegment(raw)), raw, `往返失败: ${raw}`)
  }
})

test('generationLogFilename：版本 0 保留原名，之后带小写 vN', () => {
  assert.equal(generationLogFilename(0, 'zstd'), 'session.jsonl.zstd')
  assert.equal(generationLogFilename(4, 'zstd'), 'session.v4.jsonl.zstd')
  assert.equal(generationLogFilename(0, 'none'), 'session.jsonl')
  assert.equal(generationLogFilename(4, 'none'), 'session.v4.jsonl')
})

test('parseGenerationLogFilename：前导零与 v0 都不算合法世代', () => {
  assert.equal(parseGenerationLogFilename('session.jsonl.zstd', 'zstd'), 0)
  assert.equal(parseGenerationLogFilename('session.v4.jsonl.zstd', 'zstd'), 4)
  assert.equal(parseGenerationLogFilename('session.v04.jsonl.zstd', 'zstd'), undefined)
  assert.equal(parseGenerationLogFilename('session.v0.jsonl.zstd', 'zstd'), undefined)
  assert.equal(parseGenerationLogFilename('session.jsonl', 'zstd'), undefined)
  assert.equal(parseGenerationLogFilename('随便.jsonl.zstd', 'zstd'), undefined)
})

test('sessionDir = <root>/<projectKey(cwd)>/<encodeSegment(id)>', () => {
  const root = path.join('X:', 'sessions')
  const dir = sessionDir(root, 'D:\\DeepSeekHarness', 'session-abc')
  assert.equal(dir, path.join(root, '--D-DeepSeekHarness--', 'session-abc'))
})

test('zstd 往返：压缩再解压内容不变（Node 内置实现）', () => {
  const text = JSON.stringify({ type: 'session', cwd: 'D:\\X' }) + '\n{"a":1}\n'
  const buffer = Buffer.from(text, 'utf8')
  assert.equal(decompress(compress(buffer, 'zstd'), 'zstd').toString('utf8'), text)
  // 明文路径不压缩，原样返回
  assert.equal(decompress(compress(buffer, 'none'), 'none').toString('utf8'), text)
})

test('rewriteSessionCwd 只改 header 的 cwd，事件行一字节不动', async () => {
  const dir = await makeTmp()
  try {
    const header = {
      type: 'session',
      version: 4,
      id: 'session-test-0001',
      createdAt: 1786702981124,
      cwd: 'D:\\Old',
      isSeeded: false,
      delegationDepth: 0,
      agentPreset: 'standard',
    }
    // 故意放一行带未知字段的事件，验证"不认识也要原样保留"
    const eventLine = '{"type":"event","seq":1,"futureField":{"nested":[1,2,3]},"text":"带 中文 与 \\\\ 反斜杠"}'
    const original = `${JSON.stringify(header)}\n${eventLine}\n`
    const file = path.join(dir, 'session.v4.jsonl.zstd')
    await writeFile(file, compress(Buffer.from(original, 'utf8'), 'zstd'))

    const before = readSessionHeader(file)
    assert.equal(before.header.cwd, 'D:\\Old')
    assert.equal(before.version, 4)

    const result = await rewriteSessionCwd(file, 'D:\\New')
    assert.equal(result.changed, true)

    const after = readSessionHeader(file)
    assert.equal(after.header.cwd, 'D:\\New')
    assert.equal(after.header.id, 'session-test-0001', 'header 的其他字段必须保持不变')

    const text = decompress(await readFile(file), 'zstd').toString('utf8')
    const lines = text.split('\n')
    assert.equal(lines[0], JSON.stringify({ ...header, cwd: 'D:\\New' }))
    assert.equal(lines[1], eventLine, '事件行必须一字节不动')
    assert.equal(lines[2], '')

    // cwd 相同则不写
    assert.equal((await rewriteSessionCwd(file, 'D:\\New')).changed, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('listSessions 从真实结构的沙箱里读出会话（cwd 以 header 为准）', async () => {
  const home = await makeTmp()
  try {
    const cwd = 'D:\\Sandbox\\proj'
    const id = 'session-11111111-2222-3333-4444-555555555555'
    const dir = sessionDir(path.join(home, 'sessions'), cwd, id)
    const { mkdir } = await import('node:fs/promises')
    await mkdir(dir, { recursive: true })
    const header = { type: 'session', version: 4, id, createdAt: 1, cwd, isSeeded: false, delegationDepth: 0 }
    await writeFile(path.join(dir, 'session.v4.jsonl.zstd'), compress(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'), 'zstd'))
    // 目录名故意写错，验证我们不会信目录名
    const wrongDir = path.join(path.join(home, 'sessions'), projectKey(cwd), 'wrong-name')
    await mkdir(wrongDir, { recursive: true })
    await writeFile(path.join(wrongDir, 'session.v4.jsonl.zstd'), compress(Buffer.from(`${JSON.stringify({ ...header, id: 'session-real-id' })}\n`, 'utf8'), 'zstd'))

    const sessions = await listSessions(home)
    assert.equal(sessions.length, 2)
    const found = sessions.find((s) => s.dir === dir)
    assert.ok(found)
    assert.equal(found.id, id)
    assert.equal(found.cwd, cwd)
    const wrong = sessions.find((s) => s.dir === wrongDir)
    assert.equal(wrong.id, 'session-real-id', 'id 必须来自 header，不是目录名')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('空目录不报错（DSH_HOME 里还没有 sessions 是正常情况）', async () => {
  const home = await makeTmp()
  try {
    assert.deepEqual(await listSessions(home), [])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('readJson / writeJsonAtomic：不存在返回 undefined，写入可读回', async () => {
  const dir = await makeTmp()
  try {
    const file = path.join(dir, 'nested', 'x.json')
    assert.equal(await readJson(file), undefined)
    await writeJsonAtomic(file, { a: 1, 中文: 'yes' })
    assert.deepEqual(await readJson(file), { a: 1, 中文: 'yes' })
    // 原子写不应留下临时文件
    const { readdir } = await import('node:fs/promises')
    assert.deepEqual(await readdir(path.dirname(file)), ['x.json'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('isInside 拦住目录穿越（备份树是外部输入）', () => {
  const root = path.resolve('C:\\base')
  assert.equal(isInside(root, path.join(root, 'a', 'b')), true)
  assert.equal(isInside(root, root), true)
  assert.equal(isInside(root, path.resolve('C:\\base\\..\\evil')), false)
  assert.equal(isInside(root, path.resolve('C:\\other')), false)
})

test('sha256 稳定', () => {
  assert.equal(sha256(Buffer.from('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})
