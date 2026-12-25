import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildDefinition,
  declareRows,
  executorEntry,
  replaceShellSurface,
  SHELL_GROUP_ID,
} from '../lib/preset.js'

const ENGINE_DIR = 'C:\\tmp\\profile\\node_modules\\dsh-bash-native'
const AT = 'presets/cordis.patch.yml'

/** The shell rows exactly as the shipped cordis preset spells them, plus one row on each side. */
function shippedRows() {
  return [
    { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a coding agent' } },
    {
      id: 'tool-bash',
      name: '@deepseek-ai/dsh-tool-bash',
      disabled: { __jsExpr: "process.platform === 'win32'" },
    },
    {
      id: 'tool-pwsh',
      name: '@deepseek-ai/dsh-tool-pwsh',
      disabled: { __jsExpr: "process.platform !== 'win32'" },
    },
    { id: 'tool-cordis', name: '@deepseek-ai/dsh-tool-cordis' },
    {
      id: 'planning',
      name: 'cordis:group',
      group: true,
      isolate: { planMode: true },
      config: [{ id: 'plan-mode', name: '@deepseek-ai/dsh-plan-mode' }],
    },
  ]
}

test('the shell surface is replaced in place and every other row keeps its position', () => {
  const rows = shippedRows()
  const out = replaceShellSurface(rows, ENGINE_DIR, AT)

  assert.deepEqual(
    out.map((row) => row.id),
    ['persona', SHELL_GROUP_ID, 'tool-cordis', 'planning'],
  )
  // The last two shipped rows are carried by reference: nothing about them may be rewritten.
  assert.equal(out.at(-1), rows.at(-1))
  assert.equal(out[2], rows[3])
  assert.equal(out.at(-1).config[0], rows[4].config[0])
})

test('the group isolates shell and terminals and mounts the engine by URL', () => {
  const out = replaceShellSurface(shippedRows(), ENGINE_DIR, AT)
  const group = out[1]

  assert.equal(group.name, 'cordis:group')
  assert.equal(group.group, true)
  assert.deepEqual(group.isolate, { shell: true, terminals: true })
  assert.deepEqual(
    group.config.map((row) => row.id),
    ['bash-native', 'cordis-bash-terminal', 'cordis-bash-terminal-pty', 'tool-bash', 'cordis-bash-persistent'],
  )

  const executor = group.config[0]
  assert.match(executor.name, /^file:\/\//)
  assert.ok(executor.name.endsWith('/lib/index.js'), executor.name)
  assert.deepEqual(executor.config, { confine: true, requireEngineOnLoad: true })

  // The PTY backend must read the realm's own executor, not the root plane's.
  const pty = group.config[2]
  assert.deepEqual(pty.inject, ['shell'])
  assert.equal(pty.config.shellDialect, 'bash')
  assert.equal(pty.config.shellPath.__jsExpr, "ctx.get('shell')?.enginePath ?? ''")
  assert.equal(pty.config.shellArgs.__jsExpr, "ctx.get('shell')?.engineArgs ?? []")

  // The persistent shell is mounted as an extra, switched off, exactly as the engine's own preset does.
  assert.equal(group.config[4].disabled, true)
})

test('the carried bash tool drops its platform condition and keeps its configuration', () => {
  const rows = shippedRows()
  rows[1] = { ...rows[1], config: { timeoutMs: 1234 } }
  const group = replaceShellSurface(rows, ENGINE_DIR, AT)[1]
  const carried = group.config[3]

  assert.equal(carried.id, 'tool-bash')
  assert.equal(carried.name, '@deepseek-ai/dsh-tool-bash')
  assert.equal('disabled' in carried, false, 'the host-plane platform condition must not survive')
  assert.deepEqual(carried.config, { timeoutMs: 1234 }, 'an option this plugin does not know must be carried')
})

test('a shipped file that dropped a replaced row is refused, naming the row', () => {
  const rows = shippedRows().filter((row) => row.id !== 'tool-pwsh')
  assert.throws(
    () => replaceShellSurface(rows, ENGINE_DIR, AT),
    /no longer declares tool-pwsh as top-level rows/,
  )
})

test('a shipped file that nested the surface instead of carrying it top-level is refused', () => {
  const rows = [
    { id: 'persona', name: '@deepseek-ai/dsh-persona' },
    {
      id: 'shell',
      name: 'cordis:group',
      group: true,
      config: [
        { id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' },
        { id: 'tool-pwsh', name: '@deepseek-ai/dsh-tool-pwsh' },
      ],
    },
  ]
  assert.throws(() => replaceShellSurface(rows, ENGINE_DIR, AT), /nests tool-bash, tool-pwsh inside shell/)
})

test('the same surface declared twice is refused rather than half-replaced', () => {
  const rows = shippedRows()
  rows.push({ id: 'tool-bash', name: '@deepseek-ai/dsh-tool-bash' })
  assert.throws(() => replaceShellSurface(rows, ENGINE_DIR, AT), /declares the replaced shell rows 3 times/)
})

test('declareRows finds the declaration among several patch entries and checks its id', () => {
  const document = [
    { id: 'ui-theme', name: '@deepseek-ai/dsh-client-ui-theme' },
    {
      insert: [
        { id: 'preset-cordis', name: '@deepseek-ai/dsh-agent-preset', config: { id: 'cordis', order: 4, plugins: [{ id: 'persona' }] } },
      ],
    },
  ]
  assert.deepEqual(declareRows(document, 'cordis', AT), [{ id: 'persona' }])

  const other = [{ insert: [{ name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard', plugins: [{ id: 'x' }] } }] }]
  assert.throws(() => declareRows(other, 'cordis', AT), /declares the id "standard", not "cordis"/)

  const empty = [{ insert: [{ name: '@deepseek-ai/dsh-agent-preset', config: { id: 'cordis', plugins: [] } }] }]
  assert.throws(() => declareRows(empty, 'cordis', AT), /declares no rows/)
})

test('buildDefinition publishes the metadata beside the composed rows', () => {
  const definition = buildDefinition({
    rows: shippedRows(),
    engineDir: ENGINE_DIR,
    at: AT,
    sourcePreset: 'cordis',
    id: 'cordis-bash',
    name: 'Cordis + Native Bash (Windows)',
    description: 'd',
    order: 4,
  })
  assert.equal(definition.id, 'cordis-bash')
  assert.equal(definition.order, 4)
  assert.equal(definition.plugins.length, 4)
  assert.ok(!definition.plugins.some((row) => row.id === 'tool-pwsh'))
})

test('an unknown engine directory is refused instead of producing a nameless row', () => {
  assert.throws(() => executorEntry('   '), /engine package directory is unknown/)
})
