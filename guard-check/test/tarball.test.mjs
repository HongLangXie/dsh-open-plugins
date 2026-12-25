// tarball.js: unpack a .tgz entirely in memory. The writer below is a minimal, spec-correct
// tar producer (checksum included) so these tests never depend on an external fixture file.
import assert from 'node:assert/strict'
import test from 'node:test'
import { gzipSync } from 'node:zlib'

import { readTarGz, fileText, fileSizes, safePackagePath } from '../src/tarball.js'

function octal(value, length) {
  return `${value.toString(8).padStart(length - 1, '0')}\0`
}

function makeHeader({ name, prefix = '', size = 0, type = '0' }) {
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
  if (prefix) header.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

/** Entries: { path, content?, type?, prefix? }. Data is padded to a 512-byte boundary. */
function makeTar(entries) {
  const chunks = []
  for (const entry of entries) {
    const content = entry.content === undefined ? Buffer.alloc(0) : Buffer.from(entry.content)
    chunks.push(makeHeader({ name: entry.path, prefix: entry.prefix, size: content.length, type: entry.type ?? '0' }))
    if (content.length) {
      const padded = Buffer.alloc(Math.ceil(content.length / 512) * 512, 0)
      content.copy(padded)
      chunks.push(padded)
    }
  }
  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

function makeTarGz(entries) {
  return gzipSync(makeTar(entries))
}

test('两个文件 + 一个目录：内容与大小读得对，fileText 命中/不命中', () => {
  const manifest = '{"name":"demo","version":"1.0.0"}'
  const code = 'export const x = 1\n'
  const archive = readTarGz(
    makeTarGz([
      { path: 'package/package.json', content: manifest },
      { path: 'package/index.js', content: code },
      { path: 'package/lib', type: '5' },
    ]),
  )
  assert.equal(fileText(archive, 'index.js'), code)
  assert.equal(fileText(archive, 'package/index.js'), code)
  assert.equal(fileText(archive, 'missing.js'), null)

  const sizes = fileSizes(archive)
  assert.equal(sizes.count, 2)
  assert.equal(sizes.bytes, Buffer.byteLength(manifest) + Buffer.byteLength(code))

  const files = archive.entries.filter((entry) => entry.type === 'file')
  assert.deepEqual(
    files.map((entry) => entry.path),
    ['package/package.json', 'package/index.js'],
  )
  assert.equal(files[1].size, Buffer.byteLength(code))
  assert.equal(archive.entries.find((entry) => entry.type === 'directory').path, 'package/lib')
})

test('ustar prefix 参与拼路径', () => {
  const archive = readTarGz(makeTarGz([{ path: 'index.js', prefix: 'package/lib', content: 'ok' }]))
  assert.equal(fileText(archive, 'lib/index.js'), 'ok')
  assert.equal(fileText(archive, 'index.js'), null)
})

test('路径穿越被拒：entry 记 unsafe，files 里没有它，后续条目照常', () => {
  const archive = readTarGz(
    makeTarGz([
      { path: 'package/../../evil.js', content: 'evil' },
      { path: '/etc/passwd', content: 'root:x:0:0' },
      { path: 'package/index.js', content: 'ok' },
    ]),
  )
  assert.equal(archive.files.has('evil.js'), false)
  assert.equal(fileText(archive, 'evil.js'), null)
  assert.equal(fileText(archive, 'etc/passwd'), null)

  const unsafe = archive.entries.filter((entry) => entry.type === 'unsafe')
  assert.deepEqual(
    unsafe.map((entry) => entry.path),
    ['package/../../evil.js', '/etc/passwd'],
  )
  assert.equal(fileText(archive, 'index.js'), 'ok')
})

test('未知 typeflag 的数据块被正确跳过，不影响后续条目', () => {
  const archive = readTarGz(
    makeTarGz([
      { path: 'package/weird.bin', content: '0123456789', type: 'Z' },
      { path: 'package/index.js', content: 'after' },
    ]),
  )
  assert.equal(archive.files.has('weird.bin'), false)
  assert.equal(fileText(archive, 'index.js'), 'after')
  assert.ok(archive.entries.some((entry) => entry.type === 'other:Z'))
})

test('PAX 与 GNU 长名扩展头被跳过，其数据块不参与解析', () => {
  const archive = readTarGz(
    makeTarGz([
      { path: 'package/PaxHeaders/index.js', content: '30 path=package/index.js\n', type: 'x' },
      { path: 'package/././GNUHeader', content: 'package/index.js\0', type: 'L' },
      { path: 'package/index.js', content: 'real' },
    ]),
  )
  assert.equal(fileText(archive, 'index.js'), 'real')
  assert.equal(archive.entries.filter((entry) => entry.type === 'meta').length, 2)
})

test('空文件与正好一个数据块都能读', () => {
  const block = 'x'.repeat(512)
  const archive = readTarGz(
    makeTarGz([
      { path: 'package/empty.txt', content: '' },
      { path: 'package/block.txt', content: block },
    ]),
  )
  assert.equal(fileText(archive, 'empty.txt'), '')
  assert.equal(fileText(archive, 'block.txt'), block)
  assert.equal(fileText(archive, 'block.txt').length, 512)
  const sizes = fileSizes(archive)
  assert.equal(sizes.count, 2)
  assert.equal(sizes.bytes, 512)
})

test('目录、符号链接、硬链接不计入文件数与体积', () => {
  const archive = readTarGz(
    makeTarGz([
      { path: 'package/dir', type: '5' },
      { path: 'package/link.js', type: '2' },
      { path: 'package/hard.js', type: '1' },
      { path: 'package/index.js', content: 'a' },
    ]),
  )
  const sizes = fileSizes(archive)
  assert.equal(sizes.count, 1)
  assert.equal(sizes.bytes, 1)
  assert.equal(fileText(archive, 'link.js'), null)
})

test('截断的 tar 抛错且信息含 truncated', () => {
  const tar = makeTar([{ path: 'package/big.js', content: 'x'.repeat(2000) }])
  const cut = gzipSync(tar.subarray(0, 512 + 1000))
  assert.throws(() => readTarGz(cut), /truncated/i)
})

test('尾部残余字节凑不成头部也抛错', () => {
  const tar = makeTar([{ path: 'package/index.js', content: 'ok' }])
  const broken = Buffer.concat([tar.subarray(0, 1024), Buffer.from('garbage')])
  assert.throws(() => readTarGz(gzipSync(broken)), /truncated/i)
})

test('校验和不符抛错且带 offset', () => {
  const tar = makeTar([{ path: 'package/index.js', content: 'ok' }])
  tar[0] = 0x5a // flip a name byte without fixing the checksum
  assert.throws(() => readTarGz(gzipSync(tar)), /checksum mismatch at offset 0/i)
})

test('不是 gzip / 直接给坏数据都抛错', () => {
  assert.throws(() => readTarGz(Buffer.from('definitely not a tgz')), /gzip/i)
  assert.throws(() => readTarGz(null), /Buffer/i)
})

test('全零块 = 空包，不会解析出任何文件', () => {
  const archive = readTarGz(gzipSync(Buffer.alloc(1024, 0)))
  assert.equal(archive.files.size, 0)
  assert.deepEqual(archive.entries, [])
  assert.deepEqual(fileSizes(archive), { count: 0, bytes: 0 })
})

test('safePackagePath：去掉 package/、./ 与前导斜杠，反斜杠转正斜杠', () => {
  assert.equal(safePackagePath('package/index.js'), 'index.js')
  assert.equal(safePackagePath('./package/./lib/a.js'), 'lib/a.js')
  assert.equal(safePackagePath('.\\package\\lib\\a.js'), 'lib/a.js')
  assert.equal(safePackagePath('/package/index.js'), 'index.js')
  assert.equal(safePackagePath('package/package.json'), 'package.json')
  // '..' 不被解析掉：调用方负责先拒绝
  assert.equal(safePackagePath('package/../evil.js'), '../evil.js')
})
