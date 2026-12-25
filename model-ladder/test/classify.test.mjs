/**
 * `classify()` 的行为测试：五档各一例 + 边界 + 冲突次序。
 *
 * 这一层是纯函数，所以测试写得很死：判定变了，就是"规则变了"，必须有人来看一眼。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { classify } from '../src/classify.js'
import { normalizeClassify } from '../src/settings.js'

const OPTIONS = normalizeClassify()

test('五档各一例：机械 / 简单 / 常规 / 复杂 / 疑难', () => {
  // 机械：命中机械关键词，短文本
  const mechanical = classify({ text: '把 src/a.js 里的 foo 改名成 bar' }, OPTIONS)
  assert.equal(mechanical.tier, 'mechanical')
  assert.match(mechanical.reason, /机械关键词/)

  // 简单：短文本、没有关键词
  const simple = classify({ text: '读一下 package.json，告诉我 version 是多少' }, OPTIONS)
  assert.equal(simple.tier, 'simple')
  assert.match(simple.reason, /简单档/)

  // 常规：超过简单上限、没到复杂下限
  const normalText = '请按下面的需求实现这个功能。'.repeat(30)
  const normal = classify({ text: normalText }, OPTIONS)
  assert.equal(normal.chars, Array.from(normalText).length)
  assert.ok(normal.chars > 200 && normal.chars < 1200)
  assert.equal(normal.tier, 'normal')

  // 复杂：命中一个复杂关键词
  const complex = classify({ text: '把 b 模块重构成新的接口，再补测试' }, OPTIONS)
  assert.equal(complex.tier, 'complex')
  assert.deepEqual(complex.complexHits, ['重构'])

  // 疑难：命中两个复杂关键词
  const hard = classify({ text: '做一次安全审计，顺带看看并发有没有问题' }, OPTIONS)
  assert.equal(hard.tier, 'hard')
  assert.ok(hard.complexHits.length >= 2)
})

test('边界：空文本按常规档（判不出来别装懂）', () => {
  for (const text of ['', '   ', '\n\t ']) {
    const result = classify({ text }, OPTIONS)
    assert.equal(result.tier, 'normal')
    assert.equal(result.chars, 0)
    assert.match(result.reason, /没有任务文本/)
  }
  // 连 text 都不给
  assert.equal(classify({}, OPTIONS).tier, 'normal')
  assert.equal(classify(undefined, OPTIONS).tier, 'normal')
})

test('边界：长度阈值是闭区间（200 仍是简单，201 变常规）', () => {
  assert.equal(classify({ text: 'a'.repeat(200) }, OPTIONS).tier, 'simple')
  assert.equal(classify({ text: 'a'.repeat(201) }, OPTIONS).tier, 'normal')
  assert.equal(classify({ text: 'a'.repeat(1199) }, OPTIONS).tier, 'normal')
  assert.equal(classify({ text: 'a'.repeat(1200) }, OPTIONS).tier, 'complex')
  assert.equal(classify({ text: 'a'.repeat(3999) }, OPTIONS).tier, 'complex')
  assert.equal(classify({ text: 'a'.repeat(4000) }, OPTIONS).tier, 'hard')
})

test('超长文本按码点计（中文一个字算一个，不是 UTF-16 两字节）', () => {
  const result = classify({ text: '中'.repeat(4000) }, OPTIONS)
  assert.equal(result.chars, 4000)
  assert.equal(result.tier, 'hard')
})

test('关键词冲突：复杂关键词压过机械关键词（"批量重构"是重构）', () => {
  const result = classify({ text: '批量重构这十个文件' }, OPTIONS)
  assert.equal(result.tier, 'complex')
  assert.deepEqual(result.mechanicalHits, ['批量'])
  assert.deepEqual(result.complexHits, ['重构'])
})

test('机械档不吃工具调用次数的上调（批量改名一百次也还是机械活）', () => {
  const result = classify({ text: '批量改名', toolCalls: 100 }, OPTIONS)
  assert.equal(result.tier, 'mechanical')
})

test('工具调用次数只上调、不下调', () => {
  const short = '读一下 package.json'
  assert.equal(classify({ text: short, toolCalls: 10 }, OPTIONS).tier, 'simple')
  const complex = classify({ text: short, toolCalls: 24 }, OPTIONS)
  assert.equal(complex.tier, 'complex')
  assert.match(complex.reason, /上调到复杂档/)
  const hard = classify({ text: short, toolCalls: 60 }, OPTIONS)
  assert.equal(hard.tier, 'hard')
  assert.match(hard.reason, /上调到疑难档/)
  // 负数/非数字当 0
  assert.equal(classify({ text: short, toolCalls: -5 }, OPTIONS).toolCalls, 0)
  assert.equal(classify({ text: short, toolCalls: '30' }, OPTIONS).toolCalls, 0)
})

test('阈值与关键词可配置：关键词为空数组时不再命中', () => {
  const options = normalizeClassify({ simpleMaxChars: 10, mechanicalKeywords: [] })
  assert.equal(classify({ text: '改名' }, options).tier, 'simple')
  assert.equal(classify({ text: '一二三四五六七八九十十一' }, options).tier, 'normal')
})

test('返回的判定可解释（理由里必须带上判据，不是一句"复杂"）', () => {
  const result = classify({ text: '把模块重构成新接口' }, OPTIONS)
  assert.equal(typeof result.reason, 'string')
  assert.ok(result.reason.length > 8)
  assert.match(result.reason, /重构/)
  // 证据字段是副本，改它不会污染关键词表
  result.complexHits.push('假的')
  assert.deepEqual(classify({ text: '重构' }, OPTIONS).complexHits, ['重构'])
})
