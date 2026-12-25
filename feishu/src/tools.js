/**
 * The nine feishu tools.
 *
 * Five read-side tools (`feishu_status`, `feishu_auth`, `feishu_configure`,
 * `feishu_search`, `feishu_read`) plus four writes (`feishu_create_doc`,
 * `feishu_append_text`, `feishu_delete_doc`, `feishu_upload`), which sit behind the two write gates:
 * `confirm: true` in the call, and an OAuth token carrying the matching write scope
 * (`docx:document` / `drive:drive`).
 *
 * Missing values cross the wire as `null`, never `undefined` (an `undefined`
 * property makes the host reject the whole result as "not lossless JSON",
 * plugin spec 6). `output.schema` therefore uses description-only fields for
 * anything nullable - a `type` array would make the host refuse the tool at
 * activation time.
 */
import {
  APP_SECRET_CREDENTIAL_KEY, DEFAULT_SEARCH_COUNT,
  readSettings, resolveDshHome, writeSettings,
} from './settings.js'
import { getAccessToken, readSession, redirectUri } from './auth.js'
import { createHttp, describeError } from './http.js'
import { createApi } from './api.js'
import { fail, toolsRegister } from './register.js'
import { buildRuntime, credentialsOf, readAppSecret } from './runtime.js'
import { registerLocate, registerReindex } from './tools-index.js'
import { registerImportApply } from './tools-import.js'
import { registerSyncLocal } from './tools-sync.js'
import { registerPruneEmpty } from './tools-prune.js'
import { registerReorg } from './tools-reorg.js'
import { registerRestoreBodies } from './tools-restore.js'
import { registerFolderMerge } from './tools-folder-merge.js'
import { registerAddImage } from './tools-images.js'
import { registerCleanVersions } from './tools-clean-versions.js'
import { registerAppendText, registerCreateDoc, registerCreateFolder, registerDaily, registerDeleteDoc, registerMoveDoc, registerMergeDocs, registerReplaceDoc, registerUpload } from './tools-write.js'

/** Registration order; the host shows them in this order. */
export const TOOL_NAMES = Object.freeze([
  'feishu_status', 'feishu_auth', 'feishu_configure', 'feishu_search', 'feishu_read',
  'feishu_create_doc', 'feishu_append_text', 'feishu_delete_doc', 'feishu_upload', 'feishu_daily',
  'feishu_create_folder', 'feishu_move_doc', 'feishu_replace_doc', 'feishu_reindex', 'feishu_locate', 'feishu_merge_docs', 'feishu_import_apply', 'feishu_sync_local', 'feishu_prune_empty', 'feishu_reorg', 'feishu_restore_bodies', 'feishu_folder_merge', 'feishu_add_image', 'feishu_clean_versions',
])

export const DEFAULT_MAX_READ_CHARS = 20000
export const MAX_MAX_READ_CHARS = 200000
/**
 * Tool-side cap for `feishu_search.count`. `settings.js` allows up to
 * `MAX_SEARCH_COUNT` (200) for the stored preference, but this tool hands the
 * responder at most 50 hits per call so one search cannot flood the context.
 */
export const MAX_TOOL_SEARCH_COUNT = 50

/** Description-only schema for a value that may be null. */
function nullable(description) {
  return { description }
}

function clampCount(value, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(MAX_TOOL_SEARCH_COUNT, Math.round(number))
}

function clampMaxChars(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_MAX_READ_CHARS
  return Math.min(MAX_MAX_READ_CHARS, Math.round(number))
}

/**
 * Who is signed in. `GET /authen/v1/user_info` is the user-token endpoint
 * (this is feishu, not yuque - there is no `/user` here).
 */
async function readUserInfo(http) {
  try {
    const payload = await http.request('GET', '/authen/v1/user_info')
    const data = payload?.data ?? null
    return {
      login: data?.user_id === undefined || data?.user_id === null ? null : String(data.user_id),
      name: data?.name === undefined || data?.name === null ? null : String(data.name),
      error: null,
    }
  } catch (error) {
    return { login: null, name: null, error: describeError(error) }
  }
}

function registerStatus(ctx, deps) {
  return ctx.tools.register({
    name: 'feishu_status',
    description: '飞书连接状态：是否已配置（settings 有 appId + 凭据服务有 appSecret + 有会话）、'
      + '登录的账号、令牌到期时间、默认写入位置。未配置时**不发任何网络请求**。只读。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          configured: { type: 'boolean' },
          hasSession: { type: 'boolean' },
          login: nullable('飞书 user_id；没有会话或读取失败时为 null'),
          name: nullable('飞书显示名；未返回时为 null'),
          expiresAt: nullable('access_token 到期时间（ISO）；没有会话时为 null'),
          target: {
            type: 'object',
            properties: {
              folderToken: nullable('默认写入的文件夹 token；未配置时为 null'),
              scopeHint: nullable('说明这一期只读，写操作未开放'),
            },
          },
          error: nullable('未连接或探测失败时的一行原因；正常时为 null'),
        },
        required: ['configured', 'hasSession'],
      },
      render(args, value) {
        const head = value?.configured
          ? `飞书已连接：${value?.name ?? value?.login ?? '（未知账号）'}${value?.expiresAt ? `，令牌到期 ${value.expiresAt}` : ''}`
          : '飞书未连接：先在「飞书」页签点「去授权」'
        return [{ type: 'text', text: [head, value?.error ? `原因：${value.error}` : null].filter(Boolean).join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute() {
      const dshHome = deps.dshHome ?? resolveDshHome()
      const settings = await readSettings(dshHome)
      const secret = await readAppSecret(ctx)
      const session = await readSession(dshHome)
      const hasSession = Boolean(session && session.accessToken)
      const configured = Boolean(settings.appId && hasSession && secret.available && secret.secret)
      const target = {
        folderToken: settings.targetFolderToken ? String(settings.targetFolderToken) : null,
        scopeHint: '这一期只读：新建 / 上传 / 迁移还没开放',
      }
      if (!configured) {
        const reasons = []
        if (!settings.appId) reasons.push('settings.json 没有 appId')
        if (!hasSession) reasons.push('还没有会话（没授权过，或授权状态已失效）')
        if (!secret.secret) reasons.push(secret.error ?? '凭据服务里没有 appSecret')
        return { configured: false, hasSession, login: null, name: null, expiresAt: null, target, error: reasons.join('；') }
      }
      try {
        const { http } = await buildRuntime(ctx, { dshHome, fetchImpl: deps.fetchImpl })
        const me = await readUserInfo(http)
        return {
          configured: true,
          hasSession: true,
          login: me.login,
          name: me.name,
          expiresAt: session.expiresAt ? new Date(Number(session.expiresAt)).toISOString() : null,
          target,
          error: me.error,
        }
      } catch (error) {
        return { configured: true, hasSession: true, login: null, name: null, expiresAt: null, target, error: describeError(error) }
      }
    },
  })
}

function registerAuth(ctx, deps) {
  return ctx.tools.register({
    name: 'feishu_auth',
    description: '拿一条飞书 OAuth 授权链接（v2，显式带 scope）。在浏览器打开并点「授权」，'
      + '本机 127.0.0.1 的回调会自动把令牌写进会话文件；之后 2 小时自动续期，不用反复授权。',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          url: nullable('授权链接；页签服务不可用时为 null'),
          redirect: { type: 'string', description: '本机回调地址（必须在飞书后台登记过）' },
          hint: { type: 'string', description: '下一步该做什么（一句人话）' },
        },
        required: ['redirect', 'hint'],
      },
      render(args, value) {
        const lines = [value?.url ? `授权链接：${value.url}` : '没有拿到授权链接', `回调地址：${value?.redirect ?? ''}`, `提示：${value?.hint ?? ''}`]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe: () => false,
    async execute() {
      const dshHome = deps.dshHome ?? resolveDshHome()
      const settings = await readSettings(dshHome)
      const port = Number(settings.redirectPort) || 8765
      const redirect = redirectUri(port)
      let url = null
      let hint = '在 DSH 的「飞书」页签里点「去授权」'
      try {
        // Dynamic + guarded: the panel service may be absent (headless host) and
        // that must not take the tool down.
        const mod = await import('./panel-shared.js')
        const makeService = mod?.sharedPanelService
        if (mod && typeof makeService === 'function') {
          const service = makeService({
            ctx, dshHome, configDefaults: deps.configDefaults, fetchImpl: deps.fetchImpl,
          })
          const value = await service.authUrl()
          url = value?.url ?? null
          hint = url
            ? '在浏览器打开这条链接并点「授权」；回调会自动存好令牌'
            : '页签服务没给出链接，改在「飞书」页签里点「去授权」'
        } else {
          hint = '页签服务不可用（没有导出 createPanelService）：在「飞书」页签里点「去授权」'
        }
      } catch (error) {
        hint = `页签服务不可用（${error?.message ?? error}）：在「飞书」页签里点「去授权」`
      }
      return { url, redirect, hint }
    },
  })
}

/**
 * One-shot configuration. Non-secret values go to `settings.json`; the app
 * secret goes to the host credentials store (key `feishu/app-secret`) and is
 * **never** echoed, logged, or written into the settings file. A host without
 * the credentials service is reported as a failure value, not thrown.
 */
function registerConfigure(ctx, deps) {
  return ctx.tools.register({
    name: 'feishu_configure',
    description: '一次填好飞书配置：appId 与目标文件夹写进设置；appSecret 只进宿主凭据服务'
      + '（键 feishu/app-secret），不回显、不落设置文件。至少给一个参数。',
    parameters: {
      type: 'object',
      properties: {
        appId: { type: 'string', description: '飞书自建应用的 App ID（非秘密），例如 cli_xxx' },
        appSecret: { type: 'string', description: 'App Secret（秘密）：只写进宿主凭据服务，返回值里绝不含它' },
        targetFolderToken: { type: 'string', description: '云空间里作为管理位置的文件夹 token；空串=清空' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          appId: nullable('写入后的 appId；这次没给就是 null'),
          appSecretSet: { type: 'boolean', description: '这次是否写入了 appSecret（永远不回显其值）' },
          targetFolderToken: nullable('写入后的目标文件夹 token；这次没给就是 null（空串表示已清空）'),
          note: { type: 'string', description: '一句人话：下一步做什么' },
          error: nullable('失败原因；成功时为 null'),
        },
        required: ['ok', 'appSecretSet', 'note'],
      },
      render(args, value) {
        const target = value?.targetFolderToken === null
          ? '（这次没给）'
          : (value?.targetFolderToken || '（已清空）')
        return [{
          type: 'text',
          text: [
            value?.ok ? '配置已保存' : `配置未保存：${value?.error ?? '未知原因'}`,
            `appId：${value?.appId ?? '（这次没给）'}`,
            `appSecret：${value?.appSecretSet ? '已写入凭据服务（不回显）' : '（这次没给）'}`,
            `目标文件夹：${target}`,
            `提示：${value?.note ?? ''}`,
          ].join('\n'),
        }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const input = args ?? {}
      const hasAppId = typeof input.appId === 'string'
      const hasSecret = input.appSecret !== undefined && input.appSecret !== null
      const hasTarget = typeof input.targetFolderToken === 'string'
      if (!hasAppId && !hasSecret && !hasTarget) {
        return {
          ok: false, appId: null, appSecretSet: false, targetFolderToken: null,
          note: '', error: '至少给一个参数：appId / appSecret / targetFolderToken',
        }
      }
      const patch = {}
      if (hasAppId) patch.appId = input.appId.trim()
      if (hasTarget) patch.targetFolderToken = input.targetFolderToken.trim()
      // The secret lives in the credentials store only - it must never appear in
      // settings.json (whose writer rejects secret-looking keys anyway).
      let appSecretSet = false
      if (hasSecret) {
        const secret = String(input.appSecret)
        if (!secret.trim()) {
          return {
            ok: false, appId: patch.appId ?? null, appSecretSet: false,
            targetFolderToken: patch.targetFolderToken ?? null, note: '',
            error: 'appSecret 不能是空串：空值不等于清除，别写空 secret',
          }
        }
        const credentials = credentialsOf(ctx)
        if (!credentials || typeof credentials.modifyRecord !== 'function') {
          return {
            ok: false, appId: patch.appId ?? null, appSecretSet: false,
            targetFolderToken: patch.targetFolderToken ?? null, note: '',
            error: '宿主没有 credentials 服务，写不了 appSecret',
          }
        }
        try {
          await credentials.modifyRecord(APP_SECRET_CREDENTIAL_KEY, () => ({
            kind: 'api-key',
            key: secret.trim(),
          }))
          appSecretSet = true
        } catch (error) {
          return {
            ok: false, appId: patch.appId ?? null, appSecretSet: false,
            targetFolderToken: patch.targetFolderToken ?? null, note: '',
            error: `写 appSecret 失败：${error?.message ?? error}`,
          }
        }
      }
      try {
        if (Object.keys(patch).length) {
          await writeSettings(deps.dshHome ?? resolveDshHome(), patch)
        }
      } catch (error) {
        return {
          ok: false, appId: patch.appId ?? null, appSecretSet,
          targetFolderToken: patch.targetFolderToken ?? null, note: '',
          error: `写设置失败：${error?.message ?? error}`,
        }
      }
      return {
        ok: true,
        appId: patch.appId ?? null,
        appSecretSet,
        targetFolderToken: hasTarget ? patch.targetFolderToken : null,
        note: appSecretSet
          ? '下一步：在「飞书」页签点「去授权」，浏览器里点一次授权即可'
          : 'appId / 目标位置已保存；appSecret 没写时授权会失败',
        error: null,
      }
    },
  })
}

function registerSearch(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_search',
    description: '搜索飞书云文档（docx / 表格 / 多维表格都在内）。返回 id（docs_token）、标题、类型、'
      + `链接；id 可直接交给 feishu_read 读正文。默认 ${DEFAULT_SEARCH_COUNT} 条，上限 ${MAX_TOOL_SEARCH_COUNT}。只读。`,
    properties: {
      q: { type: 'string', description: '搜索关键词（必填，别用空串）' },
      count: { type: 'number', description: `返回条数，默认 ${DEFAULT_SEARCH_COUNT}，上限 ${MAX_TOOL_SEARCH_COUNT}` },
    },
    required: ['q'],
    schema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: nullable('文档 token（直接可用）；未返回时为 null'),
              title: nullable('标题；未返回时为 null'),
              type: nullable('docs_type：docx / sheet / bitable …'),
              url: nullable('链接；搜索接口不返回时为 null'),
              updatedAt: nullable('最后更新时间；搜索接口不返回时为 null'),
            },
          },
        },
        count: { type: 'number' },
      },
      required: ['items', 'count'],
    },
    render(args, value) {
      const rows = (value?.items ?? []).map((item) => `${item.type ?? '?'}  ${item.title ?? '(无标题)'}`)
      return [{ type: 'text', text: [`命中 ${value?.count ?? 0} 条`, ...rows].join('\n') }]
    },
    async executeImpl(args, runtime) {
      const q = typeof args?.q === 'string' ? args.q.trim() : ''
      if (!q) throw fail({ code: 'q-required', message: 'feishu_search 需要非空 q' }, '搜索')
      const count = clampCount(args?.count, DEFAULT_SEARCH_COUNT)
      const found = await runtime.api.search({ q, count })
      const items = (Array.isArray(found) ? found : []).map((item) => ({
        id: item?.id ?? null,
        title: item?.title ?? null,
        type: item?.type ?? null,
        url: item?.url ?? null,
        updatedAt: item?.updatedAt ?? null,
      }))
      return { items, count: items.length }
    },
    action: '搜索云文档',
  }, deps)
}

function registerRead(ctx, deps) {
  return toolsRegister(ctx, {
    name: 'feishu_read',
    description: '读一篇飞书 docx 的正文（纯文本，Markdown 语义按原文返回）。id 用 feishu_search 给的 '
      + 'docs_token 即可。超过 maxChars 会截断并如实报告。只读。',
    properties: {
      id: { type: 'string', description: '文档 token（feishu_search / feishu_list 给出的 id）' },
      maxChars: { type: 'number', description: `正文最多返回多少字符，默认 ${DEFAULT_MAX_READ_CHARS}，上限 ${MAX_MAX_READ_CHARS}` },
    },
    required: ['id'],
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: nullable('标题；没解析到时为 null'),
        body: { type: 'string' },
        chars: { type: 'number', description: '返回的正文长度' },
        totalChars: { type: 'number', description: '正文总长度：截断时用它判断篇幅（不截断时等于 chars）' },
        truncated: { type: 'boolean' },
        format: { type: 'string', description: "固定 'markdown'" },
      },
      required: ['id', 'body', 'chars', 'truncated', 'format'],
    },
    render(args, value) {
      const head = `${value?.title ?? value?.id ?? ''}：${value?.chars ?? 0} 字${value?.truncated ? ` / 共 ${value?.totalChars ?? '?'} 字（已截断）` : ''}`
      return [{ type: 'text', text: `${head}\n\n${value?.body ?? ''}` }]
    },
    async executeImpl(args, runtime) {
      const id = typeof args?.id === 'string' ? args.id.trim() : ''
      if (!id) throw fail({ code: 'id-required', message: 'feishu_read 需要非空 id' }, '读文档')
      const maxChars = clampMaxChars(args?.maxChars)
      const { content } = await runtime.api.readDoc({ id })
      const body = content === undefined || content === null ? '' : String(content)
      let title = null
      try {
        const meta = await runtime.api.resolveDoc({ token: id, docType: 'docx' })
        title = meta?.title ?? null
      } catch (error) {
        title = null // metadata is a bonus: never let it fail the read itself
      }
      const truncated = body.length > maxChars
      return {
        id,
        title,
        body: truncated ? body.slice(0, maxChars) : body,
        chars: truncated ? maxChars : body.length,
        totalChars: body.length,
        truncated,
        format: 'markdown',
      }
    },
    action: '读文档正文',
  }, deps)
}


/** Register all nine. Returns the disposers the host hands back. */
export function registerTools(ctx, { dshHome, configDefaults, fetchImpl } = {}) {
  const deps = { dshHome, configDefaults, fetchImpl }
  return [
    registerStatus(ctx, deps),
    registerAuth(ctx, deps),
    registerConfigure(ctx, deps),
    registerSearch(ctx, deps),
    registerRead(ctx, deps),
    registerCreateDoc(ctx, deps),
    registerAppendText(ctx, deps),
    registerDeleteDoc(ctx, deps),
    registerUpload(ctx, deps),
    registerDaily(ctx, deps),
    registerCreateFolder(ctx, deps),
    registerMoveDoc(ctx, deps),
    registerReplaceDoc(ctx, deps),
    registerReindex(ctx, deps),
    registerLocate(ctx, deps),
    registerMergeDocs(ctx, deps),
    registerImportApply(ctx, deps),
    registerSyncLocal(ctx, deps),
    registerPruneEmpty(ctx, deps),
    registerReorg(ctx, deps),
    registerRestoreBodies(ctx, deps),
    registerFolderMerge(ctx, deps),
    registerAddImage(ctx, deps),
    registerCleanVersions(ctx, deps),
  ]
}
