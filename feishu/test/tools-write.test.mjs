/**
 * Offline tests for the two write tools' gate + registration.
 *
 * Why these exist: the feishu plugin landed read-only, then gained
 * `feishu_create_doc` / `feishu_append_text`. Writing into somebody's real Feishu
 * space is destructive, so the call must be refused **before any request leaves**
 * unless `confirm: true` was passed in the same call. These tests pin exactly that,
 * plus the fact that both names are registered (regression against "tool exists in
 * api.js but was never wired up" — the exact shape of the 2026-10-31 question
 * "是真不能写还是权限没给够？").
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { registerTools, TOOL_NAMES } from '../src/tools.js'

function makeCtx() {
  const specs = []
  return {
    specs,
    get: () => undefined,
    tools: {
      register(spec) {
        specs.push(spec)
        return { dispose() {} }
      },
    },
  }
}

async function withTools(run) {
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'feishu-write-'))
  const ctx = makeCtx()
  // Pin DSH_HOME as well: `buildRuntime` falls back to it when the passed deps object has
  // no string `dshHome`. Without the pin, a regression in the call sites would make these
  // tests talk to the **real** Feishu account — on 2026-10-31 that actually created a
  // document titled 周报. Tests must never be able to reach the live API.
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  try {
    registerTools(ctx, { dshHome })
    await run(ctx, dshHome)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(dshHome, { recursive: true, force: true })
  }
}

const find = (ctx, name) => ctx.specs.find((spec) => spec.name === name)

test('both write tools are registered, and TOOL_NAMES lists them', () =>
  withTools(async (ctx) => {
    assert.ok(TOOL_NAMES.includes('feishu_create_doc'), 'TOOL_NAMES must list feishu_create_doc')
    assert.ok(TOOL_NAMES.includes('feishu_append_text'), 'TOOL_NAMES must list feishu_append_text')
    for (const name of ['feishu_create_doc', 'feishu_append_text']) {
      assert.ok(find(ctx, name), `${name} must be registered`)
    }
    assert.equal(ctx.specs.length, TOOL_NAMES.length, 'registered count must equal TOOL_NAMES')
  }))

test('feishu_create_doc refuses without confirm:true, before any request', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_create_doc')
    await assert.rejects(
      () => spec.execute({ title: '周报' }),
      (error) => {
        assert.equal(error.code, 'confirm-required')
        assert.match(error.message, /confirm: true/)
        return true
      },
    )
  }))

test('feishu_create_doc also refuses confirm:false and a missing title', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_create_doc')
    await assert.rejects(() => spec.execute({ title: '周报', confirm: false }), (error) => error.code === 'confirm-required')
    await assert.rejects(
      () => spec.execute({ title: '   ', confirm: true }),
      (error) => {
        assert.equal(error.code, 'title-required')
        return true
      },
    )
  }))

test('feishu_append_text refuses without confirm:true', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_append_text')
    await assert.rejects(
      () => spec.execute({ id: 'docx1', text: '一行' }),
      (error) => {
        assert.equal(error.code, 'confirm-required')
        return true
      },
    )
  }))

test('feishu_append_text refuses empty id / text once confirmed', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_append_text')
    await assert.rejects(() => spec.execute({ id: ' ', text: '一行', confirm: true }), (error) => error.code === 'id-required')
    await assert.rejects(() => spec.execute({ id: 'docx1', text: '', confirm: true }), (error) => error.code === 'text-required')
  }))

test('after the gate passes, the failure is about the missing session — not about confirm', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_create_doc')
    await assert.rejects(
      () => spec.execute({ title: '周报', confirm: true }),
      (error) => {
        // No session / no app secret exist in this temp home, so the call must fail
        // later in the chain. It must NOT fail at the confirm gate, and it must not
        // pretend to have created anything.
        assert.notEqual(error.code, 'confirm-required')
        assert.match(error.message, /新建文档失败|授权|会话|appSecret/i)
        return true
      },
    )
  }))

test('feishu_delete_doc refuses without confirm:true, before any request', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_delete_doc')
    await assert.rejects(
      () => spec.execute({ id: 'docx1' }),
      (error) => {
        assert.equal(error.code, 'confirm-required')
        assert.match(error.message, /confirm: true/)
        return true
      },
    )
  }))

test('feishu_delete_doc refuses an empty id once confirmed', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_delete_doc')
    await assert.rejects(() => spec.execute({ id: '  ', confirm: true }), (error) => error.code === 'id-required')
  }))

test('feishu_upload: registered, gated, and it validates the file before any request', () =>
  withTools(async (ctx, home) => {
    const spec = find(ctx, 'feishu_upload')
    assert.ok(spec, 'feishu_upload must be registered')
    assert.ok(TOOL_NAMES.includes('feishu_upload'))

    await assert.rejects(() => spec.execute({ path: 'x' }), (error) => error.code === 'confirm-required')
    await assert.rejects(() => spec.execute({ path: '   ', confirm: true }), (error) => error.code === 'path-required')
    await assert.rejects(
      () => spec.execute({ path: path.join(home, 'nope.bin'), confirm: true }),
      (error) => error.code === 'file-not-found',
    )
    await assert.rejects(
      () => spec.execute({ path: home, confirm: true }),
      (error) => error.code === 'not-a-file',
    )

    // A real small file: the guards pass, then it must fail at the token stage — never
    // silently pretend to have uploaded anything.
    const file = path.join(home, 'note.md')
    await writeFile(file, 'hello world!', 'utf8')
    await assert.rejects(
      () => spec.execute({ path: file, confirm: true }),
      (error) => {
        assert.notEqual(error.code, 'confirm-required')
        assert.match(error.message, /上传文件失败|令牌|授权|会话/i)
        return true
      },
    )
  }))

test('feishu_daily: registered, gated, and it refuses empty text before any request', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_daily')
    assert.ok(spec, 'feishu_daily must be registered')
    assert.ok(TOOL_NAMES.includes('feishu_daily'))
    await assert.rejects(() => spec.execute({ text: 'x' }), (error) => error.code === 'confirm-required')
    await assert.rejects(() => spec.execute({ text: '   ', confirm: true }), (error) => error.code === 'text-required')
    // With confirm + text the call proceeds to the token stage; the temp DSH_HOME has no
    // session, so it must fail there — never silently report a note as written.
    await assert.rejects(
      () => spec.execute({ text: '- 一条记录', confirm: true }),
      (error) => {
        assert.notEqual(error.code, 'confirm-required')
        assert.match(error.message, /记录笔记失败|令牌|授权|会话/i)
        return true
      },
    )
  }))

test('feishu_create_folder: registered, gated, and it refuses an empty name before any request', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_create_folder')
    assert.ok(spec, 'feishu_create_folder must be registered')
    assert.ok(TOOL_NAMES.includes('feishu_create_folder'))
    await assert.rejects(() => spec.execute({ name: '技术' }), (error) => error.code === 'confirm-required')
    await assert.rejects(() => spec.execute({ name: '   ', confirm: true }), (error) => error.code === 'name-required')
  }))

test('feishu_move_doc: registered, gated, and it needs both an id and a target folder', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_move_doc')
    assert.ok(spec, 'feishu_move_doc must be registered')
    assert.ok(TOOL_NAMES.includes('feishu_move_doc'))
    await assert.rejects(() => spec.execute({ id: 'tok1', folderToken: 'fld1' }), (error) => error.code === 'confirm-required')
    await assert.rejects(() => spec.execute({ folderToken: 'fld1', confirm: true }), (error) => error.code === 'id-required')
    await assert.rejects(() => spec.execute({ id: 'tok1', confirm: true }), (error) => error.code === 'folder-required')
  }))

test('feishu_replace_doc: registered, gated, and it needs an id before any request', () =>
  withTools(async (ctx) => {
    const spec = find(ctx, 'feishu_replace_doc')
    assert.ok(spec, 'feishu_replace_doc must be registered')
    assert.ok(TOOL_NAMES.includes('feishu_replace_doc'))
    await assert.rejects(() => spec.execute({ id: 'tok1', text: 'x' }), (error) => error.code === 'confirm-required')
    await assert.rejects(() => spec.execute({ text: 'x', confirm: true }), (error) => error.code === 'id-required')
  }))
