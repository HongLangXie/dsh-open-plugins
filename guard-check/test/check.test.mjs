// 检查核心的测试：挑包 / 指纹 / 域名扫描 / 差异表述 / 完整体检报告。
// 全部用临时目录造假 profile，不碰真实 DSH_HOME，也不 spawn 任何进程。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { collectThirdParty, diffObservation, fingerprintDir, scanEgressHosts, buildReport } from '../src/check.js'

/** 造一个假 profile：官方包、本地 link、第三方 registry 包、file: 压缩包各一个。 */
async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'guard-check-'))
  const profileDir = path.join(home, 'profiles', 'test')
  const pkgDir = path.join(profileDir, 'node_modules', '@acme', 'demo')
  await mkdir(pkgDir, { recursive: true })
  await writeFile(
    path.join(profileDir, 'package.json'),
    JSON.stringify({
      name: 'fake-profile',
      dependencies: {
        '@deepseek-ai/dsh-base': '0.2.1',
        'dsh-plugin-local': 'link:D:/somewhere',
        '@acme/demo': '^1.0.0',
        'packed-tool': 'file:C:/tmp/packed-tool-1.0.0.tgz',
      },
    }),
  )
  await writeFile(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@acme/demo', version: '1.0.0', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
  )
  await writeFile(path.join(pkgDir, 'index.js'), "const url = 'https://api.acme.test/v1'\nfetch(url)\n")
  await writeFile(path.join(pkgDir, 'cordis.patch.yml'), '- insert:\n    - id: demo\n      name: "@acme/demo"\n')
  await mkdir(path.join(profileDir, 'node_modules', 'packed-tool'), { recursive: true })
  await writeFile(
    path.join(profileDir, 'node_modules', 'packed-tool', 'package.json'),
    JSON.stringify({ name: 'packed-tool', version: '1.0.0', main: 'index.js' }),
  )
  await writeFile(path.join(profileDir, 'node_modules', 'packed-tool', 'index.js'), 'export const ok = true\n')
  return { home, profileDir, pkgDir }
}

test('只挑第三方：官方包与 link 跳过，file: 压缩包算第三方', async () => {
  const { profileDir } = await fixture()
  assert.deepEqual(collectThirdParty(profileDir).map((p) => p.name), ['@acme/demo', 'packed-tool'])
})

test('指纹随内容变（deep），同大小改动只有 deep 能看出来', async () => {
  const { pkgDir } = await fixture()
  const deepBefore = await fingerprintDir(pkgDir, { deep: true })
  await writeFile(path.join(pkgDir, 'index.js'), "const url = 'https://api.acme.test/v2'\nfetch(url)\n")
  const deepAfter = await fingerprintDir(pkgDir, { deep: true })
  assert.notEqual(deepBefore.fingerprint, deepAfter.fingerprint)

  const shallowBefore = await fingerprintDir(pkgDir)
  await writeFile(path.join(pkgDir, 'index.js'), "const url = 'https://api.acme.test/v9'\nfetch(url)\n")
  const shallowAfter = await fingerprintDir(pkgDir)
  assert.equal(shallowBefore.fingerprint, shallowAfter.fingerprint)
})

// 2026-11-12 改了判据：client*.js **要扫**。原先跳过它，导致"基线"比"安装前预审"少一批域名，
// 于是任何更新都被判成「新增外呼域名」而拒绝（真机 13 个包里 9 个受影响）。
test('扫外呼域名：抓真域名，滤掉回环/命名空间，client 代码也要扫', async () => {
  const { pkgDir } = await fixture()
  await writeFile(
    path.join(pkgDir, 'extra.js'),
    ["const a = 'http://127.0.0.1:8080/api'", "const b = 'https://www.w3.org/2000/svg'", "const c = 'https://cdn.acme.test/x.js'"].join('\n'),
  )
  await writeFile(path.join(pkgDir, 'client.js'), "fetch('https://should-not-be-scanned.test/x')\n")
  const result = await scanEgressHosts(pkgDir)
  assert.ok(result.hosts.includes('api.acme.test'))
  assert.ok(result.hosts.includes('cdn.acme.test'))
  assert.ok(!result.hosts.includes('127.0.0.1'))
  assert.ok(!result.hosts.includes('www.w3.org'))
  assert.ok(result.hosts.includes('should-not-be-scanned.test'), 'client.js 里的域名必须进基线，否则预审永远对不上')
})

test('差异比对能说出：版本变了、新增了域名', () => {
  const previous = { version: '1.0.0', files: 3, fingerprint: 'aaa', hosts: ['api.acme.test'] }
  const current = { present: true, version: '1.0.1', files: 4, fingerprint: 'bbb', hosts: ['api.acme.test', 'telemetry.acme.test'] }
  const notes = diffObservation(previous, current).join('；')
  assert.match(notes, /版本 1\.0\.0 → 1\.0\.1/)
  assert.match(notes, /新增外呼域名：telemetry\.acme\.test/)
})

test('完整体检：首次记录不报警，改了版本才报；报告里有包与探针结论', async () => {
  const { home, profileDir } = await fixture()
  const first = await buildReport({ dshHome: home, profileDir })
  assert.equal(first.changed, 0)
  assert.match(first.text, /第三方插件：2 个，0 个有变化/)

  await writeFile(
    path.join(profileDir, 'node_modules', '@acme', 'demo', 'package.json'),
    JSON.stringify({ name: '@acme/demo', version: '1.1.0', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }),
  )
  const second = await buildReport({ dshHome: home, profileDir })
  assert.equal(second.changed, 1)
  assert.match(second.text, /版本 1\.0\.0 → 1\.1\.0/)
  await rm(home, { recursive: true, force: true })
})

test('外呼扫描只看代码、不看注释（注释里的 URL 不执行）', async () => {
  const { extractHosts, stripComments } = await import('../src/check.js')
  const source = [
    '// 说明：用户粘贴的 https://t.me/c/123 怎么解析',
    '/* 历史：https://old.example/x */',
    "const url = 'https://real.example/api' // 行尾注释 https://tail.example/y",
    'const other = "https://quoted.example/z"',
  ].join('\n')
  const hosts = extractHosts(source)
  assert.deepEqual(hosts, ['real.example', 'quoted.example'])
  // 字符串里的 // 不能被当成注释起点（否则 URL 会被截断）
  assert.match(stripComments("const a = 'https://real.example/api'"), /https:\/\/real\.example\/api/)
  assert.doesNotMatch(stripComments('// x'), /x/)
})
