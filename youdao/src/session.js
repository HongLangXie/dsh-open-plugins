/**
 * Browser-session mode: turn one operation into a script that runs **inside the
 * user's already logged-in `note.youdao.com` tab** - either through the local
 * browser-control bridge or by handing the text to `browser_evaluate`.
 *
 * Why this exists: the cookie mode (src/cookie.js + src/client.js) works, but it
 * makes the user copy `YNOTE_*` cookies by hand. Here the browser already holds
 * the session, `fetch` is same-origin, and httpOnly would not matter - so this
 * module never reads, stores or returns a cookie value. It only produces text.
 *
 * Three rules the generated scripts keep (pinned by test/session.test.mjs):
 *   1. every caller value enters through `JSON.stringify` (session-scripts.js);
 *   2. no cookie value is ever returned - `status` reports `cstkPresent: true/false`
 *      only, and `cstk` is read in-script just to sign the requests;
 *   3. the script always resolves to plain JSON (never a `Response`), and every
 *      failure becomes `{ ok: false, error: '...' }` instead of a thrown error.
 *
 * The heavy parts live next door: the shared in-page helpers in
 * session-scripts.js, the six action bodies in session-bodies.js.
 */
import { normalizePath } from './paths.js'
import { PREAMBLE, wrap } from './session-scripts.js'
import {
  appendReadBody, appendWriteBody, createBody, listBody, readBody, readyBody, statusBody,
} from './session-bodies.js'

/** The origin the script has to run on: its cookies carry the session. */
export const SESSION_PAGE_URL = 'https://note.youdao.com/'

/** Every action `youdao_session_script` accepts, in a stable order. */
export const SESSION_ACTIONS = Object.freeze([
  'status', 'list', 'read', 'create', 'append_read', 'append_write',
])

/** Bounds, mirrored from the cookie client so both modes behave alike. */
export const DEFAULT_SESSION_MAX_CHARS = 20000
export const MAX_SESSION_MAX_CHARS = 200000
export const DEFAULT_SESSION_LIST_LIMIT = 100
export const MAX_SESSION_LIST_LIMIT = 500
const MIN_SESSION_MAX_CHARS = 200

/** `limit` for one listing, clamped into the published range. */
export function clampSessionLimit(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_SESSION_LIST_LIMIT
  return Math.min(MAX_SESSION_LIST_LIMIT, Math.max(1, Math.floor(number)))
}

/** How many characters one read may bring back through the page. */
export function clampSessionMaxChars(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return DEFAULT_SESSION_MAX_CHARS
  return Math.min(MAX_SESSION_MAX_CHARS, Math.max(MIN_SESSION_MAX_CHARS, Math.floor(number)))
}

function textOf(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function unknownAction(action) {
  return new Error(
    `youdao: 不认识的动作「${textOf(action) || '(空)'}」。可用动作：${SESSION_ACTIONS.join(' / ')}`,
  )
}

function requireTitle(title) {
  const clean = textOf(title).trim()
  if (!clean) throw new Error('youdao: 新建笔记要给 title（不能为空）')
  if (/[\\/]/.test(clean)) {
    throw new Error('youdao: title 里不能有 / 或 \\（它决定笔记路径）；要放进子目录请用 folder 参数')
  }
  return clean.toLowerCase().endsWith('.md') ? clean : `${clean}.md`
}

/**
 * Build the script for one action.
 *
 * @param {string} action one of {@link SESSION_ACTIONS}
 * @param {object} [args] action arguments (names match the tool parameters)
 * @returns {{ action: string, url: string, script: string, expect: string, note: string }}
 */
export function buildSessionScript(action, args = {}) {
  switch (action) {
    case 'status':
      return {
        action,
        url: SESSION_PAGE_URL,
        script: wrap(PREAMBLE + statusBody()),
        expect: '返回值 ok:true 且 loggedIn:true，并且 rootId 非空；cstkPresent 只说明 cookie 在不在。',
        note: '把 script 原样作为 browser_evaluate 的 expression，在 note.youdao.com 的标签页里跑。'
          + 'ok:false 时先让人在这个标签页重新登录，再跑一次 youdao_session_ready。',
      }

    case 'list': {
      const path = normalizePath(textOf(args.path) || '/')
      const dirId = textOf(args.dirId).trim()
      const recursive = args.recursive === true
      const limit = clampSessionLimit(args.limit)
      return {
        action,
        url: SESSION_PAGE_URL,
        script: wrap(PREAMBLE + listBody(path, dirId, recursive, limit)),
        expect: `返回值 ok:true 且 entries 是数组；path 回显目标目录，returned 不超过 ${limit}。`,
        note: '拿到 entries 后用其中条目的 path 继续：读正文用 action:read，列子目录用 action:list。'
          + 'recursive:false 只列一层；truncated:true 说明还有没返回的条目。',
      }
    }

    case 'read': {
      const path = textOf(args.path).trim()
      const id = textOf(args.id).trim()
      if (!path && !id) throw new Error('youdao: read 需要给 path 或 id 之一（先用 action:list 看看有什么）')
      const maxChars = clampSessionMaxChars(args.maxChars)
      return {
        action,
        url: SESSION_PAGE_URL,
        script: wrap(PREAMBLE + readBody(path ? normalizePath(path) : '', id, maxChars)),
        expect: '返回值 ok:true，text 是正文文本；truncated 为 false，或 totalChars 大于 chars。',
        note: `正文最多带 ${maxChars} 字符回来；truncated:true 时加大 maxChars 再跑一次。`
          + 'format 是 md / xml / json / html，富文本只做降级，不代表能原样写回。',
      }
    }

    case 'create': {
      const folderPath = normalizePath(textOf(args.folder) || '/')
      const name = requireTitle(args.title)
      const content = textOf(args.content)
      return {
        action,
        url: SESSION_PAGE_URL,
        script: wrap(PREAMBLE + createBody(folderPath, name, content)),
        expect: '返回值 ok:true，且 fileId 以 WEB 开头（35 个字符）；path 是新笔记的完整路径。',
        note: '这段脚本会真的新建一篇 Markdown 笔记，做不到撤销：跑之前自己先确认 folder 与 title。'
          + '返回的 fileId / parentId 留给后面 action:append_write 用。',
      }
    }

    case 'append_read': {
      const path = textOf(args.path).trim()
      const id = textOf(args.id).trim()
      if (!path && !id) throw new Error('youdao: append_read 需要给 path 或 id 之一（先用 action:list 找到那篇）')
      const maxChars = clampSessionMaxChars(args.maxChars ?? MAX_SESSION_MAX_CHARS)
      return {
        action,
        url: SESSION_PAGE_URL,
        script: wrap(PREAMBLE + appendReadBody(path ? normalizePath(path) : '', id, maxChars)),
        expect: '返回值 ok:true，且 fileId / parentId / name / oldBody 都有值；format 应当是 md。',
        note: '把 oldBody 先落成本地备份（<DSH_HOME>/youdao/backups/），再调 action:append_write。'
          + 'truncated:true 时不要写回（备份不完整，写回会把原文截断）。',
      }
    }

    case 'append_write': {
      const fileId = textOf(args.fileId).trim()
      const parentId = textOf(args.parentId).trim()
      const name = textOf(args.name).trim()
      const body = textOf(args.body)
      if (!fileId || !parentId || !name) {
        throw new Error('youdao: append_write 需要 fileId / parentId / name（先用 action:append_read 拿到它们）')
      }
      if (!body) throw new Error('youdao: append_write 的 body 不能为空（空正文等于清空整篇）')
      return {
        action,
        url: SESSION_PAGE_URL,
        script: wrap(PREAMBLE + appendWriteBody(fileId, parentId, name, body)),
        expect: '返回值 ok:true，chars 等于传入 body 的字符数。',
        note: 'body 必须是完整新正文（原文 + 新增），这段脚本整篇覆盖写回、没有撤销：'
          + '跑之前确认已经用 action:append_read 拿到原文并落过备份。',
      }
    }

    default:
      throw unknownAction(action)
  }
}

/**
 * The tiny "is this tab logged in?" probe.
 * @returns {{ action: string, url: string, script: string, expect: string, note: string }}
 */
export function buildReadyScript() {
  return {
    action: 'ready',
    url: SESSION_PAGE_URL,
    script: wrap(readyBody()),
    expect: '返回值 ok:true 且 loggedIn:true（rootId 非空）就说明这个标签页可以直接跑后续脚本。',
    note: '用 browser_evaluate 在这段脚本上跑一次即可；ok:false 就让人手动登录后重跑。'
      + '它只报 cstkPresent 布尔，不含任何 cookie 值。',
  }
}
