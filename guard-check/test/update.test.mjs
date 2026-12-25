// update.js: download ceiling, post-install verification, and the rollback branch.
// Fake pluginManager / fake fetch only — no network, no real install, temp dirs under os.tmpdir().
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import os from 'node:os'
import path from 'node:path'

import { fetchTarball, verifyInstalled, updateOne, reviewVersion, MAX_TARBALL_BYTES } from '../src/update.js'

const tmp = () => mkdtemp(path.join(os.tmpdir(), 'guard-update-'))

/** A package dir with a manifest + entry + optional patch. */
async function packageDir(root, name, { version = '1.0.0', entry = 'index.js', patch = null, manifest = null } = {}) {
  const dir = path.join(root, 'node_modules', name)
  await mkdir(dir, { recursive: true })
  const pkg = manifest ?? { name, version, main: entry, ...(patch ? { dsh: { bundle: { patch } } } : {}) }
  await writeFile(path.join(dir, 'package.json'), typeof pkg === 'string' ? pkg : JSON.stringify(pkg))
  if (entry) await writeFile(path.join(dir, entry), 'export default 1\n')
  if (patch) await writeFile(path.join(dir, patch), '- insert: []\n')
  return dir
}

test('fetchTarball：只收 http(s)，超限就拒，不把错误当空包', async () => {
  await assert.rejects(() => fetchTarball('ftp://x/y.tgz'), /地址不可用/)
  await assert.rejects(() => fetchTarball(''), /地址不可用/)
  await assert.rejects(
    () => fetchTarball('https://x/y.tgz', { fetchImpl: async () => ({ ok: false, status: 404 }) }),
    /HTTP 404/,
  )
  await assert.rejects(
    () => fetchTarball('https://x/y.tgz', {
      maxBytes: 10,
      fetchImpl: async () => ({ ok: true, headers: { get: () => '1000' }, arrayBuffer: async () => Buffer.alloc(1) }),
    }),
    /超过上限/,
  )
  await assert.rejects(
    () => fetchTarball('https://x/y.tgz', {
      maxBytes: 8,
      fetchImpl: async () => ({ ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(9) }),
    }),
    /超过上限/,
  )
  const buffer = await fetchTarball('https://x/y.tgz', {
    fetchImpl: async () => ({ ok: true, headers: { get: () => '4' }, arrayBuffer: async () => Buffer.from('abcd') }),
  })
  assert.equal(buffer.toString(), 'abcd')
  assert.equal(MAX_TARBALL_BYTES, 128 * 1024 * 1024)
})

test('verifyInstalled：目录/JSON/版本/入口/patch 五条失败路径 + 成功', async () => {
  const root = await tmp()
  try {
    assert.equal(verifyInstalled({ profileDir: root, name: 'nope', version: '1.0.0' }).ok, false)

    await packageDir(root, 'badjson', { manifest: '{oops' })
    assert.match(verifyInstalled({ profileDir: root, name: 'badjson', version: '1.0.0' }).error, /读不出/)

    await packageDir(root, 'mismatch', { version: '1.0.0' })
    assert.match(verifyInstalled({ profileDir: root, name: 'mismatch', version: '2.0.0' }).error, /不是要装的/)

    await packageDir(root, 'noentry', { entry: 'index.js' })
    await rm(path.join(root, 'node_modules', 'noentry', 'index.js'))
    assert.match(verifyInstalled({ profileDir: root, name: 'noentry', version: '1.0.0' }).error, /入口/)

    await packageDir(root, 'nopatch', { patch: './cordis.patch.yml' })
    await rm(path.join(root, 'node_modules', 'nopatch', 'cordis.patch.yml'))
    assert.match(verifyInstalled({ profileDir: root, name: 'nopatch', version: '1.0.0' }).error, /patch/)

    await packageDir(root, 'fine', { version: '1.2.3', patch: './cordis.patch.yml' })
    assert.deepEqual(verifyInstalled({ profileDir: root, name: 'fine', version: '1.2.3' }), { ok: true, version: '1.2.3' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reviewVersion：元数据失败/没有 tarball/下载失败/解包失败都是 ok:false 且带 stage', async () => {
  const root = await tmp()
  try {
    await packageDir(root, 'pkg', { version: '1.0.0' })
    const metaFail = await reviewVersion({ name: 'pkg', version: '2.0.0', profileDir: root, fetchImpl: async () => ({ ok: false, status: 500 }) })
    assert.equal(metaFail.ok, false)
    assert.equal(metaFail.stage, 'meta')

    const noTarball = await reviewVersion({
      name: 'pkg',
      version: '2.0.0',
      profileDir: root,
      fetchImpl: async () => ({ ok: true, json: async () => ({ version: '2.0.0' }) }),
    })
    assert.equal(noTarball.ok, false)
    assert.match(noTarball.error, /没有 tarball/)

    const badTarball = await reviewVersion({
      name: 'pkg',
      version: '2.0.0',
      profileDir: root,
      fetchImpl: async (url) => (url.includes('registry')
        ? { ok: true, json: async () => ({ version: '2.0.0', dist: { tarball: 'https://cdn.example/p.tgz' } }) }
        : { ok: true, headers: { get: () => '3' }, arrayBuffer: async () => Buffer.from('nope') }),
    })
    assert.equal(badTarball.ok, false)
    assert.equal(badTarball.stage, 'extract')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/** Just enough pluginManager for updateOne: updateBundle/removeBundle/installBundle. */
function fakePm({ apply = 'applied' } = {}) {
  const calls = []
  return {
    calls,
    async updateBundle(name, version) {
      calls.push(['updateBundle', name, version])
      return { from: '1.0.0', to: version, step: 'install', result: { changed: true, application: apply } }
    },
    async removeBundle(name) {
      calls.push(['removeBundle', name])
      return { changed: true, application: 'applied' }
    },
    async installBundle(spec) {
      calls.push(['installBundle', spec])
      return { changed: true, application: 'applied' }
    },
  }
}

test('updateOne：预审不过就不碰宿主（不装、不卸）', async () => {
  const root = await tmp()
  try {
    await packageDir(root, 'pkg', { version: '1.0.0' })
    const pm = fakePm()
    const result = await updateOne({
      pm,
      name: 'pkg',
      version: '2.0.0',
      from: '1.0.0',
      profileDir: root,
      fetchImpl: async () => ({ ok: false, status: 404 }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.stage, 'meta')
    assert.deepEqual(pm.calls, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('updateOne：装完复核失败 → 先卸再装回旧版，且回滚后要复核旧版真的在', async () => {
  const root = await tmp()
  try {
    await packageDir(root, 'pkg', { version: '1.0.0' })
    const pm = fakePm()
    // The host "installs" nothing, so post-install verification of 2.0.0 fails.
    const result = await updateOne({
      pm,
      name: 'pkg',
      version: '2.0.0',
      from: '1.0.0',
      profileDir: root,
      currentHosts: [],
      fetchImpl: fakeNpmFetch({ files: { 'index.js': 'export default 1' } }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.stage, 'verify')
    assert.deepEqual(pm.calls.map((c) => c[0]), ['updateBundle', 'removeBundle', 'installBundle'])
    assert.equal(pm.calls[2][1], 'pkg@1.0.0')
    // The fake host never restored the files, so the report must say the package is gone.
    assert.match(result.error, /回滚|移除/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('updateOne：没有可信旧版本号时不回滚，明说要人工', async () => {
  const root = await tmp()
  try {
    await packageDir(root, 'pkg', { version: '1.0.0' })
    const pm = fakePm()
    const result = await updateOne({
      pm,
      name: 'pkg',
      version: '2.0.0',
      from: '',
      profileDir: root,
      fetchImpl: fakeNpmFetch({ files: { 'index.js': 'export default 1' } }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.stage, 'verify')
    assert.deepEqual(pm.calls.map((c) => c[0]), ['updateBundle'])
    assert.match(result.error, /没有可信的旧版本号/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ---- fake npm: registry metadata + a real tgz, so the review path runs end to end ----

function tarHeader({ name, size }) {
  const header = Buffer.alloc(512, 0)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.write('        ', 148, 8, 'ascii')
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

function makeTarGz(entries) {
  const chunks = []
  for (const [name, content] of Object.entries(entries)) {
    const body = Buffer.from(content, 'utf8')
    chunks.push(tarHeader({ name: `package/${name}`, size: body.length }), body)
    const pad = (512 - (body.length % 512)) % 512
    if (pad) chunks.push(Buffer.alloc(pad))
  }
  chunks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(chunks))
}

/** `fetch` that answers registry metadata and the tarball for one package. */
function fakeNpmFetch({ files = {}, manifest = { version: '2.0.0', main: 'index.js' } } = {}) {
  const bundle = makeTarGz({ 'package.json': JSON.stringify(manifest), ...files })
  const fetchImpl = async (url) => {
    fetchImpl.calls.push(url)
    if (url.endsWith('/2.0.0')) {
      return { ok: true, json: async () => ({ version: '2.0.0', dist: { tarball: 'https://cdn.example/pkg-2.0.0.tgz' }, license: 'MIT' }) }
    }
    if (url.startsWith('https://cdn.example/')) {
      return { ok: true, headers: { get: () => String(bundle.length) }, arrayBuffer: async () => bundle }
    }
    return { ok: false, status: 404 }
  }
  fetchImpl.calls = []
  return fetchImpl
}
