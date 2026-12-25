/**
 * The three write tools: create / update / delete a document.
 *
 * Gate discipline ("两道门", docs/设计/yuque.md):
 *   1. `readOnly` - true by default. Every write tool refuses when it is on.
 *   2. `confirm: true` - must be passed explicitly on every write call.
 *
 * Both checks run **before** the request builder is even called, so a refused
 * write cannot have touched the network (pinned by a call-counting fake fetch).
 *
 * Delete is the sharpest edge here: it is irreversible on Yuque's side, so it
 * gets no convenience path - no "delete by title", no wildcard, one document per
 * confirmed call.
 */
import { fail, assertWriteAllowed, nullable, text } from './tooling.js'
import { buildRuntime, requireReady } from './runtime.js'
import { normalizeNamespace } from './settings.js'

/** Shared pre-flight for the three writes: namespace, then the two gates. */
function prepare(settings, args, action) {
  assertWriteAllowed(settings, args, action)
  const namespace = normalizeNamespace(args?.namespace)
  if (!namespace) throw new Error('yuque: namespace 不能为空（形如 login/repo-name，先用 yuque_repos 看）')
  return namespace
}

function docIdOf(args) {
  const raw = args?.id
  if (raw === undefined || raw === null || raw === '') return ''
  const value = String(raw).trim()
  return value
}

function registerDocCreate(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_doc_create',
    description: '在指定知识库下新建一篇文档（Markdown，`format: markdown` 由本插件固定）。'
      + '命名空间形如 login/repo-name。**写操作**：需要 readOnly=false 且 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: '知识库 namespace，例如 example/mynotes' },
        title: { type: 'string', description: '标题（必填，不能为空）' },
        body: { type: 'string', description: 'Markdown 正文（可以是空字符串）' },
        slug: { type: 'string', description: '可选：自定义 slug（不填由语雀生成）' },
        public: { type: 'boolean', description: '可选：是否公开（不填沿用知识库的默认）' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不发出任何请求）' },
        timeoutMs: { type: 'number', description: '可选超时上限（毫秒）' },
      },
      required: ['namespace', 'title', 'body', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          namespace: { type: 'string' },
          id: nullable('新建文档的 id；未返回时为 null'),
          slug: { type: 'string' },
          title: { type: 'string' },
          updatedAt: nullable('更新时间（ISO）；未返回时为 null'),
          url: nullable('文档地址；未返回时为 null'),
          readOnly: { type: 'boolean' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: `已在 ${value?.namespace ?? args?.namespace} 新建《${value?.title ?? args?.title}》${value?.url ? `\n${value.url}` : ''}` }]
      },
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const { settings, readiness, api } = await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome)
        const namespace = prepare(settings, args, '新建文档')
        requireReady(readiness, '再新建')
        const title = text(args?.title)
        if (!title) throw new Error('yuque: title 不能为空（语雀不允许无标题文档）')
        const body = typeof args?.body === 'string' ? args.body : ''
        const slug = text(args?.slug)
        const isPublic = typeof args?.public === 'boolean' ? args.public : undefined
        const created = await api.createDoc({
          namespace, title, body, slug: slug || undefined, isPublic, timeout: args?.timeoutMs,
        })
        return {
          ok: true,
          namespace,
          id: created.id,
          slug: created.slug,
          title: created.title || title,
          updatedAt: created.updatedAt,
          url: created.slug ? `https://www.yuque.com/${namespace}/${created.slug}` : null,
          readOnly: false,
        }
      } catch (error) {
        throw fail(error, '新建文档')
      }
    },
  })
}

function registerDocUpdate(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_doc_update',
    description: '更新一篇已有文档的标题 / 正文 / slug（只改传了的字段，没传的不动）。'
      + 'namespace + id 定位，id 用数字 id 或 slug 都行。**写操作**：需要 readOnly=false 且 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: '知识库 namespace，例如 example/mynotes' },
        id: { type: 'string', description: '文档 id 或 slug（先用 yuque_docs 看）' },
        title: { type: 'string', description: '新标题（不传则不改）' },
        body: { type: 'string', description: '新正文（Markdown，整篇替换；不传则不改）' },
        slug: { type: 'string', description: '新 slug（不传则不改）' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不发出任何请求）' },
        timeoutMs: { type: 'number', description: '可选超时上限（毫秒）' },
      },
      required: ['namespace', 'id', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          namespace: { type: 'string' },
          id: nullable('更新后返回的 id；未返回时为原 id'),
          slug: { type: 'string' },
          title: { type: 'string' },
          updatedAt: nullable('更新时间（ISO）；未返回时为 null'),
          changed: { type: 'array', items: { type: 'string' } },
          readOnly: { type: 'boolean' },
        },
      },
      render(args, value) {
        const changed = (value?.changed ?? []).join(' / ') || '（无字段变化）'
        return [{ type: 'text', text: `已更新 ${value?.namespace ?? args?.namespace}/${value?.id ?? args?.id}：${changed}` }]
      },
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const { settings, readiness, api } = await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome)
        const namespace = prepare(settings, args, '更新文档')
        requireReady(readiness, '再更新')
        const id = docIdOf(args)
        if (!id) throw new Error('yuque: 更新文档要给 id（数字 id 或 slug，先用 yuque_docs 看）')
        const changed = []
        const patch = { namespace, id, timeout: args?.timeoutMs }
        if (typeof args?.title === 'string') {
          const title = args.title.trim()
          if (!title) throw new Error('yuque: title 传了就不能是空字符串（要改标题就给它内容）')
          patch.title = args.title
          changed.push('title')
        }
        if (typeof args?.body === 'string') {
          patch.body = args.body
          changed.push('body')
        }
        if (typeof args?.slug === 'string' && args.slug.trim()) {
          patch.slug = args.slug.trim()
          changed.push('slug')
        }
        if (!changed.length) {
          throw new Error('yuque: 没有要改的字段：title / body / slug 至少要给一个（否则这次调用什么都不会发生）')
        }
        const updated = await api.updateDoc(patch)
        return {
          ok: true,
          namespace,
          id: updated?.id ?? id,
          slug: updated?.slug ?? '',
          title: updated?.title ?? (patch.title ?? ''),
          updatedAt: updated?.updatedAt ?? null,
          changed,
          readOnly: false,
        }
      } catch (error) {
        throw fail(error, '更新文档')
      }
    },
  })
}

function registerDocDelete(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_doc_delete',
    description: '删除一篇文档（**语雀侧不可撤销**）。namespace + id 定位，一次只删一篇。'
      + '**写操作**：默认只读，需要 readOnly=false 且 confirm=true；删是最危险的动作，不要凭猜测调用。',
    parameters: {
      type: 'object',
      properties: {
        namespace: { type: 'string', description: '知识库 namespace，例如 example/mynotes' },
        id: { type: 'string', description: '文档 id 或 slug（先用 yuque_docs 确认是哪一篇）' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不发出任何请求）' },
        timeoutMs: { type: 'number', description: '可选超时上限（毫秒）' },
      },
      required: ['namespace', 'id', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          namespace: { type: 'string' },
          id: { type: 'string' },
          readOnly: { type: 'boolean' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: `已删除 ${value?.namespace ?? args?.namespace}/${value?.id ?? args?.id}` }]
      },
    },
    timeoutMs: 60_000,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const { settings, readiness, api } = await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome)
        const namespace = prepare(settings, args, '删除文档')
        requireReady(readiness, '再删除')
        const id = docIdOf(args)
        if (!id) throw new Error('yuque: 删除文档要给 id（数字 id 或 slug，先用 yuque_docs 确认是哪一篇）')
        await api.deleteDoc({ namespace, id, timeout: args?.timeoutMs })
        return { ok: true, namespace, id, readOnly: false }
      } catch (error) {
        throw fail(error, '删除文档')
      }
    },
  })
}

export const WRITE_TOOL_NAMES = Object.freeze(['yuque_doc_create', 'yuque_doc_update', 'yuque_doc_delete'])

/**
 * Register the three write tools. Returns their disposers through the caller's
 * disposer list (see `registerTools` in `tools.js`).
 * @param {object} ctx cordis host context
 * @param {{ config?: object, fetchImpl?: typeof fetch, dshHome?: string }} deps
 */
export function registerWriteTools(ctx, deps) {
  const disposers = []
  for (const register of [registerDocCreate, registerDocUpdate, registerDocDelete]) {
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
