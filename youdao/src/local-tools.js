/**
 * The five **local read-only** tools.
 *
 * These never log in, never touch the browser, and never read a cookie: they
 * open the desktop client's SQLite files read-only and answer from there. That
 * makes this the preferred path when the user does not want a second device to
 * sign in (which can kick the phone's session off).
 *
 * Output discipline follows the plugin spec: a field that cannot be read is
 * `null` (never `undefined`), and a failure is a thrown Error whose message says
 * what to do next.
 */
import { fail } from './runtime.js'
import {
  openLocalStore,
} from './local-db.js'
import {
  LOCAL_DEFAULT_LIST_LIMIT, LOCAL_DEFAULT_SEARCH_LIMIT, LOCAL_MAX_LIST_LIMIT, LOCAL_MAX_SEARCH_LIMIT,
  buildNotebookTree, countNotesByParent, findNoteRow, hasBodySet, hydrateSearchRows, notebookIndexFrom,
  notebookTitleOf, queryContentDb, queryListNotes, querySearchDb, readNotebookRows, resolveNotebookIds,
  secondsToIso, bodyTextOf,
} from './local-queries.js'
import { clampLocalMaxChars, composeLocalBody, readEntryFile } from './local-md.js'

/** SQLite can block on the client's writer; 15s covers the 8s busy timeout + work. */
export const LOCAL_TOOL_TIMEOUT_MS = 15_000

/** Annotation-only nullable leaf: the host rejects type arrays (`string|null`). */
const nullable = (type) => ({ description: `${type}｜读不到时为 null` })

const localNumbers = {
  notes: nullable('number'),
  notebooks: nullable('number'),
  trashNotes: nullable('number'),
  trashNotebooks: nullable('number'),
}

/** Run a body with an open store and always close it, including on throw. */
async function withStore(rt, options, run) {
  const settings = await rt.settings()
  const store = await openLocalStore({ settings, ...options })
  try {
    return await run(store, settings)
  } finally {
    store.close()
  }
}

/**
 * The same actionable lock message whether the busy came from opening the db or
 * from a query during execution (the 8s busy timeout expires while SELECTing).
 */
function localFailure(error, what) {
  const message = String(error?.message ?? error)
  // `openReadOnlyDatabase()` already translates lock errors into a complete
  // `youdao: ...` sentence; do not wrap that sentence a second time.
  if (!message.startsWith('youdao: ')
    && /database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(message)) {
    return new Error(`youdao: 本地库被占用了（客户端正在写？已等 8 秒）：${message}。`
      + '稍后重试，或退出有道云客户端再跑。')
  }
  return fail(error, what)
}

/** First column of a one-row query, or `null` when the query cannot run. */
function scalar(db, sql) {
  try {
    const row = db.prepare(sql).get()
    if (!row) return null
    const value = Object.values(row)[0]
    if (value === null || value === undefined) return null
    const numeric = Number(value)
    return Number.isFinite(numeric) ? numeric : null
  } catch {
    return null
  }
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

/** `since` / `until` -> unix seconds; a date-only `until` covers the whole day. */
function dateBound(value, label) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim()
  const millis = Date.parse(text)
  if (!Number.isFinite(millis)) {
    throw new Error(`youdao: ${label} 不是合法 ISO 日期：${text}（例如 2026-10-01 或 2026-10-01T09:00）`)
  }
  const wholeDay = /^\d{4}-\d{2}-\d{2}$/.test(text)
  const end = label === 'until' && wholeDay ? millis + 86_400_000 - 1 : millis
  return Math.floor(end / 1000)
}

function limitOf(value, fallback, max) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.max(1, Math.min(max, Math.round(numeric)))
}

function offsetOf(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric < 0) return 0
  return Math.trunc(numeric)
}

// ----------------------------------------------------------------- status

function registerLocalStatus(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_local_status',
    description: '本地只读模式排障（**先跑这个**）：有道云桌面客户端的 SQLite 在哪、schemaVersion、'
      + '是否像在运行（-wal/最近推送）、笔记/目录/回收站计数、正文总量、warnings。'
      + '不登录、不碰 cookie、不写库。客户端没装或路径不对时给可操作错误。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          dbRoot: { type: 'string' },
          dataDir: { type: 'string' },
          mainDb: { type: 'string' },
          contentDb: nullable('string'),
          searchDb: nullable('string'),
          schemaVersion: nullable('string'),
          clientRunning: { type: 'boolean' },
          counts: { type: 'object', properties: localNumbers },
          bodyChars: nullable('number'),
          lastModifiedAt: nullable('string'),
          walBytes: { type: 'number' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const counts = value?.counts ?? {}
        const lines = [
          `本地库：${value?.dbRoot}`,
          `数据目录：${value?.dataDir}`,
          `主库：${value?.mainDb}（schemaVersion ${value?.schemaVersion ?? '未知'}，-wal ${value?.walBytes ?? 0} 字节）`,
          `客户端似乎${value?.clientRunning ? '在运行' : '没在运行'}（-wal / 最近推送；不枚举进程）`,
          `笔记 ${counts.notes ?? '?'} ｜ 目录 ${counts.notebooks ?? '?'} ｜ 回收站笔记 ${counts.trashNotes ?? '?'} ｜ 回收站目录 ${counts.trashNotebooks ?? '?'}`,
          `正文合计 ${value?.bodyChars ?? '?'} 字符 ｜ 最后修改 ${value?.lastModifiedAt ?? '（无）'}`,
          value?.warnings?.length ? `warnings：\n- ${value.warnings.join('\n- ')}` : 'warnings：无',
        ]
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: LOCAL_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute() {
      try {
        return await withStore(rt, { tolerantSchema: true }, async (store) => {
          const warnings = [...store.warnings]
          const schemaOk = !store.schemaError
          const counts = schemaOk
            ? {
              notes: scalar(store.main, 'SELECT COUNT(*) AS value FROM note WHERE del = 0'),
              notebooks: scalar(store.main, 'SELECT COUNT(*) AS value FROM note_book WHERE del = 0'),
              trashNotes: scalar(store.main, 'SELECT COUNT(*) AS value FROM note WHERE del = 1'),
              trashNotebooks: scalar(store.main, 'SELECT COUNT(*) AS value FROM note_book WHERE del = 1'),
            }
            : { notes: null, notebooks: null, trashNotes: null, trashNotebooks: null }
          let bodyChars = null
          try {
            const content = await store.openContent()
            bodyChars = scalar(content,
              "SELECT SUM(length(content)) AS value FROM contenttable WHERE content IS NOT NULL AND content <> ''") ?? 0
          } catch (error) {
            warnings.push(`正文读不到：${error.message}`)
          }
          if (schemaOk) {
            const encrypted = scalar(store.main, 'SELECT COUNT(*) AS value FROM note WHERE encrypted = 1 AND del = 0')
            if (encrypted) warnings.push(`有 ${encrypted} 条加密笔记：本地库没有可读正文，youdao_local_read 会明确报错。`)
            const lastModified = scalar(store.main, 'SELECT MAX(modifyTime) AS value FROM note WHERE del = 0')
            if (lastModified !== null) {
              return statusValue(store, counts, bodyChars, secondsToIso(lastModified), warnings)
            }
          }
          return statusValue(store, counts, bodyChars, null, warnings)
        })
      } catch (error) {
        throw localFailure(error, '读取本地库状态')
      }
    },
  })
}

function statusValue(store, counts, bodyChars, lastModifiedAt, warnings) {
  const unique = [...new Set(warnings)]
  // Not an error: the client removes its `-wal` on a clean shutdown, and the db
  // is still perfectly readable. But the caller should know the copy may lag.
  if (!store.clientRunning) unique.push('没有 -wal 文件：客户端可能没在运行，读到的是上次同步的数据。')
  return {
    ok: !store.schemaError,
    dbRoot: store.root,
    dataDir: store.dataDir,
    mainDb: store.mainDb,
    contentDb: store.contentDb,
    searchDb: store.searchDb,
    schemaVersion: store.schemaVersion,
    clientRunning: store.clientRunning,
    counts,
    bodyChars,
    lastModifiedAt,
    walBytes: store.walBytes,
    warnings: unique,
  }
}

// ------------------------------------------------------------- notebooks

function registerLocalNotebooks(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_local_notebooks',
    description: '本地目录树（深度优先）：每项 { fileId, title, parentId, depth, noteCount, childCount }。'
      + 'noteCount 是**直接**笔记数，不含子目录；includeTrash=true 时连回收站目录一起给。只读。',
    parameters: {
      type: 'object',
      properties: {
        includeTrash: { type: 'boolean', description: '是否包含回收站里的目录（默认 false）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            fileId: { type: 'string' },
            title: nullable('string'),
            parentId: nullable('string'),
            depth: { type: 'number' },
            noteCount: { type: 'number' },
            childCount: { type: 'number' },
          },
        },
      },
      render(args, value) {
        const lines = (value ?? []).map((row) => `${'  '.repeat(row.depth)}${row.title ?? '(无标题)'} `
          + `[${row.noteCount} 篇 / ${row.childCount} 子目录]`)
        return [{ type: 'text', text: lines.length ? lines.join('\n') : '（没有目录）' }]
      },
    },
    timeoutMs: LOCAL_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const includeTrash = args?.includeTrash === true
        return await withStore(rt, {}, async (store) => buildNotebookTree({
          rows: readNotebookRows(store.main),
          noteCounts: countNotesByParent(store.main, includeTrash),
          includeTrash,
        }))
      } catch (error) {
        throw localFailure(error, '列本地目录')
      }
    },
  })
}

// ------------------------------------------------------------------ list

function registerLocalList(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_local_list',
    description: '本地笔记列表（按 modifyTime 倒序）：{ fileId, title, notebook, notebookId, updatedAt, domain, size, hasBody }。'
      + 'notebook 支持名字子串或 fileId；q 是标题子串；since/until 是 ISO 日期；默认 30 条、上限 200。只读。',
    parameters: {
      type: 'object',
      properties: {
        notebook: { type: 'string', description: '目录名子串或目录 fileId（只匹配该目录，不含子目录）' },
        q: { type: 'string', description: '标题子串（不区分大小写）' },
        since: { type: 'string', description: '起始日期（含），ISO，例如 2026-10-01' },
        until: { type: 'string', description: '结束日期（含），ISO；只写日期时覆盖一整天' },
        limit: { type: 'number', description: `条数，默认 ${LOCAL_DEFAULT_LIST_LIMIT}，上限 ${LOCAL_MAX_LIST_LIMIT}` },
        offset: { type: 'number', description: '跳过前多少条（分页）' },
        includeTrash: { type: 'boolean', description: '是否包含回收站里的笔记（默认 false）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            fileId: { type: 'string' },
            title: nullable('string'),
            notebook: nullable('string'),
            notebookId: nullable('string'),
            updatedAt: nullable('string'),
            domain: { type: 'number' },
            size: nullable('number'),
            hasBody: nullable('boolean'),
          },
        },
      },
      render(args, value) {
        if (!value?.length) return [{ type: 'text', text: '（没有匹配的笔记）' }]
        return [{ type: 'text', text: value.map((row) => `${row.updatedAt ?? '?'}  ${row.notebook ?? '(根目录)'} / `
          + `${row.title ?? '(无标题)'}${row.hasBody === false ? '（无正文）' : ''}  [${row.fileId}]`).join('\n') }]
      },
    },
    timeoutMs: LOCAL_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        return await withStore(rt, {}, async (store) => {
          const notebookRows = readNotebookRows(store.main)
          const byId = notebookIndexFrom(notebookRows)
          const parentIds = resolveNotebookIds(notebookRows, args?.notebook)
          if (parentIds && parentIds.size === 0) return []
          const rows = queryListNotes(store.main, {
            parentIds,
            q: typeof args?.q === 'string' ? args.q.trim() : '',
            sinceSec: dateBound(args?.since, 'since'),
            untilSec: dateBound(args?.until, 'until'),
            includeTrash: args?.includeTrash === true,
            limit: limitOf(args?.limit, LOCAL_DEFAULT_LIST_LIMIT, LOCAL_MAX_LIST_LIMIT),
            offset: offsetOf(args?.offset),
          })
          const ids = rows.map((row) => String(row.fileId))
          let bodyIds = null
          if (ids.length) {
            try {
              bodyIds = hasBodySet(await store.openContent(), ids)
            } catch {
              bodyIds = null
            }
          }
          return rows.map((row) => ({
            fileId: String(row.fileId),
            title: row.title ?? null,
            notebook: notebookTitleOf(byId, row.parentId),
            // A note directly under the virtual root has a parentId that is not
            // a folder; report null rather than an id the caller cannot resolve.
            notebookId: row.parentId && byId.has(String(row.parentId)) ? String(row.parentId) : null,
            updatedAt: secondsToIso(row.modifyTime),
            domain: numberOrNull(row.domain) ?? 0,
            size: numberOrNull(row.size),
            hasBody: bodyIds === null ? null : bodyIds.has(String(row.fileId)),
          }))
        })
      } catch (error) {
        throw localFailure(error, '列本地笔记')
      }
    },
  })
}

// ------------------------------------------------------------------ read

function registerLocalRead(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_local_read',
    description: '读本地笔记正文（只读）：{ fileId, title, notebook, updatedAt, domain, bodyText, bodyFormat, source, truncated, totalChars }。'
      + 'domain=1 且有 entryPath 时**优先读磁盘文件**（权威），失败才回退库里的副本；截断按字符，默认 20000。',
    parameters: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: '笔记 fileId（用 youdao_local_list 查）' },
        maxChars: { type: 'number', description: `最多返回多少字符，默认 20000（上限 200000）` },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          fileId: { type: 'string' },
          title: nullable('string'),
          notebook: nullable('string'),
          updatedAt: nullable('string'),
          domain: { type: 'number' },
          bodyText: { type: 'string' },
          bodyFormat: { type: 'string' },
          source: { type: 'string' },
          truncated: { type: 'boolean' },
          totalChars: { type: 'number' },
        },
      },
      render(args, value) {
        return [{
          type: 'text',
          text: `${value?.title ?? '(无标题)'}（${value?.notebook ?? '根目录'}，${value?.updatedAt ?? '时间未知'}，`
            + `来源 ${value?.source}，${value?.totalChars ?? 0} 字符${value?.truncated ? '，已截断' : ''}）\n\n${value?.bodyText ?? ''}`,
        }]
      },
    },
    timeoutMs: LOCAL_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const fileId = typeof args?.fileId === 'string' ? args.fileId.trim() : ''
        if (!fileId) throw new Error('youdao: fileId 不能为空；先用 youdao_local_list 查 id。')
        return await withStore(rt, {}, async (store) => {
          const row = findNoteRow(store.main, fileId)
          if (!row) {
            throw new Error(`youdao: 没找到这条笔记（fileId=${fileId}）；它可能是目录，或者 id 写错了——用 youdao_local_list 查一下。`)
          }
          if (numberOrNull(row.encrypted) === 1) {
            throw new Error('youdao: 这条笔记是加密的（encrypted=1），本地库里没有可读正文；'
              + '要读它只能用浏览器会话模式，在你已登录的 note.youdao.com 页面里读。')
          }
          const byId = notebookIndexFrom(readNotebookRows(store.main))
          let source = 'db'
          let raw = null
          if (numberOrNull(row.domain) === 1 && row.entryPath) {
            const fromFile = await readEntryFile(row.entryPath)
            if (fromFile !== null) {
              raw = fromFile
              source = 'entryPath'
            }
          }
          if (raw === null) raw = bodyTextOf(await store.openContent(), fileId)
          const body = composeLocalBody(raw, { source, maxChars: clampLocalMaxChars(args?.maxChars) })
          return {
            fileId: String(row.fileId),
            title: row.title ?? null,
            notebook: notebookTitleOf(byId, row.parentId),
            updatedAt: secondsToIso(row.modifyTime),
            domain: numberOrNull(row.domain) ?? 0,
            bodyText: body.bodyText,
            bodyFormat: body.bodyFormat,
            source: body.source,
            truncated: body.truncated,
            totalChars: body.totalChars,
          }
        })
      } catch (error) {
        throw localFailure(error, '读本地笔记')
      }
    },
  })
}

// ---------------------------------------------------------------- search

function registerLocalSearch(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_local_search',
    description: '本地全文搜索（只读）：在正文里找 q（≥2 字符），返回 { fileId, title, notebook, updatedAt, snippet }，'
      + 'snippet 是命中处前后各 60 字符。用 LIKE 扫库（MATCH 需要客户端私有分词器，会报 no such tokenizer）。'
      + '搜索库不在时退回内容库。默认 20 条、上限 100。',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: '要搜的字符串（至少 2 个字符，不区分大小写）' },
        limit: { type: 'number', description: `条数，默认 ${LOCAL_DEFAULT_SEARCH_LIMIT}，上限 ${LOCAL_MAX_SEARCH_LIMIT}` },
        notebook: { type: 'string', description: '只搜这个目录（名字子串或 fileId）' },
      },
      required: ['q'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            fileId: { type: 'string' },
            title: nullable('string'),
            notebook: nullable('string'),
            updatedAt: nullable('string'),
            snippet: { type: 'string' },
          },
        },
      },
      render(args, value) {
        if (!value?.length) return [{ type: 'text', text: `（没有命中「${args?.q ?? ''}」）` }]
        return [{ type: 'text', text: value.map((row) => `${row.updatedAt ?? '?'}  ${row.notebook ?? '(根目录)'} / `
          + `${row.title ?? '(无标题)'}  [${row.fileId}]\n  …${row.snippet}…`).join('\n') }]
      },
    },
    timeoutMs: LOCAL_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        const query = typeof args?.q === 'string' ? args.q.trim() : ''
        if (Array.from(query).length < 2) {
          throw new Error('youdao: 搜索词至少 2 个字符。本地库用 LIKE 扫正文，太短的词几乎每条都命中。')
        }
        const limit = limitOf(args?.limit, LOCAL_DEFAULT_SEARCH_LIMIT, LOCAL_MAX_SEARCH_LIMIT)
        return await withStore(rt, {}, async (store) => {
          const notebookRows = readNotebookRows(store.main)
          const byId = notebookIndexFrom(notebookRows)
          const notebookIds = resolveNotebookIds(notebookRows, args?.notebook)
          if (notebookIds && notebookIds.size === 0) return []
          let rows
          let source = 'search'
          try {
            rows = querySearchDb(await store.openSearch(), { q: query, notebookIds, limit })
          } catch (searchError) {
            source = 'content'
            try {
              rows = queryContentDb(await store.openContent(), { q: query, limit })
            } catch (contentError) {
              throw new Error(`youdao: 搜索库和内容库都读不到：${searchError.message}；${contentError.message}`)
            }
          }
          let hits = hydrateSearchRows({ main: store.main, notebookById: byId, notebookIds, rows, q: query })
          if (source === 'content') {
            hits = hits.sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
          }
          return hits.slice(0, limit)
        })
      } catch (error) {
        throw localFailure(error, '搜本地笔记')
      }
    },
  })
}

export {
  registerLocalStatus, registerLocalNotebooks, registerLocalList, registerLocalRead, registerLocalSearch,
}
