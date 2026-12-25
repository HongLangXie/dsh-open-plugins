// actions.js: the per-package action ledger. Filesystem cases use mkdtemp only.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  ACTIONS_VERSION,
  actionsFile,
  emptyActions,
  readActions,
  writeActions,
  recordAction,
  replacedWithin,
  describeAction,
} from '../src/actions.js'

/** Windows 上临时目录可能刚写完还被占用，rm 会抛 EPERM；重试几次再放弃。 */
async function rmWithRetry(dir, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (i + 1)))
    }
  }
  // 最后一次仍失败就吞掉：清理失败不该让用例红（临时目录由系统回收）
}

async function tempHome(t) {
  const home = await mkdtemp(path.join(tmpdir(), 'guard-actions-'))
  t.after(() => rmWithRetry(home))
  return home
}

async function plant(home, text) {
  await mkdir(path.dirname(actionsFile(home)), { recursive: true })
  await writeFile(actionsFile(home), text, 'utf8')
}

test('actionsFile / emptyActions：路径在 DSH_HOME/guard-check 下，空账本带版本号', () => {
  assert.equal(actionsFile('D:/home'), path.join('D:/home', 'guard-check', 'actions.json'))
  assert.deepEqual(emptyActions(), { version: ACTIONS_VERSION, packages: {} })
})

test('readActions：文件不存在 → 空账本', async (t) => {
  const home = await tempHome(t)
  assert.deepEqual(await readActions(home), emptyActions())
  assert.deepEqual(await readActions(path.join(home, 'no-such-dir')), emptyActions())
})

test('readActions：坏 JSON → 空账本', async (t) => {
  const home = await tempHome(t)
  await plant(home, '{"version":1,"packages":')
  assert.deepEqual(await readActions(home), emptyActions())
  await plant(home, 'null')
  assert.deepEqual(await readActions(home), emptyActions())
})

test('readActions：带 BOM 也读得出来；缺 packages 当空账本', async (t) => {
  const home = await tempHome(t)
  await plant(home, `\uFEFF${JSON.stringify({ version: 1, packages: { pkg: { lastAction: 'update' } } })}`)
  assert.deepEqual(await readActions(home), { version: ACTIONS_VERSION, packages: { pkg: { lastAction: 'update' } } })

  await plant(home, JSON.stringify({ version: 1 }))
  assert.deepEqual(await readActions(home), emptyActions())
})

test('writeActions + readActions：往返一致，文件是带换行的 JSON', async (t) => {
  const home = await tempHome(t)
  const ledger = {
    version: ACTIONS_VERSION,
    packages: {
      'dsh-broken': {
        lastAction: 'replace',
        lastResult: 'ok',
        lastAttemptAt: '2026-11-12T10:00:00.000Z',
        lastError: null,
        from: null,
        to: null,
        replacedAt: '2026-11-12T10:00:00.000Z',
      },
      '中文包': { lastAction: 'update', lastResult: 'failed', lastError: 'pnpm exited 1' },
    },
  }
  await writeActions(home, ledger)
  assert.deepEqual(await readActions(home), ledger)
  const raw = await readFile(actionsFile(home), 'utf8')
  assert.ok(raw.endsWith('\n'))
  assert.deepEqual(JSON.parse(raw), ledger)
})

test('recordAction：不改原对象，failed 记下结果/错误/时间', () => {
  const original = { version: ACTIONS_VERSION, packages: { pkg: { lastAction: 'update', lastError: 'old' } } }
  const snapshot = structuredClone(original)
  const now = new Date('2026-11-12T10:00:00Z')
  const next = recordAction(original, {
    name: 'pkg',
    action: 'update',
    result: 'failed',
    now,
    error: 'pnpm exited 1',
    from: '1.0.0',
    to: '1.0.1',
  })

  assert.deepEqual(original, snapshot)
  assert.notEqual(next, original)
  assert.notEqual(next.packages, original.packages)
  assert.deepEqual(next.packages.pkg, {
    lastAction: 'update',
    lastResult: 'failed',
    lastAttemptAt: '2026-11-12T10:00:00.000Z',
    lastError: 'pnpm exited 1',
    from: '1.0.0',
    to: '1.0.1',
  })
  assert.equal(next.version, ACTIONS_VERSION)
})

test('recordAction：成功后 lastError 清空；超长错误截到 500 字', () => {
  const previous = recordAction(emptyActions(), {
    name: 'pkg',
    action: 'update',
    result: 'failed',
    now: new Date('2026-11-11T00:00:00Z'),
    error: 'boom',
  })
  const recovered = recordAction(previous, {
    name: 'pkg',
    action: 'update',
    result: 'ok',
    now: new Date('2026-11-12T00:00:00Z'),
  })
  assert.equal(recovered.packages.pkg.lastError, null)
  assert.equal(recovered.packages.pkg.lastResult, 'ok')

  const long = recordAction(emptyActions(), {
    name: 'pkg',
    action: 'update',
    result: 'failed',
    now: new Date('2026-11-12T00:00:00Z'),
    error: 'x'.repeat(900),
  })
  assert.equal(long.packages.pkg.lastError.length, 500)
})

test('recordAction：replace 成功写 replacedAt，失败与 rejected 不写', () => {
  const now = new Date('2026-11-12T10:00:00Z')
  const replaced = recordAction(emptyActions(), { name: 'pkg', action: 'replace', result: 'ok', now })
  assert.equal(replaced.packages.pkg.replacedAt, '2026-11-12T10:00:00.000Z')

  const failed = recordAction(emptyActions(), { name: 'pkg', action: 'replace', result: 'failed', now, error: 'x' })
  assert.equal(failed.packages.pkg.replacedAt, undefined)

  const rejected = recordAction(emptyActions(), { name: 'pkg', action: 'replace', result: 'rejected', now })
  assert.equal(rejected.packages.pkg.replacedAt, undefined)
})

test('recordAction：from/to 没给时保留上一次的值', () => {
  const first = recordAction(emptyActions(), {
    name: 'pkg',
    action: 'update',
    result: 'ok',
    now: new Date('2026-11-10T00:00:00Z'),
    from: '1.0.0',
    to: '1.0.1',
  })
  const second = recordAction(first, {
    name: 'pkg',
    action: 'update',
    result: 'failed',
    now: new Date('2026-11-12T00:00:00Z'),
    from: null,
    to: null,
  })
  assert.equal(second.packages.pkg.from, '1.0.0')
  assert.equal(second.packages.pkg.to, '1.0.1')
})

test('recordAction：没有包名 → 原样返回同一个账本', () => {
  const ledger = emptyActions()
  assert.equal(recordAction(ledger, { name: '', action: 'update', result: 'ok', now: new Date() }), ledger)
  assert.equal(recordAction(ledger, { action: 'update', result: 'ok', now: new Date() }), ledger)
})

test('replacedWithin：边界是严格小于；缺时间/坏时间/0 天都不算', () => {
  const now = new Date('2026-11-12T00:00:00Z')
  const ago = (ms) => ({ replacedAt: new Date(now.getTime() - ms).toISOString() })
  const DAY = 86_400_000
  assert.equal(replacedWithin(ago(6 * DAY), now, 7), true)
  assert.equal(replacedWithin(ago(7 * DAY - 1), now, 7), true)
  assert.equal(replacedWithin(ago(7 * DAY), now, 7), false)
  assert.equal(replacedWithin(ago(8 * DAY), now, 7), false)
  assert.equal(replacedWithin(ago(DAY), now, 0), false)
  assert.equal(replacedWithin({}, now, 7), false)
  assert.equal(replacedWithin({ replacedAt: 'not-a-date' }, now, 7), false)
  assert.equal(replacedWithin(ago(DAY), 'not-a-date', 7), false)
  // 未来时间（时钟偏差）当前也会落进窗口内，见报告。
  assert.equal(replacedWithin(ago(-DAY), now, 7), true)
})

test('describeAction：一条人话；没碰过 → null', () => {
  assert.equal(describeAction(null), null)
  assert.equal(describeAction(undefined), null)
  assert.equal(
    describeAction({
      lastAction: 'update',
      lastResult: 'ok',
      from: '1.0.0',
      to: '1.0.1',
      lastAttemptAt: '2026-11-12T10:20:30.000Z',
    }),
    'update ok 1.0.0 → 1.0.1（2026-11-12 10:20）',
  )
  assert.equal(
    describeAction({ lastAction: 'replace', lastResult: 'failed', lastError: 'pnpm exited 1', lastAttemptAt: '2026-11-12T10:20:30.000Z' }),
    'replace failed（2026-11-12 10:20）：pnpm exited 1',
  )
  assert.equal(describeAction({ lastAction: 'update', lastResult: 'ok' }), 'update ok（?）')
})
