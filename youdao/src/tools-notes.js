/**
 * The four note tools: list / read / create / append.
 *
 * Read tools take one request each; the two write tools pass both gates first
 * (see runtime.js) and `append` additionally writes a local backup **before** it
 * overwrites anything on the server.
 *
 * Every output object uses `null` / `''` for missing values, never `undefined`:
 * an `undefined` property makes the host reject the whole tool result as "not
 * lossless JSON" (plugin spec 6).
 */
import { writeBackup } from './backup.js'
import { joinPath, normalizePath, parentPath } from './paths.js'
import { newFileId, newTransactionId } from './client.js'
import { detectFormat, toPlainText, truncateText } from './parse.js'
import {
  DEFAULT_LIST_LIMIT, DEFAULT_TOOL_TIMEOUT_MS, MAX_LIST_LIMIT, MAX_SCAN_DEPTH, MAX_SCAN_REQUESTS,
  assertWriteAllowed, fail, textOf,
} from './runtime.js'
import { clampMaxReadChars } from './settings.js'

/** Human label for a body encoding, used in refusal messages. */
function formatLabel(format) {
  if (format === 'md') return 'Markdown'
  if (format === 'xml') return 'XML 富文本'
  if (format === 'json') return 'JSON 富文本'
  return '老式 HTML 富文本'
}

/** `limit` for one listing, clamped into the published range. */
function clampLimit(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIST_LIMIT
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(number)))
}

/** Directories first, then by name - the order a person reads a folder in. */
function sortEntries(entries) {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })
}

// -------------------------------------------------------------------- list

export function registerList(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_list',
    description: '列出有道云笔记的一个目录：条目 id / 名称 / 是否目录 / 修改时间 / 完整路径。'
      + `只读。默认只列一层（recursive=false），limit 默认 ${DEFAULT_LIST_LIMIT}，上限 ${MAX_LIST_LIMIT}。`,
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录路径，默认 "/"（根目录）。例如 "/工作" 或 "/工作/周报"' },
        recursive: { type: 'boolean', description: '是否递归展开子目录（默认 false；递归有请求上限，扫不完会如实标 truncated）' },
        limit: { type: 'number', description: `最多返回多少条，默认 ${DEFAULT_LIST_LIMIT}，上限 ${MAX_LIST_LIMIT}` },
        timeoutMs: { type: 'number', description: `可选单次请求超时（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          dirId: { type: 'string' },
          recursive: { type: 'boolean' },
          scannedDirs: { type: 'number' },
          total: { type: 'number' },
          returned: { type: 'number' },
          truncated: { type: 'boolean' },
          entries: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                isDir: { type: 'boolean' },
                modifiedAt: { type: 'string' },
                path: { type: 'string' },
              },
            },
          },
        },
      },
      render(args, value) {
        const rows = (value?.entries ?? []).map((entry) => (
          `${entry.isDir ? '📁' : '📄'} ${entry.path}`
          + `${entry.modifiedAt ? `  (${entry.modifiedAt.slice(0, 16).replace('T', ' ')})` : ''}`
        ))
        const head = `目录 ${value?.path ?? args?.path ?? '/'}：扫描 ${value?.scannedDirs ?? 0} 个目录，`
          + `拿到 ${value?.total ?? 0} 条，返回 ${value?.returned ?? 0} 条`
          + `${value?.truncated ? '（已截断）' : ''}`
        return [{ type: 'text', text: [head, ...rows].join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      let secret = ''
      try {
        const conn = await rt.connect()
        secret = conn.secret
        const timeoutMs = args?.timeoutMs ?? conn.settings.timeoutMs
        const path = normalizePath(textOf(args?.path) || '/')
        const recursive = args?.recursive === true
        const limit = clampLimit(args?.limit)
        const dir = await conn.client.resolvePath(path, timeoutMs)
        if (!dir.isDir) {
          throw new Error(`youdao: 「${path}」是一篇笔记，不是目录。看内容用 youdao_read，看它的父目录用 youdao_list path="${parentPath(path)}"`)
        }

        const collected = []
        const queue = [{ id: dir.id, path, depth: 0 }]
        let scannedDirs = 0
        while (queue.length && collected.length < limit && scannedDirs < MAX_SCAN_REQUESTS) {
          const current = queue.shift()
          scannedDirs += 1
          const listed = await conn.client.listChildren(current.id, timeoutMs)
          for (const entry of listed.entries) {
            const entryPath = joinPath(current.path, entry.name)
            collected.push({
              id: entry.id,
              name: entry.name,
              isDir: entry.isDir,
              // Empty string, never `null`/`undefined`: the output schema says
              // "string" and an `undefined` property fails the host's lossless
              // JSON check outright (plugin spec 6).
              modifiedAt: entry.modifiedAt ?? '',
              path: entryPath,
            })
            if (recursive && entry.isDir && current.depth < MAX_SCAN_DEPTH) {
              queue.push({ id: entry.id, path: entryPath, depth: current.depth + 1 })
            }
          }
        }

        const entries = sortEntries(collected).slice(0, limit)
        return {
          path,
          dirId: dir.id,
          recursive,
          scannedDirs,
          total: collected.length,
          returned: entries.length,
          truncated: collected.length > entries.length,
          entries,
        }
      } catch (error) {
        throw fail(error, '列目录', secret)
      }
    },
  })
}

// -------------------------------------------------------------------- read

export function registerRead(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_read',
    description: '读一篇有道云笔记的正文，返回可读纯文本（.md 原样返回；XML/JSON/HTML 富文本降级成文字）。'
      + '给 path 或 id 之一；正文默认最多 20000 字符（可在 youdao_configure 里调 maxReadChars）。只读。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '笔记完整路径，例如 "/工作/周报.md"（优先于 id）' },
        id: { type: 'string', description: '笔记 id（youdao_list 给出的那个）。只给 id 时名称与格式靠正文推断' },
        maxChars: { type: 'number', description: '本次最多返回多少字符（默认用设置里的 maxReadChars）' },
        timeoutMs: { type: 'number', description: `可选单次请求超时（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          noteId: { type: 'string' },
          name: { type: 'string' },
          path: { type: 'string' },
          format: { type: 'string' },
          formatFrom: { type: 'string' },
          chars: { type: 'number' },
          totalChars: { type: 'number' },
          truncated: { type: 'boolean' },
          text: { type: 'string' },
        },
      },
      render(args, value) {
        const head = `${value?.name || '(未知名称)'} ［${value?.format ?? '?'}${value?.formatFrom === 'content' ? '，按正文判断' : ''}］`
          + `${value?.truncated ? ` 已截断：${value?.chars ?? 0}/${value?.totalChars ?? 0} 字符` : ` ${value?.totalChars ?? 0} 字符`}`
        return [{ type: 'text', text: [head, '', value?.text ?? ''].join('\n') }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      let secret = ''
      try {
        const conn = await rt.connect()
        secret = conn.secret
        const timeoutMs = args?.timeoutMs ?? conn.settings.timeoutMs
        const pathArg = textOf(args?.path).trim()
        const idArg = textOf(args?.id).trim()
        if (!pathArg && !idArg) {
          throw new Error('youdao: 需要给 path 或 id 之一（先用 youdao_list 看看有什么）')
        }

        let noteId = idArg
        let name = ''
        let notePath = ''
        if (pathArg) {
          const resolved = await conn.client.resolvePath(pathArg, timeoutMs)
          if (resolved.isDir) {
            throw new Error(`youdao: 「${pathArg}」是目录，不是笔记；列目录用 youdao_list`)
          }
          noteId = resolved.id
          name = resolved.name
          notePath = resolved.path
        }
        if (!noteId) throw new Error('youdao: 没解析出笔记 id（路径可能写错了）')

        const { body } = await conn.client.download(noteId, timeoutMs)
        const detected = detectFormat({ name, body })
        const full = toPlainText(body, detected.format)
        const limit = clampMaxReadChars(args?.maxChars ?? conn.settings.maxReadChars)
        const cut = truncateText(full, limit)
        return {
          noteId,
          name,
          path: notePath,
          format: detected.format,
          formatFrom: detected.from,
          chars: cut.text.length,
          totalChars: cut.totalChars,
          truncated: cut.truncated,
          text: cut.text,
        }
      } catch (error) {
        throw fail(error, '读正文', secret)
      }
    },
  })
}

// ------------------------------------------------------------------ create

export function registerCreate(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_note_create',
    description: '在指定目录新建一篇 **Markdown** 笔记（domain=1）。标题不带 .md 会自动补上。'
      + '**写操作**：需要 readOnly=false 且 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: '放进哪个目录，默认 "/"（根目录）' },
        title: { type: 'string', description: '标题（必填；不含 / 或 \\，.md 后缀会自动补）' },
        content: { type: 'string', description: 'Markdown 正文' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不发出任何请求）' },
        timeoutMs: { type: 'number', description: `可选单次请求超时（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: ['title', 'content', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          name: { type: 'string' },
          path: { type: 'string' },
          chars: { type: 'number' },
          readOnly: { type: 'boolean' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: value?.ok
          ? `已新建 Markdown 笔记：${value.path}（id=${value.id}，${value.chars} 字符）`
          : '新建未执行' }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      let secret = ''
      try {
        const settings = await rt.settings()
        assertWriteAllowed(settings, args, '新建笔记')

        const title = textOf(args?.title).trim()
        if (!title) throw new Error('youdao: title 不能为空')
        if (/[\\/]/.test(title)) {
          throw new Error('youdao: title 里不能有 / 或 \\（它决定笔记的路径）；要放进子目录请用 folder 参数')
        }
        const content = textOf(args?.content)
        const folderPath = normalizePath(textOf(args?.folder) || '/')

        const conn = await rt.connect()
        secret = conn.secret
        const timeoutMs = args?.timeoutMs ?? conn.settings.timeoutMs
        const folder = await conn.client.resolvePath(folderPath, timeoutMs)
        if (!folder.isDir) {
          throw new Error(`youdao: 「${folderPath}」是笔记不是目录，不能往里新建`)
        }

        const name = title.toLowerCase().endsWith('.md') ? title : `${title}.md`
        const nowMs = Date.now()
        const fileId = newFileId()
        await conn.client.push({
          fileId,
          parentId: folder.id,
          name,
          domain: 1,
          createTime: nowMs,
          modifyTime: nowMs,
          bodyString: content,
          reqFrom: 'create',
          transactionId: newTransactionId(),
          transactionTime: nowMs,
        }, timeoutMs)
        return {
          ok: true,
          id: fileId,
          name,
          path: joinPath(folderPath, name),
          chars: content.length,
          readOnly: false,
        }
      } catch (error) {
        throw fail(error, '新建笔记', secret)
      }
    },
  })
}

// ------------------------------------------------------------------ append

export function registerAppend(ctx, rt) {
  return ctx.tools.register({
    name: 'youdao_note_append',
    description: '在一篇 **Markdown** 笔记末尾追加内容。流程：读当前正文 → 先备份到 '
      + '<DSH_HOME>/youdao/backups/ → 拼接 → 整篇写回（req_from=save）。'
      + '富文本笔记（XML/JSON/HTML）会拒绝追加，避免写坏。**写操作**：需要 readOnly=false 且 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '笔记完整路径，例如 "/工作/周报.md"（优先于 id）' },
        id: { type: 'string', description: '笔记 id。只给 id 时会先在目录树里找它（有限深度），找不到就要求改传 path' },
        content: { type: 'string', description: '要追加的 Markdown 文本' },
        separator: { type: 'string', description: '与原文之间的分隔，默认 "\\n\\n"（两个换行）' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不发出任何请求）' },
        timeoutMs: { type: 'number', description: `可选单次请求超时（毫秒），默认 ${DEFAULT_TOOL_TIMEOUT_MS}` },
      },
      required: ['content', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          name: { type: 'string' },
          path: { type: 'string' },
          separator: { type: 'string' },
          addedChars: { type: 'number' },
          charsBefore: { type: 'number' },
          charsAfter: { type: 'number' },
          backupPath: { type: 'string' },
          readOnly: { type: 'boolean' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: value?.ok
          ? `已追加 ${value.addedChars} 字符到 ${value.path || value.name}（${value.charsBefore} → ${value.charsAfter} 字符）\n原文备份：${value.backupPath}`
          : '追加未执行' }]
      },
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      let secret = ''
      try {
        const settings = await rt.settings()
        assertWriteAllowed(settings, args, '追加内容')

        const content = textOf(args?.content)
        if (!content) throw new Error('youdao: content 不能为空（追加空内容没有意义）')
        const separator = args?.separator === undefined ? '\n\n' : textOf(args?.separator)
        const pathArg = textOf(args?.path).trim()
        const idArg = textOf(args?.id).trim()
        if (!pathArg && !idArg) {
          throw new Error('youdao: 需要给 path 或 id 之一（先用 youdao_list 找到那篇）')
        }

        const conn = await rt.connect()
        secret = conn.secret
        const timeoutMs = args?.timeoutMs ?? conn.settings.timeoutMs

        let target
        if (pathArg) {
          const resolved = await conn.client.resolvePath(pathArg, timeoutMs)
          if (resolved.isDir) {
            throw new Error(`youdao: 「${pathArg}」是目录，不能追加；要新建笔记用 youdao_note_create`)
          }
          const parent = await conn.client.resolvePath(parentPath(resolved.path), timeoutMs)
          target = { id: resolved.id, name: resolved.name, path: resolved.path, parentId: parent.id }
        } else {
          const located = await conn.client.locateById(idArg, { timeoutMs })
          if (!located) {
            throw new Error(`youdao: 按 id「${idArg}」没在目录树里找到（只扫了有限几层）。请改传 path。`)
          }
          if (located.isDir) {
            throw new Error(`youdao: id「${idArg}」是目录，不能追加`)
          }
          target = { id: located.id, name: located.name, path: located.path, parentId: located.parentId }
        }

        const { body } = await conn.client.download(target.id, timeoutMs)
        const detected = detectFormat({ name: target.name, body })
        if (detected.format !== 'md') {
          throw new Error(
            `youdao: 「${target.name || target.id}」是${formatLabel(detected.format)}，不是 Markdown。`
            + '往富文本里写 Markdown 会把它的结构写坏，所以这次没有执行、也没有改动任何东西。'
            + '改它请在网页里编辑；要记新东西用 youdao_note_create 新建一篇 Markdown。',
          )
        }

        const current = toPlainText(body, 'md')
        const addition = current.length === 0 ? content : `${separator}${content}`
        const next = `${current}${addition}`

        // Backup first: the push below is not reversible and Youdao has no undo.
        const backup = await writeBackup({ dshHome: rt.dshHome, noteId: target.id, text: current })

        const nowMs = Date.now()
        try {
          await conn.client.push({
            fileId: target.id,
            parentId: target.parentId,
            name: target.name,
            domain: 1,
            createTime: nowMs,
            modifyTime: nowMs,
            bodyString: next,
            reqFrom: 'save',
            transactionId: newTransactionId(),
            transactionTime: nowMs,
          }, timeoutMs)
        } catch (error) {
          const detail = fail(error, '写回笔记', secret).message
          throw new Error(`${detail}（原文已备份到 ${backup.path}，可手工恢复）`)
        }

        return {
          ok: true,
          id: target.id,
          name: target.name,
          path: target.path,
          separator,
          addedChars: content.length,
          charsBefore: current.length,
          charsAfter: next.length,
          backupPath: backup.path,
          readOnly: false,
        }
      } catch (error) {
        throw fail(error, '追加内容', secret)
      }
    },
  })
}
