/**
 * The panel contract exists in THREE places, and they must agree:
 *
 *   1. `index.js`     `PANEL_SPEC`       — what the Typert gateway validates arguments against
 *   2. `panel-service.js` `PANEL_PARAMETERS` — what the service actually implements
 *   3. `client.js`    `REMOTE.descriptors`   — what the tab sends
 *
 * 2026-11-03 the tab died with `gateway/arguments-invalid: feishu/getDoc … unexpected "refresh"`
 * because (1) was left on the old two-argument shape while (2) and (3) had moved on. This test
 * exists so that class of drift fails here instead of in front of the user.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { panelInvocations } from '../index.js'
import { PANEL_PARAMETERS } from '../src/panel-service.js'

const here = path.dirname(fileURLToPath(import.meta.url))

/** Read the descriptors the client publishes, without booting a React harness. */
async function clientDescriptors() {
  const source = await readFile(path.join(here, '..', 'client.js'), 'utf8')
  const out = []
  const pattern = /descriptor\('([A-Za-z]+)', \[([^\]]*)\]\)/g
  let match = pattern.exec(source)
  while (match) {
    const params = match[2].split(',').map((item) => item.trim().replace(/^'|'$/g, '')).filter(Boolean)
    out.push({ method: match[1], parameters: params })
    match = pattern.exec(source)
  }
  return out
}

test('host gateway spec matches the service implementation, in order', () => {
  const host = panelInvocations().map((item) => ({ method: item.method, parameters: item.parameters.map((param) => param.name) }))
  const service = Object.keys(PANEL_PARAMETERS).map((method) => ({ method, parameters: [...PANEL_PARAMETERS[method]] }))
  assert.deepEqual(host, service, 'index.js PANEL_SPEC drifted from panel-service.js PANEL_PARAMETERS')
})

test('the client descriptors match the host spec, method for method', async () => {
  const client = await clientDescriptors()
  assert.ok(client.length >= 9, `expected the client descriptors, found ${client.length}`)
  const host = panelInvocations().map((item) => ({ method: item.method, parameters: item.parameters.map((param) => param.name) }))
  assert.deepEqual(client, host, 'client.js REMOTE drifted from index.js PANEL_SPEC')
})

test('getDoc carries the refresh argument everywhere (the 0.4.0 cache bypass)', () => {
  const host = panelInvocations().find((item) => item.method === 'getDoc')
  assert.deepEqual(host.parameters.map((param) => param.name), ['id', 'type', 'refresh'])
  assert.deepEqual([...PANEL_PARAMETERS.getDoc], ['id', 'type', 'refresh'])
})
