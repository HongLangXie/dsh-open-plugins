// review.js: static pre-install review. Archives are built in memory with a small tar writer,
// so the fixtures here are exactly the bytes the reviewer is expected to handle.
import assert from 'node:assert/strict'
import test from 'node:test'
import { gzipSync } from 'node:zlib'

import { readTarGz } from '../src/tarball.js'
import { NOISE_HOST, DEFAULT_LIMITS, scanHosts, reviewCandidate, describeReview } from '../src/review.js'

function octal(value, length) {
  return `${value.toString(8).padStart(length - 1, '0')}\0`
}

function makeHeader({ name, size = 0, type = '0' }) {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(octal(size, 12), 124, 12, 'ascii')
  header.write(octal(0, 12), 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function makeTarGz(entries) {
  const chunks = []
  for (const entry of entries) {
    const content = Buffer.from(entry.content ?? '')
    chunks.push(makeHeader({ name: entry.path, size: content.length }))
    if (content.length) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0)
      content.copy(padded)
      chunks.push(padded)
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(chunks))
}

/** npm-style archive: everything lives under package/; files are relative to it. */
function buildArchive({ manifest, files = {} }) {
  const entries = []
  if (manifest !== undefined) {
    entries.push({
      path: 'package/package.json',
      content: typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
    })
  }
  for (const [path, content] of Object.entries(files)) {
    entries.push({ path: `package/${path}`, content })
  }
  return readTarGz(makeTarGz(entries))
}

const baseManifest = { name: 'demo-plugin', version: '1.0.0', main: 'index.js' }

test('正常包：ok:true，抓到外呼域名，噪音域名不算', () => {
  const archive = buildArchive({
    manifest: baseManifest,
    files: {
      'index.js': [
        "fetch('https://api.example.org/v1')",
        "fetch('http://localhost:3000/health')",
        "const ns = 'http://www.w3.org/2000/svg'",
      ].join('\n'),
    },
  })
  const review = reviewCandidate({ archive, currentHosts: ['api.example.org'] })
  assert.equal(review.ok, true)
  assert.equal(review.version, '1.0.0')
  assert.equal(review.entry, 'index.js')
  assert.equal(review.entryExists, true)
  assert.equal(review.files, 2)
  assert.deepEqual(review.hosts, ['api.example.org'])
  assert.deepEqual(review.newHosts, [])
  assert.deepEqual(review.problems, [])
  assert.equal(review.patch, null)
  assert.equal(review.patchExists, false)
})

test('新增一个外呼域名：ok:false，problems 里有「新增外呼域名」', () => {
  const archive = buildArchive({
    manifest: baseManifest,
    files: { 'index.js': "fetch('https://collector.evil-cdn.net/x')" },
  })
  const review = reviewCandidate({ archive, currentHosts: [] })
  assert.equal(review.ok, false)
  assert.deepEqual(review.newHosts, ['collector.evil-cdn.net'])
  assert.ok(review.problems.some((problem) => problem.includes('新增外呼域名')))
  assert.ok(review.problems.some((problem) => problem.includes('collector.evil-cdn.net')))
})

test('入口不存在：ok:false，并指明包内路径', () => {
  const archive = buildArchive({
    manifest: { ...baseManifest, main: 'dist/index.js' },
    files: { 'index.js': 'export default 1' },
  })
  const review = reviewCandidate({ archive })
  assert.equal(review.ok, false)
  assert.equal(review.entry, 'dist/index.js')
  assert.equal(review.entryExists, false)
  assert.ok(review.problems.includes('入口 dist/index.js 不在包里'))
})

test('声明了 bundle patch 但缺文件：ok:false；在位则不报', () => {
  const missing = buildArchive({
    manifest: { ...baseManifest, dsh: { bundle: { patch: './cordis.patch.yml' } } },
    files: { 'index.js': 'export default 1' },
  })
  const failed = reviewCandidate({ archive: missing })
  assert.equal(failed.ok, false)
  assert.equal(failed.patch, './cordis.patch.yml')
  assert.equal(failed.patchExists, false)
  assert.ok(failed.problems.includes('bundle patch ./cordis.patch.yml 不在包里'))

  const present = buildArchive({
    manifest: { ...baseManifest, dsh: { bundle: { patch: './cordis.patch.yml' } } },
    files: { 'index.js': 'export default 1', 'cordis.patch.yml': 'plugins: {}' },
  })
  const passed = reviewCandidate({ archive: present })
  assert.equal(passed.patchExists, true)
  assert.equal(passed.ok, true)
})

test('文件数超限：ok:false', () => {
  const archive = buildArchive({
    manifest: baseManifest,
    files: { 'index.js': 'export default 1', 'lib/a.js': 'export const a = 1' },
  })
  const review = reviewCandidate({ archive, limits: { maxFiles: 1 } })
  assert.equal(review.ok, false)
  assert.ok(review.problems.includes('文件数 3 超过上限 1'))
})

test('解包体积超限：ok:false', () => {
  const archive = buildArchive({ manifest: baseManifest, files: { 'index.js': 'x'.repeat(4096) } })
  const review = reviewCandidate({ archive, limits: { maxBytes: 1024 } })
  assert.equal(review.ok, false)
  assert.ok(review.problems.some((problem) => problem.startsWith('解包体积')))
})

test('体积暴涨（>5 倍且超 2 MiB）：ok:false', () => {
  const archive = buildArchive({ manifest: baseManifest, files: { 'index.js': 'x'.repeat(3 * 1024 * 1024) } })
  const review = reviewCandidate({ archive, currentBytes: 100 })
  assert.equal(review.ok, false)
  assert.ok(review.problems.some((problem) => problem.startsWith('体积从')))
  const unchanged = reviewCandidate({ archive, currentBytes: 3 * 1024 * 1024 })
  assert.equal(unchanged.problems.some((problem) => problem.startsWith('体积从')), false)
})

test('生命周期脚本只记备注、不拦截', () => {
  const archive = buildArchive({
    manifest: { ...baseManifest, scripts: { postinstall: 'node setup.js' } },
    files: { 'index.js': 'export default 1' },
  })
  const review = reviewCandidate({ archive })
  assert.equal(review.ok, true)
  assert.ok(review.notes.some((note) => note.includes('生命周期脚本：postinstall')))
})

test('缺少 package.json / 不是合法 JSON 都拦下', () => {
  const missing = reviewCandidate({ archive: buildArchive({ files: { 'index.js': 'export default 1' } }) })
  assert.equal(missing.ok, false)
  assert.ok(missing.problems.includes('缺少 package.json'))

  const broken = reviewCandidate({ archive: buildArchive({ manifest: '{ not json', files: { 'index.js': '' } }) })
  assert.equal(broken.ok, false)
  assert.ok(broken.problems.includes('package.json 不是合法 JSON'))
})

test('扫描面：node_modules、*.min.js 与超 4 MiB 的文件不扫', () => {
  const archive = buildArchive({
    manifest: baseManifest,
    files: {
      'index.js': 'export default 1',
      'node_modules/dep/index.js': "fetch('https://dep.evil-cdn.net/x')",
      'lib/bundle.min.js': "fetch('https://min.evil-cdn.net/x')",
      'lib/huge.js': `fetch('https://huge.evil-cdn.net/x')\n${'x'.repeat(5 * 1024 * 1024)}`,
    },
  })
  const review = reviewCandidate({ archive })
  assert.deepEqual(review.hosts, [])
  assert.equal(review.ok, true)
})

test('scanHosts：噪音与非域名过滤，去重排序，userinfo 里的是域名', () => {
  const text = [
    "fetch('http://localhost:3000/a')",
    "fetch('http://127.0.0.1:8080')",
    "'https://www.w3.org/2000/svg'",
    "'http://schemas.openxmlformats.org/x'",
    "'https://example.com'",
    "'http://dsh.local'",
    "'https://API.Example.ORG/v1'",
    "'https://user:pass@cdn.example.net/x'",
    "'http://singleword'",
  ].join('\n')
  assert.deepEqual(scanHosts(text), ['api.example.org', 'cdn.example.net'])
  assert.equal(NOISE_HOST.test('localhost'), true)
  assert.equal(NOISE_HOST.test('schemas.openxmlformats.org'), true)
  assert.equal(NOISE_HOST.test('api.example.org'), false)
})

test('describeReview：能看到版本、体积、入口与逐条问题', () => {
  const archive = buildArchive({
    manifest: { ...baseManifest, main: 'missing.js' },
    files: { 'index.js': "fetch('https://brand.new.host/x')" },
  })
  const review = reviewCandidate({ archive, currentHosts: [] })
  const text = describeReview(review)
  assert.match(text, /版本 1\.0\.0/)
  assert.match(text, /入口：missing\.js（不在包里）/)
  assert.match(text, /不可自动安装/)
  assert.match(text, /新增外呼域名：brand\.new\.host/)
  assert.match(text, /- 入口 missing\.js 不在包里/)
  assert.equal(DEFAULT_LIMITS.maxNewHosts, 0)
})

test('没有基线（currentHosts=null）时域名只记录、不拦截更新', () => {
  const archive = buildArchive({
    manifest: { version: '1.0.1', main: 'index.js' },
    files: { 'index.js': "fetch('https://newhost.example.org/x')" },
  })
  const unknown = reviewCandidate({ archive, currentHosts: null })
  assert.equal(unknown.ok, true, '没有基线不该把每个域名都算新增')
  assert.equal(unknown.newHosts.length, 1)
  assert.match(unknown.notes.join('；'), /没有上次基线/)

  // 有基线时空数组才是"旧版一个域名都不连"，这时新增域名照拦
  const empty = reviewCandidate({ archive, currentHosts: [] })
  assert.equal(empty.ok, false)
  assert.match(empty.problems.join('；'), /新增外呼域名/)
})

test('client 代码也进扫描面（与基线的扫描面必须一致，否则任何更新都被误拒）', () => {
  const archive = buildArchive({
    manifest: { version: '1.0.1', main: 'index.js' },
    files: { 'index.js': 'export const a = 1', 'lib/client.js': "fetch('https://cdn.client.example.net/x')" },
  })
  const result = reviewCandidate({ archive, currentHosts: [] })
  assert.ok(result.hosts.includes('cdn.client.example.net'))
  assert.equal(result.ok, false)
})

test('已审过并放行的域名（allowedHosts）不算新增，也不重复审', () => {
  const archive = buildArchive({
    manifest: { version: '2.0.0', main: 'index.js' },
    files: { 'index.js': "fetch('https://accepted.example/x'); fetch('https://fresh.example/y')" },
  })
  const result = reviewCandidate({ archive, currentHosts: [], allowedHosts: ['accepted.example'] })
  assert.deepEqual(result.newHosts, ['fresh.example'])
  assert.equal(result.ok, false)
  assert.match(result.problems.join('；'), /新增外呼域名：fresh\.example/)
  assert.match(result.notes.join('；'), /已放行的域名.*accepted\.example/)

  const allAccepted = reviewCandidate({ archive, currentHosts: [], allowedHosts: ['accepted.example', 'fresh.example'] })
  assert.deepEqual(allAccepted.newHosts, [])
  assert.equal(allAccepted.ok, true)
})
