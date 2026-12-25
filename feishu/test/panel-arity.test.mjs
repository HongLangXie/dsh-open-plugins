/**
 * Guard against the arity bug that broke the tab: the host gateway validates the number of
 * POSITIONAL arguments against the descriptor (`feishu/list expected 2 argument(s), got 1`).
 *
 * So every `panel.<method>(...)` call in client.js must pass exactly as many arguments as
 * `PANEL_PARAMETERS[method]` declares. This test reads the source and counts arguments with
 * a bracket-aware splitter (an argument like `(view && view.target) || ''` contains parens,
 * so a naive regex would miscount).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PANEL_PARAMETERS } from '../src/panel-service.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(here, '..', 'client.js')

/** Split a call's argument text on top-level commas. */
export function countArguments(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return 0
  let depth = 0
  let quote = ''
  let count = 1
  for (const char of trimmed) {
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char
      continue
    }
    if (char === '(' || char === '[' || char === '{') depth += 1
    else if (char === ')' || char === ']' || char === '}') depth -= 1
    else if (char === ',' && depth === 0) count += 1
  }
  return count
}

/** Every `panel.method(...)` / `api.method(...)` call in the source, with its argument text. */
export function findPanelCalls(source) {
  const calls = []
  const needle = 'panel.'
  let index = source.indexOf(needle)
  while (index >= 0) {
    const nameStart = index + needle.length
    const match = /^[A-Za-z_$][\w$]*/.exec(source.slice(nameStart))
    if (!match) {
      index = source.indexOf(needle, nameStart)
      continue
    }
    const method = match[0]
    const open = nameStart + method.length
    if (source[open] !== '(') {
      index = source.indexOf(needle, open)
      continue
    }
    // Walk to the matching ')' with the same bracket/quote rules.
    let depth = 0
    let quote = ''
    let end = open
    for (let cursor = open; cursor < source.length; cursor += 1) {
      const char = source[cursor]
      if (quote) {
        if (char === quote) quote = ''
        continue
      }
      if (char === "'" || char === '"' || char === '`') {
        quote = char
        continue
      }
      if (char === '(') depth += 1
      else if (char === ')') {
        depth -= 1
        if (depth === 0) {
          end = cursor
          break
        }
      }
    }
    calls.push({ method, args: source.slice(open + 1, end) })
    index = source.indexOf(needle, end)
  }
  return calls
}

test('client.js: every panel call passes exactly the declared number of arguments', async () => {
  const source = await readFile(clientPath, 'utf8')
  const calls = findPanelCalls(source)
  assert.ok(calls.length >= 5, `expected the panel call sites, found ${calls.length}`)
  const offenders = []
  for (const call of calls) {
    const declared = PANEL_PARAMETERS[call.method]
    if (!Array.isArray(declared)) continue // authUrl / authPoll / status are not remote methods
    const got = countArguments(call.args)
    if (got !== declared.length) offenders.push(`${call.method}: declared ${declared.length}, passes ${got}`)
  }
  assert.deepEqual(offenders, [], 'a call with the wrong arity reproduces "expected N argument(s), got M"')
})

test('countArguments: top-level commas only, and an object literal is one argument', () => {
  assert.equal(countArguments(''), 0)
  assert.equal(countArguments("folderToken, ''"), 2)
  assert.equal(countArguments('{ a: 1, b: 2 }'), 1)
  assert.equal(countArguments("id, (view && view.target) || ''"), 2)
  assert.equal(countArguments("'a,b', c"), 2, 'a comma inside a string is not a separator')
})
