/**
 * preface 按「多子任务档次」（关闭 / 加速 / 加急）裁剪常设指令的测试。
 *
 * 守三件事：
 *   ① 三个标记段各归各的档：关闭档只有"不适用"一句话；加速/加急各自保留对应措辞；
 *   ② 没有标记的老正文**原样注入**（这版升级不能把使用者的自定义正文弄变样），
 *      标记不配对时也绝不吞正文；
 *   ③ 档次读取器绝不抛、默认关闭、坏文件按关闭、旧 `{on:true}` 按加速。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  DELEGATION_END,
  DELEGATION_OFF_NOTICE,
  DELEGATION_START,
  RUSH_END,
  RUSH_START,
  SPEED_END,
  SPEED_START,
  applyLevels,
} from '../src/instructions.js'
import {
  createModeReader,
  isModeOn,
  levelOf,
  modeKeyOf,
  modesFilePath,
} from '../src/session-mode.js'

const BODY = [
  '## 常设指令',
  '',
  '前言一句。',
  '',
  DELEGATION_START,
  '1. 先拆后做，一次派够。',
  DELEGATION_END,
  SPEED_START,
  '（加速档）一般 2–3 片。',
  SPEED_END,
  RUSH_START,
  '（加急档）一次派够 3–6 片。',
  RUSH_END,
  '4. 直接做，不反复确认。',
].join('\n')

function tempModesFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preface-mode-'))
  return path.join(dir, 'delegate', 'sessions.json')
}

function writeModes(file, sessions) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions }, null, 0), 'utf8')
}

test('关闭档：只有一个"不适用"的句子，并行要求与两个档位段都不出现', () => {
  const text = applyLevels(BODY, 'off')
  assert.ok(text.includes(DELEGATION_OFF_NOTICE))
  assert.doesNotMatch(text, /先拆后做/)
  assert.doesNotMatch(text, /2–3 片/)
  assert.doesNotMatch(text, /3–6 片/)
  assert.doesNotMatch(text, /delegation:|speed:|rush:/)
  assert.match(text, /前言一句/)
  assert.match(text, /直接做/, '标记之外的正文一个字都不能少')
})

test('加速档：通用段 + 加速段；加急段被删掉', () => {
  const text = applyLevels(BODY, 'speed')
  assert.match(text, /先拆后做/)
  assert.match(text, /2–3 片/)
  assert.doesNotMatch(text, /3–6 片/)
  assert.doesNotMatch(text, /delegation:|speed:|rush:/)
  assert.doesNotMatch(text, /不适用/)
})

test('加急档：通用段 + 加急段；加速段被删掉', () => {
  const text = applyLevels(BODY, 'rush')
  assert.match(text, /先拆后做/)
  assert.match(text, /3–6 片/)
  assert.doesNotMatch(text, /2–3 片/)
  assert.doesNotMatch(text, /delegation:|speed:|rush:/)
})

test('没有标记的正文原样返回（兼容老文件 / 完全自定义的正文）', () => {
  const plain = '## 只有一段\n\n随便写的东西。'
  assert.equal(applyLevels(plain, 'off'), plain)
  assert.equal(applyLevels(plain, 'speed'), plain)
  assert.equal(applyLevels(plain, 'rush'), plain)
  assert.equal(applyLevels('', 'speed'), '')
  assert.equal(applyLevels(undefined, 'rush'), '')
})

test('标记不配对时按"没有标记"处理，绝不吞掉正文', () => {
  const broken = `开头\n${DELEGATION_START}\n1. 半截`
  assert.equal(applyLevels(broken, 'off'), broken)
})

test('档次读取器：默认关闭；写盘后按 mtime 立刻看到；A/B 互不影响；旧 on 按加速', () => {
  const file = tempModesFile()
  const reader = createModeReader({ file })
  assert.equal(reader.level('session-a'), 'off', '文件不存在 = 全部关闭')
  assert.equal(modesFilePath({ DSH_HOME: 'C:\\dsh' }), path.join('C:\\dsh', 'delegate', 'sessions.json'))

  writeModes(file, { 'session-a': { level: 'rush', at: 1 } })
  assert.equal(reader.level('session-a'), 'rush', '文件变了要立刻看到（不能只读一次）')
  assert.equal(reader.level('session-b'), 'off')

  writeModes(file, { 'session-b': { level: 'speed', at: 2 } })
  assert.equal(reader.level('session-a'), 'off', '改回关闭后同一实例也要立刻看到')
  assert.equal(reader.level('session-b'), 'speed')

  writeModes(file, { 'session-old': { on: true, at: 3 } })
  assert.equal(reader.level('session-old'), 'speed', '旧格式按加速读')
})

test('档次读取器：坏文件 / 非法 id 一律按关闭，不抛', () => {
  const file = tempModesFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '不是 JSON', 'utf8')
  const lines = []
  const reader = createModeReader({ file, logger: { warn: (l) => lines.push(l) } })
  assert.equal(reader.level('session-a'), 'off')
  assert.equal(reader.level('../etc'), 'off')
  assert.equal(lines.filter((l) => l.includes('损坏')).length, 1)
})

test('modeKeyOf：子智能体跟父会话走（父子文本才能逐字节相同）', () => {
  assert.equal(modeKeyOf({ agent: { session: { id: 'top', header: { delegationDepth: 0 } } } }), 'top')
  assert.equal(
    modeKeyOf({ agent: { session: { id: 'child', header: { origin: 'subagent', parentSession: 'top' } } } }),
    'top',
  )
  assert.equal(modeKeyOf(undefined), undefined)
})

test('levelOf / isModeOn：把上下文与读取器接起来；拿不准一律关闭', () => {
  const file = tempModesFile()
  writeModes(file, { top: { level: 'rush', at: 1 }, other: { level: 'speed', at: 2 } })
  const reader = createModeReader({ file })
  const context = (id, extra = {}) => ({ agent: { session: { id, header: { delegationDepth: 0, ...extra } } } })

  assert.equal(levelOf(context('top'), reader), 'rush')
  assert.equal(levelOf(context('other'), reader), 'speed')
  assert.equal(levelOf(context('none'), reader), 'off')
  assert.equal(isModeOn(context('top'), reader), true)
  assert.equal(isModeOn(context('none'), reader), false)

  // 子智能体跟父级：父是加急 → 子也是加急（于是父子那段逐字节相同）。
  assert.equal(
    levelOf({ agent: { session: { id: 'child', header: { origin: 'subagent', parentSession: 'top' } } } }, reader),
    'rush',
  )
  assert.equal(levelOf(undefined, reader), 'off')
  assert.equal(levelOf(context('top'), undefined), 'off')
})
