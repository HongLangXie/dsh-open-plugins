/**
 * 设置（`src/settings.js`）的测试：**清理触发方式怎么落盘、间隔档位怎么夹取**。
 *
 * 两件事最容易出错，且错了不会有任何报错：
 * 1. 设置文件的**形态**——必须是 `<DSH_HOME>/residue/settings.json` 这个**裸 JSON 对象**
 *    （套一层信封、或写进工作区，都会让"配置到底存哪了"变成谜）；
 * 2. 间隔的**下限**——定时动作允许的最低触发频率是**一天**（原则 7：不许秒级/分钟级轮询），
 *    低于一天的输入必须被夹到一天，而不是照单全收。
 *
 * 跑法：node --test test/settings.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MIN_GAP_MS } from '../src/schedule.js'
import {
  DEFAULT_SETTINGS,
  INTERVAL_TIERS,
  MIN_INTERVAL_DAYS,
  loadSettings,
  mergeConfig,
  normalizeIntervalDays,
  normalizeSettings,
  pluginDir,
  readSettings,
  runsDir,
  settingsFile,
  stateFile,
  writeSettings,
} from '../src/settings.js'

const makeTmp = () => mkdtemp(path.join(tmpdir(), 'residue-settings-'))

test('默认设置：**手动清理**（不配置就什么都不自动做）', () => {
  assert.deepEqual(DEFAULT_SETTINGS, { cleanTrigger: 'manual', cleanIntervalDays: 1 })
  assert.deepEqual(normalizeSettings(undefined), { cleanTrigger: 'manual', cleanIntervalDays: 1 })
  assert.deepEqual(normalizeSettings({}), { cleanTrigger: 'manual', cleanIntervalDays: 1 })
  // 认不出的触发方式回默认（不是抛错，也不是"当它开了"）
  assert.equal(normalizeSettings({ cleanTrigger: 'SYSTEM' }).cleanTrigger, 'manual')
  assert.equal(normalizeSettings({ cleanTrigger: 'scheduled' }).cleanTrigger, 'scheduled')
  // 不认识的字段丢掉
  assert.ok(!Object.hasOwn(normalizeSettings({ 恶意字段: 1 }), '恶意字段'))
})

test('间隔档位：**低于一天一律夹到一天**，且只认 1 / 3 / 7 三档', () => {
  // 下限：这是原则 7 的落点——不许出现"每小时清一次"这种配置
  assert.equal(MIN_INTERVAL_DAYS, 1)
  for (const raw of [0, 0.5, 0.99, -1, -999, '0.2']) {
    assert.equal(normalizeIntervalDays(raw), 1, `${raw} 必须被夹到一天`)
  }
  // 三档之间夹取
  assert.equal(normalizeIntervalDays(1), 1)
  assert.equal(normalizeIntervalDays(1.9), 1)
  assert.equal(normalizeIntervalDays(2), 3)
  assert.equal(normalizeIntervalDays(3), 3)
  assert.equal(normalizeIntervalDays(4.9), 3)
  assert.equal(normalizeIntervalDays(5), 7)
  assert.equal(normalizeIntervalDays(30), 7, '超过最大档也夹到最大档，而不是照收')
  // 非数字回默认
  assert.equal(normalizeIntervalDays(undefined), 1)
  assert.equal(normalizeIntervalDays(null), 1)
  assert.equal(normalizeIntervalDays(''), 1)
  assert.equal(normalizeIntervalDays('abc'), 1)
  // 产出永远是合法档位
  for (const raw of [0, 1, 2, 3, 4, 5, 6, 7, 8, 100, '3']) {
    assert.ok(INTERVAL_TIERS.includes(normalizeIntervalDays(raw)), `${raw} → ${normalizeIntervalDays(raw)} 不是档位`)
  }
  // 定时器"看一眼"的周期不能小于一天的硬下限（真正的门是 MIN_GAP_MS，这里只是守住"不许分钟级轮询"）
  assert.equal(MIN_GAP_MS, 24 * 60 * 60 * 1000, '两次自动清理之间的硬性最短间隔必须是一天')
})

test('落盘：<DSH_HOME>/residue/settings.json 是一个**裸 JSON 对象**，改完能读回', async () => {
  const home = await makeTmp()
  try {
    // 还没写过 → 就是默认值（读不到不是错误）
    assert.deepEqual(await readSettings(home), { cleanTrigger: 'manual', cleanIntervalDays: 1 })

    const saved = await writeSettings(home, { cleanTrigger: 'scheduled', cleanIntervalDays: 3 })
    assert.deepEqual(saved, { cleanTrigger: 'scheduled', cleanIntervalDays: 3 })
    assert.deepEqual(await readSettings(home), { cleanTrigger: 'scheduled', cleanIntervalDays: 3 })

    // 路径约定：都在 <DSH_HOME>/residue/ 下（**不落工作区**）
    assert.equal(settingsFile(home), path.join(home, 'residue', 'settings.json'))
    assert.equal(stateFile(home), path.join(home, 'residue', 'schedule-state.json'))
    assert.equal(runsDir(home), path.join(home, 'residue', 'runs'))
    assert.equal(pluginDir(home), path.join(home, 'residue'))

    // 形态：**裸 JSON 对象**（不是 { value: ... } 那种信封），且无 BOM
    const raw = await readFile(settingsFile(home))
    assert.notEqual(raw[0], 0xef, '不许有 UTF-8 BOM')
    assert.equal(String.fromCharCode(raw[0]), '{', '第一层必须就是那个对象')
    const parsed = JSON.parse(raw.toString('utf8'))
    assert.deepEqual(Object.keys(parsed).sort(), ['cleanIntervalDays', 'cleanTrigger'])
    assert.ok(!/token/i.test(raw.toString('utf8')), '设置文件里不该出现任何令牌字段')

    // 补丁写入：只改一个字段，另一个保持
    await writeSettings(home, { cleanIntervalDays: 7 })
    assert.deepEqual(await readSettings(home), { cleanTrigger: 'scheduled', cleanIntervalDays: 7 })
    // 超过档位/低于下限的输入在写盘时就已夹好
    await writeSettings(home, { cleanIntervalDays: 0.1 })
    assert.equal((await readSettings(home)).cleanIntervalDays, 1)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('loadSettings / mergeConfig：盘上的优先，profile 只兜底', async () => {
  const home = await makeTmp()
  try {
    // 盘上什么都没有 → 吃 profile 的兜底
    assert.deepEqual(await loadSettings(home, { cleanTrigger: 'scheduled', cleanIntervalDays: 3 }),
      { cleanTrigger: 'scheduled', cleanIntervalDays: 3 })

    // 盘上写了 → 压过 profile（**不能**因为值是"默认的那一个"就当没写）
    await writeSettings(home, { cleanTrigger: 'manual', cleanIntervalDays: 1 })
    assert.deepEqual(await loadSettings(home, { cleanTrigger: 'scheduled', cleanIntervalDays: 7 }),
      { cleanTrigger: 'manual', cleanIntervalDays: 1 })

    assert.deepEqual(mergeConfig({ cleanTrigger: 'scheduled' }, { cleanTrigger: 'manual', cleanIntervalDays: 3 }),
      { cleanTrigger: 'scheduled', cleanIntervalDays: 3 }, '没提到的字段用兜底值')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
