// upstream.js: spec parsing, semver compare and upstream resolution against a fake registry.
// No network here — every fetch is injected.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  KIND,
  specKind,
  parseGithubSpec,
  repoFromUrl,
  parseSemver,
  compareSemver,
  isOutdated,
  daysBetween,
  installedVersion,
  npmMeta,
  githubMeta,
  resolveUpstream,
  resolveAll,
  summarize,
} from '../src/upstream.js'

const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

test('specKind 分得清「自己的代码 / 压缩包 / github / npm」', () => {
  assert.equal(specKind('link:D:/x/plugins/a'), KIND.OWN_LOCAL)
  assert.equal(specKind('workspace:*'), KIND.OWN_LOCAL)
  assert.equal(specKind('portal:./a'), KIND.OWN_LOCAL)
  assert.equal(specKind('file:C:/x/a.tgz'), KIND.TARBALL)
  assert.equal(specKind('file:./plugins/a'), KIND.OWN_LOCAL)
  assert.equal(specKind('github:plocr/dsh-commandcode-goat'), KIND.GITHUB)
  assert.equal(specKind('git+https://github.com/a/b.git'), KIND.GITHUB)
  assert.equal(specKind('git+ssh://git@host/a.git'), KIND.GIT)
  assert.equal(specKind('^1.2.3'), KIND.NPM)
  assert.equal(specKind('1.0.8'), KIND.NPM)
  assert.equal(specKind('https://example.com/a.tgz'), KIND.URL)
})

test('github spec 与仓库地址都能解析出 owner/repo', () => {
  assert.deepEqual(parseGithubSpec('github:plocr/dsh-commandcode-goat'), { owner: 'plocr', repo: 'dsh-commandcode-goat', ref: null })
  assert.deepEqual(parseGithubSpec('github:a/b#v2'), { owner: 'a', repo: 'b', ref: 'v2' })
  assert.deepEqual(parseGithubSpec('git+https://github.com/a/b.git'), { owner: 'a', repo: 'b', ref: null })
  assert.equal(parseGithubSpec('^1.0.0'), null)
  assert.equal(repoFromUrl('git+https://github.com/foo/bar.git'), 'foo/bar')
  assert.equal(repoFromUrl('https://github.com/foo/bar'), 'foo/bar')
  assert.equal(repoFromUrl('https://example.com/x'), null)
})

test('semver 比较：数字位、预发布低于正式版、非 semver 返回 null', () => {
  assert.equal(compareSemver('1.0.8', '1.0.37'), -1)
  assert.equal(compareSemver('2.0.0', '1.9.9'), 1)
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0)
  assert.equal(compareSemver('1.0.0-rc.1', '1.0.0'), -1)
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0)
  assert.equal(compareSemver('2026-11-01', '1.0.0'), null)
  assert.equal(parseSemver('1.2.3+build.5').minor, 2)
})

test('isOutdated：装的是旧版才算过期；没法比就退化成字符串不等', () => {
  assert.equal(isOutdated('1.0.8', '1.0.37'), true)
  assert.equal(isOutdated('1.0.37', '1.0.8'), false)
  assert.equal(isOutdated('1.0.0', '1.0.0'), false)
  assert.equal(isOutdated(null, '1.0.0'), false)
  assert.equal(isOutdated('nightly-2026-10', 'nightly-2026-11'), true)
})

test('daysBetween 取整天；坏日期给 null', () => {
  const now = new Date('2026-11-12T10:00:00Z')
  assert.equal(daysBetween('2026-11-05T10:00:00Z', now), 7)
  assert.equal(daysBetween('2026-11-12T23:00:00Z', now), 0)
  assert.equal(daysBetween('nope', now), null)
})

test('installedVersion 读磁盘上的真实版本，而不是 spec', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gc-up-'))
  try {
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(path.join(root, 'node_modules', 'pkg', 'package.json'), JSON.stringify({ name: 'pkg', version: '0.1.2' }))
    assert.equal(installedVersion(root, 'pkg'), '0.1.2')
    assert.equal(installedVersion(root, 'missing'), null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('npmMeta 取 latest 与发布时间', async () => {
  const fetchImpl = async (url) => {
    assert.match(url, /registry\.npmjs\.org/)
    return json({
      'dist-tags': { latest: '1.0.37' },
      time: { '1.0.37': '2026-11-12T08:15:43.921Z' },
      versions: { '1.0.37': { repository: { url: 'git+https://github.com/a/b.git' }, license: 'MIT' } },
    })
  }
  const meta = await npmMeta('@x/y', { fetchImpl })
  assert.equal(meta.latest, '1.0.37')
  assert.equal(meta.publishedAt, '2026-11-12T08:15:43.921Z')
  assert.equal(meta.license, 'MIT')
})

test('githubMeta 用默认分支的 package.json 拿版本', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/contents/package.json?ref=main')) {
      return json({ content: Buffer.from(JSON.stringify({ version: '0.7.9' })).toString('base64') })
    }
    return json({ default_branch: 'main', pushed_at: '2026-10-04T22:16:29Z', license: { spdx_id: 'MIT' }, html_url: 'https://github.com/a/b' })
  }
  const meta = await githubMeta('a/b', { fetchImpl })
  assert.equal(meta.version, '0.7.9')
  assert.equal(meta.latestCommitAt, '2026-10-04T22:16:29Z')
  assert.equal(meta.license, 'MIT')
})

test('resolveUpstream：npm 有新版 → outdated，且带天数与上游地址', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gc-up-'))
  try {
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(path.join(root, 'node_modules', 'pkg', 'package.json'), JSON.stringify({ version: '1.0.8' }))
    const fetchImpl = async () => json({ 'dist-tags': { latest: '1.0.37' }, time: { '1.0.37': '2026-11-05T00:00:00Z' }, versions: { '1.0.37': { license: 'MIT' } } })
    const row = await resolveUpstream({ name: 'pkg', spec: '^1.0.8', profileDir: root, now: new Date('2026-11-12T00:00:00Z'), fetchImpl })
    assert.equal(row.kind, KIND.NPM)
    assert.equal(row.installedVersion, '1.0.8')
    assert.equal(row.latestVersion, '1.0.37')
    assert.equal(row.outdated, true)
    assert.equal(row.daysSincePublish, 7)
    assert.match(row.upstream, /npmjs\.com/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('resolveUpstream：查不到上游时给 error，且绝不因此判成「已是最新」', async () => {
  const fetchImpl = async () => {
    throw new Error('ENOTFOUND registry.npmjs.org')
  }
  const row = await resolveUpstream({ name: 'pkg', spec: '^1.0.0', profileDir: 'C:/nope', fetchImpl })
  assert.equal(row.outdated, false)
  assert.match(row.error, /ENOTFOUND/)
  assert.equal(row.latestVersion, null)
})

test('resolveUpstream：自己的插件与压缩包不发任何请求', async () => {
  let called = 0
  const fetchImpl = async () => {
    called += 1
    return json({})
  }
  const own = await resolveUpstream({ name: 'mine', spec: 'link:D:/x', profileDir: 'C:/nope', fetchImpl })
  assert.equal(own.kind, KIND.OWN_LOCAL)
  const tgz = await resolveUpstream({ name: 'theirs', spec: 'file:C:/x/a.tgz', profileDir: 'C:/nope', fetchImpl })
  assert.equal(tgz.kind, KIND.TARBALL)
  assert.match(tgz.error, /本地压缩包/)
  assert.equal(called, 0)
})

test('resolveAll 并发取全量并按名字排序；summarize 计数', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gc-all-'))
  try {
    for (const [name, version] of [['a', '1.0.0'], ['b', '1.0.0'], ['c', '2.0.0']]) {
      await mkdir(path.join(root, 'node_modules', name), { recursive: true })
      await writeFile(path.join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }))
    }
    const fetchImpl = async (url) => {
      if (url.includes('registry.npmjs.org/a')) return json({ 'dist-tags': { latest: '2.0.0' }, time: { '2.0.0': '2026-11-01T00:00:00Z' }, versions: {} })
      if (url.includes('registry.npmjs.org/b')) throw new Error('boom')
      return json({ 'dist-tags': { latest: '2.0.0' }, time: { '2.0.0': '2026-11-01T00:00:00Z' }, versions: {} })
    }
    const rows = await resolveAll({
      deps: [
        { name: 'c', spec: '2.0.0' },
        { name: 'a', spec: '1.0.0' },
        { name: 'b', spec: '1.0.0' },
      ],
      profileDir: root,
      now: new Date('2026-11-12T00:00:00Z'),
      fetchImpl,
    })
    assert.deepEqual(rows.map((r) => r.name), ['a', 'b', 'c'])
    const counts = summarize(rows)
    assert.equal(counts.total, 3)
    assert.equal(counts.outdated, 1)
    assert.equal(counts.unknown, 1)
    assert.equal(counts.current, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('npmVersionMeta：取指定版本（不一定是 latest）的 tarball 与 license', async () => {
  const { npmVersionMeta } = await import('../src/upstream.js')
  const fetchImpl = async (url) => {
    assert.match(url, /registry\.npmjs\.org\/@x%2Fy\/1\.0\.37/)
    return json({ version: '1.0.37', dist: { tarball: 'https://cdn.example/x.tgz' }, license: 'Apache-2.0' })
  }
  const meta = await npmVersionMeta('@x/y', '1.0.37', { fetchImpl })
  assert.equal(meta.version, '1.0.37')
  assert.equal(meta.tarball, 'https://cdn.example/x.tgz')
  assert.equal(meta.license, 'Apache-2.0')
})
