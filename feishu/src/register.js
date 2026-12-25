/**
 * Shared plumbing for the feishu tools: error wrapping and the one registration shape.
 *
 * Extracted from `tools.js` when the two write tools pushed that file past the 600-line
 * ceiling (repo rule `README.md` 1.3 第 3 条). Nothing here knows about Feishu semantics;
 * keeping it separate also means `tools-write.js` can register tools without importing
 * the read side (no import cycle).
 */
import { appendFile } from 'node:fs/promises'
import path from 'node:path'

import { describeError } from './http.js'
import { buildRuntime } from './runtime.js'
import { resolveDshHome } from './settings.js'

/**
 * Keep the real stack of a failed tool call on disk.
 *
 * `fail()` deliberately returns one short Chinese sentence to the model — right for the
 * conversation, but it hides the stack. On 2026-10-31 a cordis proxy error
 * (`cannot get property "dshHome" without inject`) surfaced only as "飞书接口失败";
 * `<DSH_HOME>/feishu/tool-error.log` is the place to see why.
 */
async function noteFailure(action, error) {
  try {
    const line = `${new Date().toISOString()} [${action}] ${error?.stack ?? error}\n`
    await appendFile(path.join(resolveDshHome(), 'feishu', 'tool-error.log'), line, 'utf8')
  } catch {
    /* logging must never shadow the real error */
  }
}

/** Wrap any failure into a `code` + one Chinese sentence. */
export function fail(error, action) {
  const code = error?.code === undefined || error?.code === null ? 'feishu-error' : String(error.code)
  const detail = typeof describeError === 'function' ? describeError(error) : (error?.message ?? String(error))
  const wrapped = new Error(`${action}失败（${code}）：${detail}`)
  wrapped.code = code
  return wrapped
}

/** Registration shared by every tool: identical schema shape, error wrapping, runtime build. */
export function toolsRegister(ctx, spec, deps) {
  return ctx.tools.register({
    name: spec.name,
    description: spec.description,
    parameters: {
      type: 'object',
      properties: spec.properties,
      required: spec.required ?? [],
      additionalProperties: false,
    },
    output: { schema: spec.schema, render: spec.render },
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const runtime = await buildRuntime(ctx, deps)
        return await spec.executeImpl(args ?? {}, runtime)
      } catch (error) {
        await noteFailure(spec.action ?? spec.name, error)
        throw fail(error, spec.action)
      }
    },
  })
}
