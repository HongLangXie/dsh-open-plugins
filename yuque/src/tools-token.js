/**
 * The token/account tools: `yuque_token_set`, `yuque_token_status`,
 * `yuque_whoami`.
 *
 * Separate file on purpose (plugin spec: one file <= 600 lines) and separate
 * concern: this is the only place a **credential** is handled.
 *
 * The rule these three implement: the token goes
 *   page/args -> the host credentials service -> the request header
 * and nowhere else. It is never written to settings.json, never returned by a
 * tool, never put in an error message, and `status` only ever says
 * `configured: true`.
 */
import { YuqueError } from './http.js'
import { createApi } from './api.js'
import { buildRuntime, requireReady } from './runtime.js'
import { fail, nullable } from './tooling.js'
import { redact } from './redact.js'
import {
  DEFAULT_TIMEOUT_MS, mergeConfig, readSettingsFile, requireTokenText, writeToken,
} from './settings.js'

/** Bounded default for the probe request. */
const DEFAULT_TOOL_TIMEOUT_MS = DEFAULT_TIMEOUT_MS

function registerTokenSet(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_token_set',
    description: '把语雀的个人访问令牌存进宿主的凭据服务（键 yuque/token，**不落设置文件、不回显**）。'
      + '令牌在语雀网页 设置 → 令牌 生成。会先用 GET /user 验一次：令牌无效就不保存（不会顶掉现有的好令牌）。'
      + '**写操作**：必须带 confirm: true。',
    parameters: {
      type: 'object',
      properties: {
        token: { type: 'string', description: '语雀个人访问令牌（粘贴一次；只写进凭据服务）' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不发出任何请求）' },
        timeoutMs: { type: 'number', description: `可选超时上限（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: ['token', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          configured: { type: 'boolean' },
          verified: { type: 'boolean' },
          login: nullable('语雀登录名；未验证/未返回时为 null'),
          name: nullable('语雀显示名；未验证/未返回时为 null'),
          note: nullable('补充说明；一切正常时为 null'),
        },
      },
      render(args, value) {
        const who = value?.login ? `（${value.name || value.login}）` : ''
        const head = value?.ok ? `令牌已保存${who}` : '令牌未保存'
        return [{ type: 'text', text: value?.note ? `${head}\n${value.note}` : head }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        if (args?.confirm !== true) {
          throw new Error('yuque: 保存令牌会写入宿主凭据服务，必须显式确认：请再调用一次并带上 confirm: true。')
        }
        const token = requireTokenText(args?.token)
        const settings = mergeConfig(await readSettingsFile(deps.dshHome), deps.config)
        // Verify first, store second: a rejected token must not replace a working
        // one. `requestIntervalMs: 0` because this is a single probe, not a burst.
        const probe = createApi({
          token, timeoutMs: args?.timeoutMs ?? settings.timeoutMs, requestIntervalMs: 0, fetchImpl: deps.fetchImpl,
        })
        let verified = false
        let login = null
        let name = null
        let note = null
        try {
          const me = await probe.whoami()
          verified = true
          login = me.login || null
          name = me.name || null
        } catch (error) {
          const code = error instanceof YuqueError ? error.code : 'unknown'
          if (code === 'http-401') {
            throw new Error(
              'yuque: 这个令牌语雀不认（HTTP 401），所以没有保存。'
              + '去语雀网页 设置 → 令牌 重新生成一个（旧的可能已过期或被撤销），再存一次。',
            )
          }
          // Network/timeout says nothing about the token, so it is still worth
          // keeping - but the answer must not pretend it was verified.
          note = `没验证成功（${code}），令牌已保存但不确认可用：${redact(error?.message ?? error)}`
        }
        await writeToken(ctx, token)
        return { ok: true, configured: true, verified, login, name, note }
      } catch (error) {
        throw fail(error, '保存令牌')
      }
    },
  })
}

function registerTokenStatus(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_token_status',
    description: '报告语雀令牌是否已配置（只回布尔，**绝不回令牌原文**），并用 GET /user 探活，'
      + '返回登录名/显示名。令牌无效时如实报告而不是抛错。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          configured: { type: 'boolean' },
          checked: { type: 'boolean' },
          login: nullable('语雀登录名；未配置或探活失败时为 null'),
          name: nullable('语雀显示名；未配置或探活失败时为 null'),
          message: nullable('没配好/探活失败时的一句话说明；正常时为 null'),
        },
      },
      render(args, value) {
        if (!value?.configured) return [{ type: 'text', text: `令牌：未配置。${value?.message ?? ''}` }]
        const who = value.login ? `${value.name || ''} ${value.login}`.trim() : '（探活没拿到 login）'
        return [{ type: 'text', text: `令牌：已配置${value.checked ? '，且可用' : '，但探活失败'}\n账号：${who}${value.message ? `\n${value.message}` : ''}` }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute() {
      try {
        const { record, api } = await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome)
        if (!record.configured) {
          return {
            configured: false, checked: false, login: null, name: null,
            message: record.unavailable
              ? '宿主没有 credentials 服务，读不到令牌'
              : '还没保存令牌：去语雀 设置 → 令牌 生成一个，用 yuque_token_set 存一次',
          }
        }
        try {
          const me = await api.whoami()
          return { configured: true, checked: true, login: me.login || null, name: me.name || null, message: null }
        } catch (error) {
          return { configured: true, checked: false, login: null, name: null, message: fail(error, '探活').message }
        }
      } catch (error) {
        throw fail(error, '读取令牌状态')
      }
    },
  })
}

function registerWhoami(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_whoami',
    description: '用已保存的令牌调用 GET /user，返回当前语雀账号的 login / 显示名 / 头像地址。只读。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          id: nullable('语雀用户 id；未返回时为 null'),
          login: { type: 'string' },
          name: { type: 'string' },
          avatarUrl: nullable('头像地址；未返回时为 null'),
        },
      },
      render(args, value) {
        return [{ type: 'text', text: `${value?.name || '(无名)'}  ${value?.login ?? '?'}${value?.avatarUrl ? `\n${value.avatarUrl}` : ''}` }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute() {
      try {
        const { readiness, api } = await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome)
        requireReady(readiness, '再读当前用户')
        return await api.whoami()
      } catch (error) {
        throw fail(error, '读取当前用户')
      }
    },
  })
}

export const TOKEN_TOOL_NAMES = Object.freeze(['yuque_token_set', 'yuque_token_status', 'yuque_whoami'])

/** Register the three token/account tools; the disposer is collected by `registerTools`. */
export function registerTokenTools(ctx, deps) {
  const disposers = []
  for (const register of [registerTokenSet, registerTokenStatus, registerWhoami]) {
    const dispose = register(ctx, deps)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Unregistering must not throw during unload; the host is going away.
      }
    }
  }
}
