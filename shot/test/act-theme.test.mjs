/**
 * shot/test/act-theme.test.mjs —— `shot_act` 的 `theme` 动作（日夜两档令牌）。
 *
 * 从 `act.test.mjs` 拆出来的：那个文件已经顶到 599/600 行（仓库硬闸门），
 * 再往里加就该拆了 —— 拆的是文件，不是覆盖面。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { assertLossless, makeHarness, makePage } from './helpers-act.mjs'
test('动作 · theme 换主题走三件套；scheme 非法只让那步失败', async () => {
  // 为什么钉这条：`theme` 是"验日夜两档都看得见"的唯一路径，
  // 而 `--dsw-alias-*` 令牌只认三件套（`data-ds-theme-source` / `colorScheme` / `data-ds-dark-theme`）。
  // 换成 `Emulation.setEmulatedMedia` 就静默失效——日夜两张图会长得一模一样，还报 ok。
  const page = makePage({ text: 'abc' })
  const h = makeHarness(page)
  const result = await h.run({ actions: [{ type: 'theme', scheme: 'light' }, { type: 'theme', scheme: 'nope' }] })
  assert.equal(result.ok, false, '第 2 步 scheme 非法，整次不该 ok:true')
  assert.deepEqual(result.steps.map((step) => step.ok), [true, false])
  assert.match(result.steps[0].detail, /light/)
  assert.match(result.steps[1].detail, /scheme/)
  const themed = h.evaluations.filter((expression) => expression.includes('data-ds-theme-source'))
  assert.equal(themed.length, 1, '只有合法那步真的切了主题')
  assert.match(themed[0], /"light"/)
  assertLossless(result)
})

