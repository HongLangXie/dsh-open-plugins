/**
 * Settings store invariants. The point is not "the getter works" but four rules:
 *   1. a missing or corrupt file never throws - it falls back to the defaults and
 *      says why on the returned object;
 *   2. every write is atomic (tmp + rename) and leaves no temp file behind;
 *   3. no secret can enter `settings.json`;
 *   4. only whitelisted fields can be written, so a typo cannot create a field
 *      nobody reads.
 *
 * All of it runs offline, against a throwaway directory under `os.tmpdir()`; the real
 * `<DSH_HOME>` is never touched.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import {
  DEFAULTS, DEFAULT_SCOPES, SETTING_FIELDS, readSettings, resolveDshHome, sessionPath,
  settingsPath, writeSettings,
} from '../src/settings.js'

/** Run `fn` against a fresh temp dir, removed afterwards whatever happens. */
async function withHome(fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-settings-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** The exact object `readSettings` returns when nothing was configured. */
const EXPECTED_DEFAULTS = { ...DEFAULTS, scopes: [...DEFAULT_SCOPES] }

/**
 * The values of a `readSettings()` result, without `_warning` (which it adds only for
 * a bad file). `{ ...settings, _warning: undefined }` would NOT do: spreading keeps the
 * key, and `deepStrictEqual` compares own keys, so `_warning: undefined` never equals a
 * missing `_warning`. Deleting the key is what actually drops it.
 */
function valuesOf(settings) {
  const values = { ...settings }
  delete values._warning
  return values
}

/**
 * Put a hand-written settings file in place. `readSettings()` never creates the
 * directory (a reader must not write), so the test has to - exactly like the process
 * would have left it after a `writeSettings()`.
 */
async function seedSettingsFile(home, text) {
  await mkdir(path.join(home, 'feishu'), { recursive: true })
  await writeFile(settingsPath(home), text, 'utf8')
}

test('resolveDshHome：DSH_HOME 优先，否则 USERPROFILE/.dsh', () => {
  assert.equal(
    resolveDshHome({ DSH_HOME: 'C:\\dsh-home', USERPROFILE: 'C:\\Users\\<user>' }),
    path.resolve('C:\\dsh-home'),
  )
  // 空串与空白都算"没设"，回落而不是把工作目录当 DSH_HOME
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), path.join(homedir(), '.dsh'))
  assert.equal(
    resolveDshHome({ USERPROFILE: path.join(tmpdir(), 'fake-profile') }),
    path.join(tmpdir(), 'fake-profile', '.dsh'),
  )
  // 真进程环境也走同一条路：DSH_HOME 真的起作用
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(tmpdir(), 'dsh-from-env')
  try {
    assert.equal(resolveDshHome(), path.resolve(process.env.DSH_HOME))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('settingsPath / sessionPath：位置与文件名固定', () => {
  assert.equal(settingsPath('/home/x'), path.join('/home/x', 'feishu', 'settings.json'))
  assert.equal(sessionPath('/home/x'), path.join('/home/x', 'feishu', 'session.json'))
  assert.equal(DEFAULTS.redirectPort, 8765)
  assert.equal(DEFAULTS.searchCount, 20)
  assert.equal(DEFAULTS.requestIntervalMs, 300)
})

test('readSettings：文件不存在时返回默认值，不抛、不带 _warning', async () => {
  await withHome(async (home) => {
    const settings = await readSettings(home)
    assert.deepEqual(settings, EXPECTED_DEFAULTS)
    assert.equal(settings._warning, undefined, '文件只是不存在，不算异常')
  })
})

test('DEFAULT_SCOPES：就是实测可用的那 10 条，含 offline_access', () => {
  assert.deepEqual([...DEFAULT_SCOPES], [
    'drive:drive',
    'drive:drive:readonly',
    'docx:document',
    'docx:document:readonly',
    'docs:doc:readonly',
    'drive:file:readonly',
    'drive:export:readonly',
    'wiki:wiki',
    'wiki:wiki:readonly',
    'offline_access',
  ])
  assert.ok(DEFAULT_SCOPES.includes('offline_access'), '没有它刷新拿不到 refresh_token')
})

test('writeSettings：原子写后能原样读回，且合并而不覆盖其他字段', async () => {
  await withHome(async (home) => {
    const written = await writeSettings(home, { appId: 'cli_abc123', redirectPort: 9001, searchCount: 50 })
    assert.deepEqual(written, {
      ...EXPECTED_DEFAULTS,
      appId: 'cli_abc123',
      redirectPort: 9001,
      searchCount: 50,
    })
    assert.deepEqual(await readSettings(home), written, '写进去什么，读出来就是什么')

    await writeSettings(home, { targetFolderToken: 'fldcnAAA' })
    const merged = await readSettings(home)
    assert.equal(merged.appId, 'cli_abc123', '补丁只动它带的字段')
    assert.equal(merged.targetFolderToken, 'fldcnAAA')

    const names = await readdir(path.join(home, 'feishu'))
    assert.deepEqual(names, ['settings.json'], '原子写不留临时文件，也不多建别的文件')
    const raw = await readFile(settingsPath(home), 'utf8')
    assert.ok(raw.endsWith('\n'), '落盘文本以换行结尾（LF 规范）')
    assert.deepEqual(JSON.parse(raw), merged)
  })
})

test('writeSettings：含 secret / token / password 的键一律拒绝，且不落任何文件', async () => {
  await withHome(async (home) => {
    const secrets = ['appSecret', 'clientSecret', 'client_secret', 'refreshToken', 'accessToken', 'password', 'tenantAccessToken']
    for (const key of secrets) {
      await assert.rejects(
        () => writeSettings(home, { [key]: 'super-secret-value' }),
        /不进设置文件/,
        `${key} 必须被拒`,
      )
    }
    await assert.rejects(
      () => writeSettings(home, { appId: 'cli_ok', refreshToken: 'ur-rt-leak' }),
      /不进设置文件/,
      '一个补丁里混了合法字段也要整体拒绝',
    )
    await assert.rejects(() => readFile(settingsPath(home), 'utf8'), /ENOENT/, '被拒绝的调用不许留下文件')
  })
})

test('writeSettings：不在白名单里的非秘密键也拒绝，并列出可写字段', async () => {
  await withHome(async (home) => {
    await assert.rejects(
      () => writeSettings(home, { appid: 'cli_typo' }),
      (error) => {
        assert.equal(error.code, 'UNKNOWN_FIELD')
        assert.match(error.message, /appid 不是可写字段/)
        assert.match(error.message, /targetFolderToken/)
        return true
      },
    )
    assert.deepEqual(SETTING_FIELDS, [
      'appId', 'redirectPort', 'targetFolderToken', 'scopes', 'searchCount', 'requestIntervalMs', 'cacheTtlMinutes',
      'backupVersions', 'backupRetentionDays', 'versionSweepHours', 'localSyncMinutes',
    ])
  })
})

test('writeSettings：targetFolderToken 名字里有 Token，仍在白名单里可写', async () => {
  await withHome(async (home) => {
    // 白名单优先于"含 token 就拒"的子串规则：字段名沿用飞书 API 的叫法，
    // 比为了迁就一条子串检查去改名更值。
    const written = await writeSettings(home, { targetFolderToken: 'fldcnRealToken' })
    assert.equal(written.targetFolderToken, 'fldcnRealToken')
    assert.equal((await readSettings(home)).targetFolderToken, 'fldcnRealToken')
  })
})

test('readSettings：坏 JSON 不抛，回落默认值并在返回值上带 _warning，原文件不动', async () => {
  await withHome(async (home) => {
    await writeSettings(home, { appId: 'cli_x' })
    await seedSettingsFile(home, '{ "appId": "cli_x", oops')
    const broken = await readFile(settingsPath(home), 'utf8')

    const settings = await readSettings(home)
    assert.deepEqual(valuesOf(settings), EXPECTED_DEFAULTS, '坏文件回落默认值')
    assert.equal(typeof settings._warning, 'string')
    assert.match(settings._warning, /不是合法 JSON/)
    assert.match(settings._warning, /settings\.json/)
    assert.equal(await readFile(settingsPath(home), 'utf8'), broken, '坏文件留给人工看，不静默改写')

    // 下一次写入从坏文件的"空"起步，把文件修回合法 JSON
    await writeSettings(home, { appId: 'cli_repaired' })
    const repaired = await readSettings(home)
    assert.equal(repaired.appId, 'cli_repaired')
    assert.equal(repaired._warning, undefined, '修好之后不该再有 _warning')
  })
})

test('readSettings：合法 JSON 但不是对象时也回落并说明', async () => {
  await withHome(async (home) => {
    await seedSettingsFile(home, '[]')
    const asArray = await readSettings(home)
    assert.deepEqual(valuesOf(asArray), EXPECTED_DEFAULTS)
    assert.match(asArray._warning, /不是对象/)

    await seedSettingsFile(home, '"just a string"')
    assert.match((await readSettings(home))._warning, /不是对象/)
  })
})

test('readSettings：越界数值回落默认；scopes 去重、支持字符串、空值回落清单', async () => {
  await withHome(async (home) => {
    await seedSettingsFile(home, JSON.stringify({
      redirectPort: 0,
      searchCount: 9999,
      requestIntervalMs: 10,
      scopes: ['drive:drive', 'drive:drive', ' wiki:wiki '],
    }))
    const settings = await readSettings(home)
    assert.equal(settings.redirectPort, 8765, '端口 0 不是"任意端口"')
    assert.equal(settings.searchCount, 20, '超过上限回默认，不许无界翻页')
    assert.equal(settings.requestIntervalMs, 300, '小于下限抬回 300，不许猛打接口')
    assert.deepEqual(settings.scopes, ['drive:drive', 'wiki:wiki'], '去重并去空白')

    await seedSettingsFile(home, JSON.stringify({ scopes: 'drive:drive  wiki:wiki' }))
    assert.deepEqual((await readSettings(home)).scopes, ['drive:drive', 'wiki:wiki'], '空格分隔的字符串也认')

    await seedSettingsFile(home, JSON.stringify({ scopes: [] }))
    assert.deepEqual((await readSettings(home)).scopes, [...DEFAULT_SCOPES], '空清单回落默认')
  })
})