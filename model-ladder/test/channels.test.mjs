/**
 * `src/channels.js` 的行为测试：读渠道状态、按可用性挑渠道、失败拉黑窗口。
 *
 * 口径（需求：按实际情况推荐先用哪个渠道，不可用时再用下一个）：
 *   ① state.json 读不出来 / 不存在 → 空对象，**绝不抛**（另一台机器上没装 our-free-model 照常工作）；
 *   ② 同一 provider 多条账号取 `expiresAt` 最大的那条；
 *   ③ 候选链按顺序取第一个 `enabled && expiresAt > now` 的；
 *   ④ 最近 10 分钟内失败过的渠道跳过，窗口过了自动恢复。
 *
 * 时间一律注入（`NOW`），不依赖真实时钟；磁盘用临时目录，不碰真实 `$DSH_HOME`。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile as readFileDisk, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import {
  CHANNEL_STATE_REL,
  CHANNEL_STATE_TTL_MS,
  createChannelReader,
  createFailureBlacklist,
  describeProvider,
  describeSkipped,
  explainPick,
  isTransientFailure,
  pickChannel,
  readChannelState,
  resolveDshHome,
} from '../src/channels.js'

/** 2026-10-22 12:30 +08:00 —— 与"现在（12:30 左右）机械档会选哪个"这个问题同一个时刻。 */
const NOW = Date.UTC(2026, 9, 22, 4, 30)
const HOUR = 3600_000
const DAY = 24 * HOUR

const created = []

async function makeHome(state) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ml-channels-'))
  created.push(dir)
  if (state !== undefined) {
    const file = path.join(dir, CHANNEL_STATE_REL)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, typeof state === 'string' ? state : JSON.stringify(state), 'utf8')
  }
  return dir
}

const account = (provider, expiresAt, extra = {}) => ({ id: `${provider}-id`, provider, enabled: true, expiresAt, ...extra })

after(async () => {
  for (const dir of created) await rm(dir, { recursive: true, force: true })
})

// ───────────────────────── 读状态 ─────────────────────────

test('readChannelState：正常解析成 { provider: { enabled, expiresAt, id } }', async () => {
  const home = await makeHome({
    accounts: [account('trae', NOW + 13 * DAY), account('codearts', NOW - HOUR), account('buddy', NOW + 27 * DAY)],
    gatewayEnabled: true,
  })
  const state = await readChannelState({ dshHome: home })
  assert.deepEqual(Object.keys(state).sort(), ['buddy', 'codearts', 'trae'])
  assert.deepEqual(state.trae, { enabled: true, expiresAt: NOW + 13 * DAY, id: 'trae-id' })
  assert.equal(state.codearts.expiresAt, NOW - HOUR)
  // 真盘默认读取路径也走一遍（防止只测了注入的 io）
  const viaDefaultIo = await readChannelState({ dshHome: home, io: { readFile: readFileDisk } })
  assert.deepEqual(viaDefaultIo, state)
})

test('readChannelState：文件不存在 → 空对象（另一台机器上没装 our-free-model 也照常工作）', async () => {
  const home = await makeHome(undefined)
  assert.deepEqual(await readChannelState({ dshHome: home }), {})
  assert.deepEqual(await readChannelState({ dshHome: path.join(home, '不存在的目录') }), {})
})

test('readChannelState：坏 JSON / 空文件 / io 抛错 → 一律空对象，绝不抛', async () => {
  assert.deepEqual(await readChannelState({ dshHome: await makeHome('{ 这不是 JSON') }), {})
  assert.deepEqual(await readChannelState({ dshHome: await makeHome('') }), {})
  assert.deepEqual(await readChannelState({ dshHome: await makeHome('null') }), {})
  assert.deepEqual(await readChannelState({ dshHome: await makeHome({ accounts: '不是数组' }) }), {})
  assert.deepEqual(
    await readChannelState({ dshHome: 'x', io: { readFile: async () => { throw new Error('EACCES') } } }),
    {},
  )
})

test('readChannelState：同一 provider 多条账号取 expiresAt 最大的那条；禁用账号不顶掉启用的', async () => {
  const home = await makeHome({
    accounts: [
      account('trae', NOW + DAY, { id: 'trae-old' }),
      account('trae', NOW + 30 * DAY, { id: 'trae-new' }),
      account('trae', NOW + 90 * DAY, { id: 'trae-disabled', enabled: false }),
      account('buddy', NOW + 5 * DAY, { id: 'buddy-a', enabled: false }),
      account('buddy', NOW + DAY, { id: 'buddy-b', enabled: false }),
    ],
  })
  const state = await readChannelState({ dshHome: home })
  assert.equal(state.trae.id, 'trae-new', '取启用账号里最晚到期的那条')
  assert.equal(state.trae.expiresAt, NOW + 30 * DAY)
  assert.equal(state.trae.enabled, true)
  // 一条启用的都没有：保留一条 enabled:false 的记录，好让上层说出"已禁用"而不是"未接入"
  assert.equal(state.buddy.enabled, false)
  assert.equal(state.buddy.id, 'buddy-a', '禁用账号里也取最晚到期的那条')
})

test('resolveDshHome：先 env.DSH_HOME，没有就 os.homedir()/.dsh', () => {
  assert.equal(resolveDshHome({ DSH_HOME: '  D:\\自定义\\home  ' }), path.resolve('D:\\自定义\\home'))
  assert.equal(resolveDshHome({}), path.join(homedir(), '.dsh'))
  assert.equal(resolveDshHome({ DSH_HOME: '   ' }), path.join(homedir(), '.dsh'), '空白值当没写')
})

// ───────────────────────── 挑渠道 ─────────────────────────

const futureState = Object.freeze({
  codearts: { enabled: true, expiresAt: NOW + DAY, id: 'codearts-1' },
  trae: { enabled: true, expiresAt: NOW + 13 * DAY, id: 'trae-1' },
  buddy: { enabled: true, expiresAt: NOW + 27 * DAY, id: 'buddy-1' },
})

test('pickChannel：全可用 → 取候选链第一个（最省的那条）', () => {
  assert.equal(pickChannel(['codearts', 'trae', 'buddy'], futureState, NOW), 'codearts')
  assert.equal(pickChannel(['trae', 'buddy'], futureState, NOW), 'trae')
  assert.equal(pickChannel(['buddy'], futureState, NOW), 'buddy')
})

test('pickChannel：第一个过期就跳过，取下一个可用的', () => {
  const state = { ...futureState, codearts: { ...futureState.codearts, expiresAt: NOW - 1 } }
  assert.equal(pickChannel(['codearts', 'trae', 'buddy'], state, NOW), 'trae')
  // 恰好等于 now 也算过期（expiresAt > now 才算可用）
  const exactly = { ...futureState, codearts: { ...futureState.codearts, expiresAt: NOW } }
  assert.equal(pickChannel(['codearts'], exactly, NOW), undefined)
})

test('pickChannel：全过期 / 没接入 → undefined（上层回落到兜底 provider）', () => {
  const expired = {
    codearts: { enabled: true, expiresAt: NOW - HOUR, id: 'a' },
    trae: { enabled: true, expiresAt: NOW - DAY, id: 'b' },
  }
  assert.equal(pickChannel(['codearts', 'trae', 'buddy'], expired, NOW), undefined)
  // 空对象 = 这台机器没装 our-free-model
  assert.equal(pickChannel(['codearts', 'trae', 'buddy'], {}, NOW), undefined)
  assert.equal(pickChannel(['codearts'], undefined, NOW), undefined)
  assert.equal(pickChannel([], futureState, NOW), undefined)
  assert.equal(pickChannel('不是数组', futureState, NOW), undefined)
})

test('pickChannel：enabled:false 跳过', () => {
  const state = { ...futureState, codearts: { ...futureState.codearts, enabled: false } }
  assert.equal(pickChannel(['codearts', 'trae'], state, NOW), 'trae')
  // 只有它一条且被禁用 → 没有可用的
  assert.equal(pickChannel(['codearts'], state, NOW), undefined)
})

test('pickChannel：拉黑窗口内的渠道跳过；explainPick 说得出每个候选项为什么被跳过', () => {
  const failures = createFailureBlacklist({ now: () => NOW })
  failures.fail('codearts')
  const options = { isBlacklisted: (provider, at) => failures.isBlacklisted(provider, at) }
  assert.equal(pickChannel(['codearts', 'trae'], futureState, NOW, options), 'trae')

  const report = explainPick(['codearts', 'buddy'], {}, NOW)
  assert.equal(report.provider, undefined)
  assert.deepEqual(report.skipped.map((item) => item.provider), ['codearts', 'buddy'])
  assert.match(describeSkipped(report.skipped), /未接入/)
  const expired = { codearts: { enabled: true, expiresAt: NOW - 1 } }
  assert.match(describeSkipped(explainPick(['codearts'], expired, NOW).skipped), /额度已过期/)
  assert.match(describeSkipped(explainPick(['codearts'], { codearts: { enabled: false, expiresAt: NOW + DAY } }, NOW).skipped), /已禁用/)
  assert.match(describeProvider('codearts'), /benefit/)
  assert.equal(describeProvider('trae'), 'trae（签到积分）')
  assert.equal(describeProvider(undefined), '?')
})

// ───────────────────────── 失败拉黑窗口 ─────────────────────────

test('createFailureBlacklist：10 分钟内跳过，窗口过了自动恢复', () => {
  const failures = createFailureBlacklist()
  assert.equal(failures.isBlacklisted('trae', NOW), false, '没失败过就不拉黑')
  failures.fail('trae', NOW)
  assert.equal(failures.isBlacklisted('trae', NOW + 1), true)
  assert.equal(failures.isBlacklisted('trae', NOW + 10 * 60_000 - 1), true, '差 1 毫秒还在窗口里')
  assert.equal(failures.isBlacklisted('trae', NOW + 10 * 60_000), false, '整 10 分钟就恢复')
  assert.equal(failures.size(), 0, '恢复时顺手删记录，不让 Map 无限长')
  // 其他渠道不受影响；空 provider / 非字符串一律忽略
  failures.fail('buddy', NOW)
  assert.equal(failures.isBlacklisted('trae', NOW), false)
  failures.fail('', NOW)
  failures.fail(undefined, NOW)
  assert.equal(failures.size(), 1)
  assert.deepEqual(Object.keys(failures.snapshot(NOW)), ['buddy'])
  assert.equal(failures.prune(NOW + 10 * 60_000), 0)
})

test('isTransientFailure：限流 / 请求被拒 / 5xx / 额度用尽算；AUTH / 主动打断 / 正常收尾不算', () => {
  assert.equal(isTransientFailure({ kind: 'error', error: { code: 'RATE_LIMIT' } }), true)
  assert.equal(isTransientFailure({ kind: 'error', error: { code: 'INVALID_REQUEST' } }), true)
  assert.equal(isTransientFailure({ kind: 'error', error: { code: 'SERVER', status: 503 } }), true)
  assert.equal(isTransientFailure({ kind: 'error', error: { code: 'QUOTA' } }), true)
  assert.equal(isTransientFailure({ kind: 'error', error: { status: 429 } }), true)
  assert.equal(isTransientFailure({ kind: 'error', error: { status: 500 } }), true)
  assert.equal(isTransientFailure({ kind: 'error', error: { code: 'HTTP_502' } }), true)
  assert.equal(isTransientFailure({ kind: 'error', error: { message: 'Rate limit exceeded, please retry' } }), true)
  // Agent 侧直接给 Error 对象（index.js 会把它包成 { kind: 'error', error }）
  const live = Object.assign(new Error('too many requests'), { code: 'RATE_LIMIT' })
  assert.equal(isTransientFailure({ kind: 'error', error: live }), true)

  assert.equal(isTransientFailure({ kind: 'completed' }), false)
  assert.equal(isTransientFailure({ kind: 'aborted', reason: { kind: 'user' } }), false)
  assert.equal(isTransientFailure({ kind: 'error', error: { code: 'AUTH', status: 401 } }), false, '账号要重新登录，不是渠道临时不行')
  assert.equal(isTransientFailure({ kind: 'error', error: { code: 'ABORTED' } }), false)
  assert.equal(isTransientFailure({ kind: 'error', error: { status: 400 } }), false)
  assert.equal(isTransientFailure(undefined), false)
  assert.equal(isTransientFailure('不是对象'), false)
  assert.equal(isTransientFailure({ get error() { throw new Error('boom') } }), false, '判不出来就放行')
})

// ───────────────────────── 带缓存的读取器 ─────────────────────────

test('createChannelReader：缓存期内不重复读盘，超过 TTL 才重读；读失败降级成空状态、不抛', async () => {
  let reads = 0
  let clock = NOW
  let payload = JSON.stringify({ accounts: [account('trae', NOW + DAY)] })
  const io = {
    readFile: async () => {
      reads += 1
      if (payload instanceof Error) throw payload
      return payload
    },
  }
  const reader = createChannelReader({ dshHome: '/whatever', io, now: () => clock, ttlMs: CHANNEL_STATE_TTL_MS })
  const first = await reader.current()
  assert.equal(first.trae.enabled, true)
  assert.equal(reads, 1)

  await reader.current()
  await reader.current()
  assert.equal(reads, 1, '缓存期内（60 秒）不重复读盘')

  // codearts 的 token 每天刷新：过期后必须能被子智能体观察到
  payload = JSON.stringify({ accounts: [account('codearts', NOW + DAY), account('trae', NOW + DAY)] })
  clock += CHANNEL_STATE_TTL_MS - 1
  await reader.current()
  assert.equal(reads, 1, '还差 1 毫秒，仍然用缓存')
  clock += 1
  const refreshed = await reader.current()
  assert.equal(reads, 2, '超过 TTL 重读一次')
  assert.equal(refreshed.codearts.enabled, true)

  // 读失败（io 抛错）→ 不抛，降级成"没有状态"（上层回落到兜底 provider）
  payload = new Error('EACCES')
  clock += CHANNEL_STATE_TTL_MS
  const afterFailure = await reader.current()
  assert.deepEqual(afterFailure, {})
  assert.deepEqual(reader.peek(), {})
})
