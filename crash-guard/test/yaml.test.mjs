/**
 * `isValidPatchList()` 的单测：只验结构判据，不碰真实 profile。
 *
 * 每条用例都对应一个**真会让宿主抛错**的形状（或一个必须放行的真实形状）。
 * 判据的来历见 `src/yaml.js` 顶部注释与 `src/profile.js` 的 `restorePatch()`。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { isValidPatchList } from '../src/yaml.js'

/** 一段真实形状的 patch（与插件自己的 cordis.patch.yml 同形）。 */
const REAL_PATCH = `# crash-guard bundle patch: one loader row.
# id 与目录名一致，发布后不要改（profile 按 id 覆盖配置）。
- insert:
    - id: crash-guard
      name: dsh-plugin-crash-guard
`

/** 断言通过，并给出可读的失败信息。 */
function assertOk(text, label) {
  const result = isValidPatchList(text)
  assert.equal(result.ok, true, `${label} 应该通过，实际被拒：${result.reason}`)
  assert.equal(result.reason, '')
}

/** 断言拒绝，并检查原因里带上了期望的关键词。 */
function assertRejected(text, pattern, label) {
  const result = isValidPatchList(text)
  assert.equal(result.ok, false, `${label} 应该被拒，实际通过了`)
  assert.ok(result.reason.length > 0, `${label} 被拒时必须给出 reason`)
  if (pattern) assert.match(result.reason, pattern, `${label} 的 reason 不对：${result.reason}`)
}

// ---------------------------------------------------------------------------
// 必须放行的真实形状
// ---------------------------------------------------------------------------

test('真实 patch（- insert: + 嵌套 id）通过', () => {
  assertOk(REAL_PATCH, '真实 patch')
})

test('仓库里那份 cordis.patch.yml 本身通过', async () => {
  const text = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assertOk(text, '仓库自带的 cordis.patch.yml')
})

test('BOM 开头的 patch 通过（Windows 记事本会加 BOM）', () => {
  assertOk(`\uFEFF${REAL_PATCH}`, '带 BOM 的 patch')
})

test('- insert: 形式通过', () => {
  assertOk('- insert:\n    - id: crash-guard\n      name: dsh-plugin-crash-guard\n', '- insert: 形式')
})

test('- merge: 形式通过', () => {
  assertOk('- merge:\n    id: ui-settings\n    config:\n      enabled: false\n', '- merge: 形式')
})

test('- id: 形式通过（单条目、无嵌套）', () => {
  assertOk('- id: ui-settings\n  name: "@deepseek-ai/dsh-client-ui-settings"\n', '- id: 形式')
})

test('!!js 多行块通过（块里的引号与括号不算结构）', () => {
  const text = [
    '- id: ui-settings',
    '  name: "@deepseek-ai/dsh-client-ui-settings"',
    '  config: !!js >',
    '    return {',
    '      enabled: false,',
    '      note: "don\'t panic",',
    '      list: [1, 2, 3]',
    '    }',
    '',
  ].join('\n')
  assertOk(text, '!!js 多行块')
})

test('块标量（key: |）通过', () => {
  assertOk('- id: x\n  config: |\n    a: "未闭合的引号在块里不算结构\n    b: [1, 2\n', '块标量')
})

// ---------------------------------------------------------------------------
// 行内数组：`[]` 是宿主认可的合法形状（模板就是它），`[1,2,3]` 不是
// ---------------------------------------------------------------------------

test('[] 通过，且 entries 为 0（形状合法、零条目）', () => {
  const result = isValidPatchList('[]')
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.entries, 0)
})

test('注释头 + [] 通过（真实 profile 里 43 份备份就是这个形状）', () => {
  const result = isValidPatchList('# profile patch layer\n# 由宿主生成\n\n[]\n')
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.entries, 0)
})

test('[ ] 通过，entries 为 0', () => {
  const result = isValidPatchList('[ ]\n')
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.entries, 0)
})

test('[{id: x}] 通过，entries 为 1', () => {
  const result = isValidPatchList('[{ id: x, name: foo }]\n')
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.entries, 1)
})

test('[1,2,3] 拒绝（元素不是 mapping）', () => {
  assertRejected('[1,2,3]\n', /不是 mapping/, '[1,2,3]')
})

test('[{name: foo}] 拒绝（元素没有 id/insert/merge）', () => {
  assertRejected('[{ name: foo }]\n', /id \/ insert \/ merge/, '缺 patch 键的行内元素')
})

test('[] 之后还有内容拒绝', () => {
  assertRejected('[]\n- id: x\n', /之后还有内容/, '[] 后接内容')
})

test('块列表的 entries 是顶层条目数', () => {
  const result = isValidPatchList('- id: a\n- id: b\n')
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.entries, 2)
})

// ---------------------------------------------------------------------------
// 必须拒绝的形状（旧判据会放过它们）
// ---------------------------------------------------------------------------

test('空文件拒绝', () => {
  assertRejected('', /空|注释/, '空文件')
})

test('只有注释拒绝', () => {
  assertRejected('# 只有注释\n# 还是注释\n\n', /空|注释/, '只有注释')
})

test('--- 文档分隔符拒绝', () => {
  assertRejected('---\n- id: x\n', /顶层不是 YAML 列表/, '---')
})

test('纯标量列表 - foo 拒绝', () => {
  assertRejected('- foo\n', /纯标量|mapping/, '- foo')
})

test('markdown 列表拒绝', () => {
  assertRejected('- 第一项\n- 第二项\n- 第三项\n', /纯标量|mapping/, 'markdown 列表')
})

test('有 mapping 但没有 id/insert/merge 键拒绝', () => {
  assertRejected('- name: foo\n  version: 1\n', /id \/ insert \/ merge/, '缺 patch 键')
})

test('截断：尾部悬空 key 拒绝', () => {
  const text = '- id: ui-settings\n  name: "@deepseek-ai/dsh-client-ui-settings"\n  config:\n'
  assertRejected(text, /悬空的 key|截断/, '尾部悬空 key')
})

test('截断：真实 patch 停在半截拒绝', () => {
  const text = '- insert:\n    - id: crash-guard\n      name: dsh-plugin-crash-guard\n      config:\n'
  assertRejected(text, /悬空的 key|截断/, '真实 patch 截断')
})

test('未闭合的双引号拒绝', () => {
  assertRejected('- id: x\n  name: "@deepseek-ai/dsh-client-ui-settings\n', /未闭合的引号/, '未闭合双引号')
})

test('未闭合的单引号拒绝', () => {
  assertRejected("- id: x\n  name: 'abc\n", /未闭合的引号/, '未闭合单引号')
})

test('未闭合的方括号拒绝', () => {
  assertRejected('- id: x\n  config: [1, 2\n', /未闭合的括号/, '未闭合方括号')
})

test('未闭合的花括号拒绝', () => {
  assertRejected('- id: x\n  config: {a: 1\n', /未闭合的括号/, '未闭合花括号')
})

test('顶层出现非列表项内容拒绝', () => {
  assertRejected('- id: x\nname: y\n', /顶层出现了非列表项内容/, '顶层非列表项')
})

test('非字符串输入拒绝（不抛）', () => {
  assertRejected(null, /不是字符串/, 'null')
  assertRejected(undefined, /不是字符串/, 'undefined')
})
