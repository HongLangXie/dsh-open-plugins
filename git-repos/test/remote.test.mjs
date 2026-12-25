/**
 * Offline tests for the remote-workspace half.
 *
 * Nothing here opens a socket: the ssh transport is exercised at the script
 * and wire-format level, which is where the bugs live (quoting, marker
 * parsing, path mapping, base64 payloads). A live host is checked separately
 * by hand, because a test suite that needs a reachable server is a test suite
 * nobody can run.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildBatchScript, localToRemote, parseBatch, posixJoin, readRemoteMarker,
  shellQuote, sshArgv,
} from '../src/remote.js'
import {
  discoveryScript, parseDiscovery, parseRepoStatus, pruneNestedRepos, repoStatusScript, stripRepoPrefix,
} from '../src/remote-scan.js'
import { resolveRemotePath, resolveRemotePaths, untrackedDiffText, untrackedDirText, classifyDiscardRows } from '../src/op-common.js'

function mirror(t, marker = { profileId: 'p1', host: '10.0.0.5', port: 22, user: 'me', keyPath: '/k', remotePath: '~/proj/app' }) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-git-remote-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }))
  writeFileSync(join(root, '.remote-ssh.json'), JSON.stringify(marker))
  return root
}

test('readRemoteMarker walks up from a nested (or not-yet-synced) path', (t) => {
  const root = mirror(t)
  const nested = join(root, 'app', 'src')
  mkdirSync(nested, { recursive: true })
  const fromNested = readRemoteMarker(nested)
  assert.equal(fromNested.mirrorRoot, root)
  assert.equal(fromNested.remotePath, '~/proj/app')

  // A repository discovered on the host may never have been synced here.
  const fromMissing = readRemoteMarker(join(root, 'not', 'synced', 'repo'))
  assert.equal(fromMissing.mirrorRoot, root)

  assert.equal(readRemoteMarker(tmpdir()), null)
  assert.equal(readRemoteMarker(''), null)
})

test('localToRemote maps inside the mirror and refuses an escape', (t) => {
  const root = mirror(t)
  const context = readRemoteMarker(root)
  const inside = localToRemote(context, join(root, 'app'))
  assert.equal(inside.ok, true)
  assert.equal(inside.rel, 'app')
  assert.equal(inside.remoteDir, '~/proj/app/app')

  const atRoot = localToRemote(context, root)
  assert.equal(atRoot.remoteDir, '~/proj/app')

  const outside = localToRemote(context, join(root, '..', 'other'))
  assert.equal(outside.ok, false)
  assert.equal(outside.error, 'outside-workspace')
})

test('posixJoin and shellQuote do the only string building that matters', () => {
  assert.equal(posixJoin('~/proj/app', ''), '~/proj/app')
  assert.equal(posixJoin('~/proj/app/', './sub/dir'), '~/proj/app/sub/dir')
  assert.equal(posixJoin('', 'a/b'), 'a/b')
  assert.equal(shellQuote('plain'), "'plain'")
  assert.equal(shellQuote("it's"), "'it'\\''s'")
  assert.equal(shellQuote('a b; rm -rf /'), "'a b; rm -rf /'")
})

test('sshArgv never carries a password and pins the connection options', () => {
  const argv = sshArgv({ host: 'h', port: 2222, user: 'u', keyPath: '/k', proxyJump: 'j' })
  assert.ok(argv.includes('-i'))
  assert.ok(argv.includes('/k'))
  assert.ok(argv.includes('BatchMode=yes'))
  assert.ok(argv.includes('ProxyJump=j'))
  assert.equal(argv[argv.length - 1], 'u@h')
  assert.ok(argv.includes('2222'))
  assert.ok(!argv.some((item) => /password/i.test(item)))
})

test('buildBatchScript quotes everything and isolates stdin', () => {
  const script = buildBatchScript('~/a b', [
    { id: 'a1', cmd: "git status --porcelain=v1 -- 'x y'" },
    { id: 'a2', cmd: 'git diff --stat', maxBytes: 1234 },
  ])
  assert.ok(script.includes("DSH_ROOT='~/a b'"))
  assert.ok(script.includes("@@DSH-CMD@@a1"))
  assert.ok(script.includes('</dev/null >"$DSH_TMP/o"'))
  assert.ok(script.includes('head -c 1234'))
  assert.ok(script.includes('base64'))
  assert.ok(script.includes('command -v git'))
})

test('parseBatch decodes payloads, keeps stderr separate and marks truncation', () => {
  const outB64 = Buffer.from('hello\x00world', 'utf8').toString('base64')
  const errB64 = Buffer.from('boom\nline2', 'utf8').toString('base64')
  const stdout = [
    '@@DSH-CMD@@one',
    '@@DSH-CODE@@one:0',
    '@@DSH-OUT@@one',
    outB64,
    '@@DSH-ERR@@one',
    errB64,
    '@@DSH-TRUNC@@one',
    '@@DSH-CMD@@two',
    '@@DSH-CODE@@two:128',
    '@@DSH-OUT@@two',
    '',
    '@@DSH-ERR@@two',
    '',
  ].join('\n')
  const parsed = parseBatch(stdout)
  assert.equal(parsed.one.code, 0)
  assert.equal(parsed.one.stdout, 'hello\x00world')
  assert.equal(parsed.one.stderr, 'boom\nline2')
  assert.equal(parsed.one.truncated, true)
  assert.equal(parsed.two.code, 128)
  assert.equal(parsed.two.stdout, '')
})

test('parseDiscovery reads the enclosing work tree and the nested .git entries', () => {
  const parsed = parseDiscovery([
    '@@DSH-PWD@@/home/me/proj/sdk',
    '@@DSH-TOP@@/home/me/proj/sdk',
    'app/.git',
    'vendor/lib/.git',
    'tools/.git',
  ].join('\n'))
  assert.equal(parsed.pwd, '/home/me/proj/sdk')
  assert.equal(parsed.top, '/home/me/proj/sdk')
  assert.deepEqual(parsed.gitDirs, ['app', 'vendor/lib', 'tools'])
  assert.equal(parseDiscovery('@@DSH-NOGIT@@').noGit, true)
  assert.equal(parseDiscovery('@@DSH-NODIR@@').noDir, true)
})

test('pruneNestedRepos keeps the outer repository and honours the cap', () => {
  assert.deepEqual(pruneNestedRepos(['a/b', 'a', 'c'], 10), ['a', 'c'])
  // '' is the workspace root itself: when it is a repository, everything else is nested.
  assert.deepEqual(pruneNestedRepos(['a/b', 'a', 'c', ''], 10), [''])
  assert.deepEqual(pruneNestedRepos(['x', 'y', 'z'], 2), ['x', 'y'])
  assert.deepEqual(pruneNestedRepos(['b', 'a', 'a'], 10), ['a', 'b'])
})

test('parseRepoStatus reads branch, divergence and the base64 status blob', () => {
  const status = ' M a.txt\x00?? b.txt\x00'
  const stdout = [
    '@@B@@main',
    '@@D@@0',
    '@@P@@sdk/',
    '@@U@@origin/main',
    '@@AB@@2\t3',
    '@@S@@' + Buffer.byteLength(status),
    Buffer.from(status, 'utf8').toString('base64'),
  ].join('\n')
  const parsed = parseRepoStatus(stdout)
  assert.equal(parsed.branch, 'main')
  assert.equal(parsed.detached, false)
  assert.equal(parsed.prefix, 'sdk/')
  assert.equal(parsed.upstream, 'origin/main')
  assert.equal(parsed.behind, 2)
  assert.equal(parsed.ahead, 3)
  assert.equal(parsed.statusBytes, Buffer.byteLength(status))
  assert.equal(Buffer.from(parsed.status, 'base64').toString('utf8'), status)
  assert.equal(parsed.error, null)

  const detached = parseRepoStatus(['@@B@@abc1234', '@@D@@1', '@@SE@@fatal: bad'].join('\n'))
  assert.equal(detached.detached, true)
  assert.equal(detached.error, 'fatal: bad')
  assert.equal(parseRepoStatus('').error, 'git-failed')
})

test('stripRepoPrefix turns repository-root paths into workspace-relative ones', () => {
  // Porcelain paths ignore status.relativePaths: from a subdirectory they still
  // carry the prefix, and `git add -- <path>` would then look one level too deep.
  assert.equal(stripRepoPrefix('sdk/', 'sdk/FCT.md'), 'FCT.md')
  assert.equal(stripRepoPrefix('', 'a.txt'), 'a.txt')
  assert.equal(stripRepoPrefix('sdk/', 'a.txt'), 'a.txt')
  assert.equal(stripRepoPrefix('sdk/', 'sdkernel/x'), 'sdkernel/x')
})

test('discoveryScript never interpolates the path unquoted', () => {
  const script = discoveryScript("~/a b'c", 4)
  assert.ok(script.includes("DSH_ROOT='~/a b'\\''c'"))
  assert.ok(script.includes('-maxdepth 5'))
  assert.ok(script.includes("@@DSH-TOP@@"))
})

test('repoStatusScript uses -C and the batch scratch directory only', () => {
  const script = repoStatusScript("'./app'")
  assert.ok(script.includes('DSH_D=\'./app\''))
  assert.ok(script.includes('git -C "$DSH_D"'))
  assert.ok(script.includes('$DSH_TMP/st'))
})

test('resolveRemotePath refuses absolute and traversing paths', () => {
  assert.equal(resolveRemotePath('src\\a.txt').rel, 'src/a.txt')
  assert.equal(resolveRemotePath('/etc/passwd').error, 'bad-path')
  assert.equal(resolveRemotePath('C:\\x').error, 'bad-path')
  assert.equal(resolveRemotePath('../x').error, 'outside-repo')
  assert.deepEqual(resolveRemotePaths(['a', './b']), { ok: true, rels: ['a', 'b'] })
})

test('untrackedDiffText renders additions and flags binaries', () => {
  const text = untrackedDiffText('a.txt', Buffer.from('one\ntwo\n'), 8)
  assert.equal(text.ok, true)
  assert.equal(text.text, '+++ b/a.txt\n+one\n+two\n')
  assert.equal(text.truncated, false)
  assert.equal(untrackedDiffText('big.bin', Buffer.from('abc'), 999999).truncated, true)
  assert.equal(untrackedDiffText('blob', Buffer.from([0, 1, 2]), 3).binary, true)
})

test('untrackedDirText lists a new directory as additions', () => {
  const text = untrackedDirText('newdir/', ['a.txt', './sub/b.txt'], false)
  assert.equal(text.ok, true)
  assert.match(text.text, /^\+\+\+ b\/newdir\/$/m)
  assert.match(text.text, /^\+a\.txt$/m)
  assert.match(text.text, /^\+sub\/b\.txt$/m)
  assert.equal(text.truncated, false)
  assert.equal(untrackedDirText('d', [], true).truncated, true)
})

test('classifyDiscardRows splits restore / unstage-then-delete / delete', () => {
  const split = classifyDiscardRows([
    { code: ' M', path: 'tracked.txt' },
    { code: 'A ', path: 'staged-new.txt' },
    { code: 'AM', path: 'staged-new-edited.txt' },
    { code: '??', path: 'new.txt' },
    { code: '??', path: 'newdir/' },
  ])
  assert.deepEqual(split.tracked, ['tracked.txt'])
  assert.deepEqual(split.added, ['staged-new.txt', 'staged-new-edited.txt'])
  assert.deepEqual(split.untracked, ['new.txt', 'newdir/'])
  assert.deepEqual(classifyDiscardRows(null), { untracked: [], added: [], tracked: [] })
})
