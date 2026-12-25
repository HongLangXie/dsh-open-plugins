/**
 * client-guard 的判定单测。
 *
 * 覆盖四类：
 *   1. 认不认得出 client bundle（`exports["./client"]` 判据，含"同名但不是客户端半边"的反例）；
 *   2. `write` / `edit` 算出来的"写完内容"对不对（含 `$&` 替换陷阱、多处命中的歧义）；
 *   3. 好内容放行、坏内容拒绝（语法错 / 求值错 / factory 抛错 / inject 声明不存在的服务）；
 *   4. 边界：不是 client bundle 不拦、拿不准放行、pwsh 直写要拦、备份名不误伤。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'

import { clearPackageCache, clientBundleOf } from '../src/bundle.js'
import { decideWrite, nextContentOf } from '../src/decide.js'
import { checkSyntax, evaluateClientSource } from '../src/validate.js'

// 与 pnpm run check 用的是同一套 stub：这里直接引仓库里的那份，避免两份漂移。
const stubs = await import('../src/client-bundle-stubs.mjs')

/** 一个最小的、能被宿主加载的客户端 bundle。 */
const GOOD = `window.__ModuleLoader__.load({
  id: 'dsh-plugin-probe',
  factory(require) {
    const React = require('react')
    return {
      apply(ctx) {
        ctx.effect(() => {})
      },
    }
  },
})
`

let root

before(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'client-guard-test-'))
})

after(() => {
  rmSync(root, { recursive: true, force: true })
})

/** 造一个插件目录：`package.json` + `client.js`。 */
function makePlugin(dirName, { name = 'dsh-plugin-probe', client = GOOD, dshClient = true, exportTarget = './client.js' } = {}) {
  const dir = path.join(root, dirName)
  mkdirSync(dir, { recursive: true })
  const pkg = {
    name,
    version: '0.0.0',
    type: 'module',
    exports: { './client': { default: exportTarget } },
  }
  if (dshClient) pkg.dsh = { client: { platform: 'web' } }
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2))
  writeFileSync(path.join(dir, 'client.js'), client)
  clearPackageCache()
  return dir
}

describe('clientBundleOf：认不认得出客户端半边', () => {
  it('exports["./client"] 指向它 → 认出来，并带出包名', () => {
    const dir = makePlugin('ok')
    const bundle = clientBundleOf(path.join(dir, 'client.js'))
    assert.ok(bundle)
    assert.equal(bundle.name, 'dsh-plugin-probe')
    assert.equal(bundle.file.toLowerCase(), path.join(dir, 'client.js').toLowerCase())
  })

  it('最近的 package.json 没有 dsh.client → 不是客户端半边（youdao/src/client.js 那种服务端模块）', () => {
    const dir = makePlugin('server-side', { dshClient: false })
    assert.equal(clientBundleOf(path.join(dir, 'client.js')), null)
  })

  it('有 dsh.client 但 exports 指向别的文件 → 不是', () => {
    const dir = makePlugin('other-target', { exportTarget: './lib/client.js' })
    assert.equal(clientBundleOf(path.join(dir, 'client.js')), null)
  })

  it('普通源码文件 → 不是', () => {
    const dir = makePlugin('plain')
    assert.equal(clientBundleOf(path.join(dir, 'index.js')), null)
  })
})

describe('nextContentOf：算"写完之后是什么"', () => {
  it('write 直接取 content', () => {
    assert.equal(nextContentOf('write', { content: 'abc' }, '/x'), 'abc')
  })

  it('edit 做一次替换', () => {
    const dir = makePlugin('edit-once', { client: 'AAA\nBBB\n' })
    const file = path.join(dir, 'client.js')
    assert.equal(nextContentOf('edit', { old_string: 'BBB', new_string: 'CCC' }, file), 'AAA\nCCC\n')
  })

  it('edit 的 new_string 里带 $& 不会被当成替换模式', () => {
    const dir = makePlugin('edit-dollar', { client: 'AAA\n' })
    const file = path.join(dir, 'client.js')
    assert.equal(nextContentOf('edit', { old_string: 'AAA', new_string: '$&X' }, file), '$&X\n')
  })

  it('old_string 找不到 → undefined（交给工具自己报错）', () => {
    const dir = makePlugin('edit-miss', { client: 'AAA\n' })
    assert.equal(nextContentOf('edit', { old_string: 'ZZZ', new_string: 'Y' }, path.join(dir, 'client.js')), undefined)
  })

  it('多处命中且没开 replace_all → undefined（工具会报不唯一）', () => {
    const dir = makePlugin('edit-ambiguous', { client: 'A\nA\n' })
    assert.equal(nextContentOf('edit', { old_string: 'A', new_string: 'B' }, path.join(dir, 'client.js')), undefined)
  })

  it('replace_all 全替换', () => {
    const dir = makePlugin('edit-all', { client: 'A\nA\n' })
    assert.equal(
      nextContentOf('edit', { old_string: 'A', new_string: 'B', replace_all: true }, path.join(dir, 'client.js')),
      'B\nB\n',
    )
  })
})

describe('evaluateClientSource：与提交前闸门同判据', () => {
  it('好内容 → ok', () => {
    assert.equal(evaluateClientSource(GOOD, { expectedId: 'dsh-plugin-probe', stubs }).stage, 'ok')
  })

  it('语法错 → syntax', () => {
    assert.equal(evaluateClientSource('window.__ModuleLoader__.load({', { stubs }).stage, 'syntax')
  })

  it('求值期抛错 → load', () => {
    const source = 'throw new Error("半成品")\n'
    assert.equal(evaluateClientSource(source, { stubs }).stage, 'load')
  })

  it('factory 抛错 → factory', () => {
    const source = `window.__ModuleLoader__.load({ id: 'x', factory() { throw new Error('boom') } })\n`
    assert.equal(evaluateClientSource(source, { expectedId: 'x', stubs }).stage, 'factory')
  })

  it('id 与包名不一致 → load', () => {
    const source = `window.__ModuleLoader__.load({ id: 'wrong', factory() { return () => {} } })\n`
    assert.equal(evaluateClientSource(source, { expectedId: 'dsh-plugin-probe', stubs }).stage, 'load')
  })

  it('inject 声明宿主没有的服务 → factory', () => {
    const source = `window.__ModuleLoader__.load({ id: 'x', factory() { return { inject: ['nopeService'], apply() {} } } })\n`
    const result = evaluateClientSource(source, { expectedId: 'x', stubs })
    assert.equal(result.stage, 'factory')
    assert.match(String(result.error?.message), /nopeService/)
  })

  it('apply 同步抛错 → apply', () => {
    const source = `window.__ModuleLoader__.load({ id: 'x', factory() { return { apply() { throw new Error('apply boom') } } } })\n`
    assert.equal(evaluateClientSource(source, { expectedId: 'x', stubs }).stage, 'apply')
  })

  it('stub 缺失时 checkSyntax 只判语法', () => {
    assert.equal(checkSyntax(GOOD).stage, 'ok')
    assert.equal(checkSyntax('const = 1').stage, 'syntax')
  })
})

describe('decideWrite：闸门的最终判定', () => {
  it('好内容写入 client.js → 放行', () => {
    const dir = makePlugin('allow-good')
    const decision = decideWrite(
      { name: 'write', arguments: { file_path: path.join(dir, 'client.js'), content: GOOD } },
      { stubs },
    )
    assert.equal(decision.action, 'allow')
  })

  it('半成品写入 client.js → 拒绝，理由里带具体错误', () => {
    const dir = makePlugin('deny-broken')
    const decision = decideWrite(
      { name: 'write', arguments: { file_path: path.join(dir, 'client.js'), content: 'window.__ModuleLoader__.load({' } },
      { stubs },
    )
    assert.equal(decision.action, 'deny')
    assert.match(decision.reason, /拒绝写入/)
    assert.match(decision.reason, /语法编译/)
    assert.match(decision.reason, /HMR/)
  })

  it('edit 把好文件改成半成品 → 拒绝', () => {
    const dir = makePlugin('deny-edit')
    const decision = decideWrite(
      {
        name: 'edit',
        arguments: {
          file_path: path.join(dir, 'client.js'),
          old_string: 'factory(require) {',
          new_string: 'factory(require) { throw new Error("半成品")',
        },
      },
      { stubs },
    )
    assert.equal(decision.action, 'deny')
  })

  it('写普通源码 → 不拦', () => {
    const dir = makePlugin('plain-write')
    const decision = decideWrite(
      { name: 'write', arguments: { file_path: path.join(dir, 'index.js'), content: 'const = 1' } },
      { stubs },
    )
    assert.equal(decision.action, 'allow')
  })

  it('读文件（read）→ 不拦', () => {
    const dir = makePlugin('read-only')
    const decision = decideWrite({ name: 'read', arguments: { file_path: path.join(dir, 'client.js') } }, { stubs })
    assert.equal(decision.action, 'allow')
  })

  it('pwsh 用 Set-Content 直写 client.js → 拒绝', () => {
    const decision = decideWrite(
      { name: 'pwsh', arguments: { command: "Set-Content -Path plugins/x/client.js -Value 'broken'" } },
      { stubs },
    )
    assert.equal(decision.action, 'deny')
    assert.match(decision.reason, /write \/ edit/)
  })

  it('pwsh 备份 client.js.bak → 不误伤', () => {
    const decision = decideWrite(
      { name: 'pwsh', arguments: { command: 'Set-Content -Path plugins/x/client.js.bak -Value "x"' } },
      { stubs },
    )
    assert.equal(decision.action, 'allow')
  })

  it('pwsh 读 client.js（Get-Content）→ 不拦', () => {
    const decision = decideWrite(
      { name: 'pwsh', arguments: { command: 'Get-Content plugins/x/client.js' } },
      { stubs },
    )
    assert.equal(decision.action, 'allow')
  })

  it('pwsh 写别的文件、只是正文里提到 client.js → 不误伤', () => {
    const decision = decideWrite(
      {
        name: 'pwsh',
        arguments: { command: 'Add-Content -Path 台账.md -Value "本次修的是 client.js 半成品问题"' },
      },
      { stubs },
    )
    assert.equal(decision.action, 'allow')
  })

  it('stub 拿不到时降级：语法错仍拒绝，语法对就放行', () => {
    const dir = makePlugin('degraded')
    const broken = decideWrite(
      { name: 'write', arguments: { file_path: path.join(dir, 'client.js'), content: 'load({' } },
      { stubs: null },
    )
    assert.equal(broken.action, 'deny')
    const good = decideWrite(
      { name: 'write', arguments: { file_path: path.join(dir, 'client.js'), content: GOOD } },
      { stubs: null },
    )
    assert.equal(good.action, 'allow')
  })
})

describe('decideWrite：禁止让 DSH 渲染器重载 / 导航（2026-11-24 15:00 崩溃的触发点）', () => {
  it('pwsh 里直接 location.reload() → 拒绝，kind=reload', () => {
    const decision = decideWrite(
      { name: 'pwsh', arguments: { command: "node -e \"location.reload()\"" } },
      { stubs },
    )
    assert.equal(decision.action, 'deny')
    assert.equal(decision.kind, 'reload')
    assert.match(decision.reason, /restart_dsh/)
  })

  it('pwsh 里 Page.reload → 拒绝', () => {
    const decision = decideWrite(
      { name: 'pwsh', arguments: { command: "node cdp.mjs --method Page.reload" } },
      { stubs },
    )
    assert.equal(decision.action, 'deny')
  })

  it('写一个连 CDP 又 location.reload() 的脚本 → 拒绝（2026-11-24 15:00 的那个脚本）', () => {
    const dir = mkdtempSync(path.join(root, 'script-'))
    const content = [
      "const port = fs.readFileSync(path.join(home, 'webview', 'cdp-port.txt'), 'utf8')",
      "await send('Runtime.evaluate', { expression: 'location.reload()' })",
    ].join('\n')
    const decision = decideWrite(
      { name: 'write', arguments: { file_path: path.join(dir, 'open.mjs'), content } },
      { stubs },
    )
    assert.equal(decision.action, 'deny')
    assert.equal(decision.kind, 'reload')
  })

  it('edit 把已有脚本改成会重载 → 拒绝', () => {
    const dir = mkdtempSync(path.join(root, 'script2-'))
    const file = path.join(dir, 'x.mjs')
    writeFileSync(file, "const u = 'dsh-app://app/'\nawait send('Runtime.evaluate', { expression: 'ok' })\n")
    const decision = decideWrite(
      {
        name: 'edit',
        arguments: { file_path: file, old_string: "'ok'", new_string: "'location.reload()'" },
      },
      { stubs },
    )
    assert.equal(decision.action, 'deny')
  })

  it('普通脚本里的 reload（不是 DSH 渲染器）→ 放行', () => {
    const dir = mkdtempSync(path.join(root, 'script3-'))
    const content = "// 重新加载配置\nfunction reload(config) { return config }\nreload({})\n"
    const decision = decideWrite(
      { name: 'write', arguments: { file_path: path.join(dir, 'util.mjs'), content } },
      { stubs },
    )
    assert.equal(decision.action, 'allow')
  })

  it('只是文档里提到 location.reload() → 放行', () => {
    const dir = mkdtempSync(path.join(root, 'doc-'))
    const content = '# 说明\n\n禁止 `location.reload()`，要重启用 restart_dsh。\n'
    const decision = decideWrite(
      { name: 'write', arguments: { file_path: path.join(dir, 'note.md'), content } },
      { stubs },
    )
    assert.equal(decision.action, 'allow')
  })
})
