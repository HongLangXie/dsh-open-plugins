/**
 * Tests for src/flash.js — 任务栏闪烁辅助进程的命令通道（假 spawn，不真起 PowerShell）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createFlasher } from '../src/flash.js'

function fakeSpawn() {
  const children = []
  const spawnImpl = (shell, args) => {
    const child = new EventEmitter()
    child.shell = shell
    child.args = args
    child.exitCode = null
    child.killed = false
    child.writes = []
    child.stdin = { destroyed: false, write(line) { child.writes.push(line) } }
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => { child.killed = true }
    children.push(child)
    return child
  }
  return { spawnImpl, children }
}

test('start / stop / dispose 通过 stdin 发 flash / stop / exit，且只起一个常驻进程', () => {
  const { spawnImpl, children } = fakeSpawn()
  const flasher = createFlasher({ platform: 'win32', spawnImpl, shell: 'pwsh' })
  assert.equal(flasher.start(), true)
  assert.equal(flasher.start(), true)
  assert.equal(flasher.stop(), true)
  assert.equal(children.length, 1)
  assert.equal(children[0].shell, 'pwsh')
  assert.ok(children[0].args.includes('-File'))
  assert.deepEqual(children[0].writes, ['flash\n', 'flash\n', 'stop\n'])
  flasher.dispose()
  assert.deepEqual(children[0].writes, ['flash\n', 'flash\n', 'stop\n', 'exit\n'])
  assert.equal(children[0].killed, true)
})

test('非 Windows 平台直接跳过，不起进程', () => {
  const { spawnImpl, children } = fakeSpawn()
  const flasher = createFlasher({ platform: 'linux', spawnImpl })
  assert.equal(flasher.start(), false)
  assert.equal(flasher.stop(), false)
  assert.equal(children.length, 0)
})

test('进程退出后下一次命令会重新拉起', () => {
  const { spawnImpl, children } = fakeSpawn()
  const flasher = createFlasher({ platform: 'win32', spawnImpl })
  flasher.start()
  children[0].exitCode = 0
  children[0].emit('exit', 0)
  flasher.start()
  assert.equal(children.length, 2)
  assert.deepEqual(children[1].writes, ['flash\n'])
})

test('pwsh 起不来时回落到 powershell.exe', () => {
  const shells = []
  const spawnImpl = (shell) => {
    shells.push(shell)
    const child = new EventEmitter()
    child.exitCode = null
    child.killed = false
    child.writes = []
    child.stdin = { destroyed: false, write(line) { child.writes.push(line) } }
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => { child.killed = true }
    if (shell === 'pwsh') process.nextTick(() => child.emit('error', new Error('ENOENT')))
    return child
  }
  const flasher = createFlasher({ platform: 'win32', spawnImpl, shell: 'pwsh' })
  flasher.start()
  return new Promise((resolve) => setTimeout(() => {
    flasher.start()
    assert.deepEqual(shells, ['pwsh', 'powershell.exe'])
    resolve()
  }, 20))
})
