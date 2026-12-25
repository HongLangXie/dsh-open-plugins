// 符号级兼容判定（compat-probe.js）的测试：纯函数 + 本机 asar 真读。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  namedDshImports, exportedNames, judgeSymbols, describeVerdict, probeAgainstAsar,
  readAsarIndex, installedDshPackages, packageEntryText,
} from '../src/compat-probe.js'
import { asarTargets } from '../src/compat.js'

test('namedDshImports：只认具名导入的 @deepseek-ai 包', () => {
  const src = [
    'import { defineTool, type ToolDef } from "@deepseek-ai/dsh-tools"',
    "import { a as b, c } from '@deepseek-ai/dsh-llm'",
    'import z from "@deepseek-ai/schemastery"',
    'import { local } from "./local.js"',
    'import * as ns from "@deepseek-ai/cordis"',
  ].join('\n')
  const map = namedDshImports(src)
  assert.deepEqual([...map.get('@deepseek-ai/dsh-tools')], ['defineTool'])
  assert.deepEqual([...map.get('@deepseek-ai/dsh-llm')], ['a', 'c'])
  assert.equal(map.has('@deepseek-ai/schemastery'), false, '默认导入不算具名')
  assert.equal(map.has('@deepseek-ai/cordis'), false, '命名空间导入不算具名')
})

test('exportedNames：认得 export {…} 与 export function/class/const', () => {
  const names = exportedNames([
    'export { a, b as c };',
    'export function fn() {}',
    'export class K {}',
    'export const X = 1',
    'export async function afn() {}',
    'const notExported = 1',
  ].join('\n'))
  for (const name of ['a', 'c', 'fn', 'K', 'X', 'afn']) assert.ok(names.has(name), name)
  assert.equal(names.has('notExported'), false)
})

test('judgeSymbols：包缺 / 符号缺 / 全在 / 没导入 四种结论', () => {
  const packages = new Set(['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-llm'])
  const entryTextOf = (pkg) => (pkg === '@deepseek-ai/dsh-tools' ? 'export { defineTool }' : 'export const other = 1')
  const imports = new Map([
    ['@deepseek-ai/dsh-tools', new Set(['defineTool'])],
  ])
  const ok = judgeSymbols({ name: 'x', imports, packages, entryTextOf })
  assert.equal(ok.verdict, 'symbols-ok')
  assert.match(describeVerdict(ok), /静态符号齐全/)

  const missingSymbol = judgeSymbols({
    name: 'x',
    imports: new Map([['@deepseek-ai/dsh-llm', new Set(['gone'])]])
    , packages,
    entryTextOf,
  })
  assert.equal(missingSymbol.verdict, 'missing-symbols')
  assert.match(describeVerdict(missingSymbol), /已没有它用的导出/)

  const missingPkg = judgeSymbols({
    name: 'x',
    imports: new Map([['@deepseek-ai/dsh-shell', new Set(['run'])]]),
    packages,
    entryTextOf,
  })
  assert.equal(missingPkg.verdict, 'missing-packages')

  const none = judgeSymbols({ name: 'x', imports: new Map(), packages, entryTextOf })
  assert.equal(none.verdict, 'no-dsh-imports')
  assert.match(describeVerdict(none), /判不出风险/)
})

test('probeAgainstAsar：没有 asar 就返回 null（不编结论）', () => {
  assert.equal(probeAgainstAsar({ asarPath: 'D:/不存在/app.asar', plugins: [] }), null)
})

test('probeAgainstAsar：本机 DSH 安装包可读时，真实包清单与入口都能取到', { skip: !asarTargets()[0] }, () => {
  const target = asarTargets()[0]
  const index = readAsarIndex(target.asarPath)
  try {
    const packages = installedDshPackages(index)
    assert.ok(packages.size > 100, `安装包里的 @deepseek-ai 包应有上百个，实际 ${packages.size}`)
    assert.ok(packages.has('@deepseek-ai/dsh-tools'))
    const entry = packageEntryText(index, '@deepseek-ai/dsh-tools')
    assert.ok(entry && entry.text.includes('export'), '应能读到 dsh-tools 的入口产物')
  } finally {
    // 句柄由 readAsarIndex 打开；这里只需要它可读，不必保留
  }
})
