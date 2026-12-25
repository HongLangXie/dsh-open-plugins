/**
 * Local read-only mode: find the desktop client's SQLite files, open them
 * **read-only**, and explain exactly what is wrong when that is impossible.
 *
 * The client's databases are a **foreign, live** source:
 *
 *   - they belong to another process (`ynote-desktop.exe`), which may be writing
 *     right now (the main db is `journal_mode=wal`, so a `-wal` file is normal);
 *   - their schema is not ours and changes with the client version;
 *   - nothing here may ever write to them. Every connection is opened with
 *     `{ readOnly: true }`, `PRAGMA query_only = 1` is set as a second seatbelt,
 *     and this file contains no write statement or write helper at all.
 *
 * `node:sqlite` is imported **dynamically** (Node 22.5+) so a host on an older
 * Node loads the plugin fine and only the five `youdao_local_*` tools fail, with
 * a message that names the version requirement. The browser-session and cookie
 * modes do not depend on it.
 *
 * Why two connections instead of `ATTACH`: the data lives in three files
 * (`main`, `-content`, `-search`). Two `DatabaseSync` handles avoid URI quoting
 * entirely and keep the read path obvious; a single tool call opens only the
 * files it needs and closes them in `finally`.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** The client itself waits, so a transient reader/writer overlap is survivable. */
export const LOCAL_BUSY_TIMEOUT_MS = 8_000

/** `-wal` present, or a recent `db_state.lastPushTime`, means "the client is live". */
export const LOCAL_CLIENT_ALIVE_MS = 10 * 60 * 1000

/** `node:sqlite` shipped in Node 22.5.0. */
export const LOCAL_MIN_NODE = Object.freeze({ major: 22, minor: 5 })

/** The directory under `<userId>` that holds the three databases. */
export const LOCAL_DATA_DIR = 'ynote-data'

const CONTENT_SUFFIX = '-content.db'
const SEARCH_SUFFIX = '-search.db'

/**
 * Columns this plugin actually reads. `note` and `note_book` share one shape in
 * the observed schema; only the subset below is touched, so a client that adds
 * columns keeps working, while a rename is caught with an actionable error.
 */
const NOTE_REQUIRED = Object.freeze([
  'fileId', 'title', 'parentId', 'modifyTime', 'del', 'domain', 'size', 'entryPath', 'encrypted', 'dir',
])
const NOTEBOOK_REQUIRED = Object.freeze([
  'fileId', 'title', 'parentId', 'del', 'dir',
])

/** `-search` needs these for plain `LIKE`; `MATCH` is unusable (private tokenizer). */
const SEARCH_REQUIRED = Object.freeze(['file_id', 'folder_id', 'file_title', 'modified_time', 'deleted', 'file_content'])

/** `-content` is an FTS5 table, but plain `SELECT` works; only `title` is ignored. */
const CONTENT_REQUIRED = Object.freeze(['fileId', 'content'])

const nodeVersion = (version) => String(version ?? process.versions.node).split('.').map((part) => Number(part) || 0)

/** Is this Node new enough for `node:sqlite`? */
export function supportsLocalSqlite(version = process.versions.node) {
  const [major, minor] = nodeVersion(version)
  return major > LOCAL_MIN_NODE.major || (major === LOCAL_MIN_NODE.major && minor >= LOCAL_MIN_NODE.minor)
}

/** The one message a Node < 22.5 host should see from the local tools. */
export function sqliteRequirementMessage(version = process.versions.node) {
  return `youdao: 本地只读模式需要 Node 22.5+（当前 ${version}；node:sqlite 从 22.5 才有）。`
    + '升级 Node，或继续用浏览器会话模式 / cookie 模式——那两条不依赖 node:sqlite。'
}

let sqliteModulePromise = null

/**
 * Load `node:sqlite` once, lazily.
 *
 * A host on Node 20 must still load the plugin (the other thirteen tools work),
 * so this cannot be a top-level import. The rejection is cached on purpose: the
 * Node version will not change inside one process, and retrying only hides the
 * real cause.
 * @returns {Promise<{ DatabaseSync: Function }>}
 */
export function loadLocalSqlite(version = process.versions.node) {
  if (!sqliteModulePromise) {
    sqliteModulePromise = (async () => {
      if (!supportsLocalSqlite(version)) throw new Error(sqliteRequirementMessage(version))
      let module
      try {
        module = await import('node:sqlite')
      } catch (error) {
        throw new Error(`youdao: 这个 Node 加载不了 node:sqlite（${error?.message ?? error}）。`
          + '本地只读模式需要 Node 22.5+；浏览器会话模式 / cookie 模式不受影响。')
      }
      if (typeof module?.DatabaseSync !== 'function') {
        throw new Error('youdao: node:sqlite 里没有 DatabaseSync（Node 版本过旧或该构建裁掉了 SQLite）。'
          + '本地只读模式需要 Node 22.5+。')
      }
      return module
    })()
  }
  return sqliteModulePromise
}

/** `%APPDATA%\ynote-desktop`; `''` when the variable is missing off Windows. */
export function defaultLocalDbRoot(env = process.env) {
  const fromEnv = typeof env.APPDATA === 'string' ? env.APPDATA.trim() : ''
  const appData = fromEnv || (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Roaming') : '')
  return appData ? path.join(appData, 'ynote-desktop') : ''
}

/**
 * Expand `~` and `%VAR%` in a configured root, then resolve it.
 * Users paste Windows paths from Explorer, where `%APPDATA%` is natural.
 * @param {unknown} configured
 * @param {NodeJS.ProcessEnv} [env]
 */
export function expandLocalPath(configured, env = process.env) {
  let text = typeof configured === 'string' ? configured.trim() : ''
  if (!text) return ''
  if (text === '~' || text.startsWith('~/') || text.startsWith('~\\')) {
    text = path.join(os.homedir(), text.slice(1).replace(/^[\\/]+/, ''))
  }
  text = text.replace(/%([^%]+)%/g, (whole, name) => {
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === String(name).toLowerCase())
    return key && env[key] ? env[key] : whole
  })
  return path.resolve(text)
}

/**
 * The root to scan: the explicit setting wins, otherwise `%APPDATA%\ynote-desktop`.
 * @param {unknown} configured
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveLocalDbRoot(configured, env = process.env) {
  const explicit = expandLocalPath(configured, env)
  return { root: explicit || defaultLocalDbRoot(env), explicit: Boolean(explicit) }
}

function sizeOf(file) {
  try {
    return statSync(file).size
  } catch {
    return null
  }
}

function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function buildCandidate(dataDir, userId, mainDb, entries) {
  const contentDb = path.join(dataDir, `${userId}${CONTENT_SUFFIX}`)
  const searchDb = path.join(dataDir, `${userId}${SEARCH_SUFFIX}`)
  const has = (file) => entries.some((entry) => entry.isFile() && entry.name === path.basename(file))
  let mtimeMs = 0
  try {
    mtimeMs = statSync(mainDb).mtimeMs
  } catch {
    // A candidate whose main db vanished between readdir and stat simply sorts last.
  }
  return {
    dataDir,
    userId,
    mainDb,
    contentDb: has(contentDb) ? contentDb : null,
    searchDb: has(searchDb) ? searchDb : null,
    walPath: `${mainDb}-wal`,
    mtimeMs,
  }
}

/**
 * Read one `ynote-data` directory. The `userId` comes from the file name (the
 * directory names on real installations are `qq` + 32 hex, **not** pure hex), so
 * we never guess it from a regex.
 * @param {string} dataDir
 */
export function candidatesFromDataDir(dataDir) {
  const entries = safeReaddir(dataDir)
  if (!entries.length) return []
  const found = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(CONTENT_SUFFIX)) continue
    const userId = entry.name.slice(0, -CONTENT_SUFFIX.length)
    const mainDb = path.join(dataDir, `${userId}.db`)
    if (existsSync(mainDb)) found.push(buildCandidate(dataDir, userId, mainDb, entries))
  }
  if (found.length) return found
  // Main db without a content db still lists notebooks/titles; accept it only in
  // a real `ynote-data` directory or when a `-search` sibling identifies it.
  const inDataDir = path.basename(dataDir).toLowerCase() === LOCAL_DATA_DIR
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue
    if (entry.name.endsWith(CONTENT_SUFFIX) || entry.name.endsWith(SEARCH_SUFFIX)) continue
    const userId = entry.name.slice(0, -3)
    if (!userId) continue
    const hasSearch = entries.some((item) => item.isFile() && item.name === `${userId}${SEARCH_SUFFIX}`)
    if (!inDataDir && !hasSearch) continue
    found.push(buildCandidate(dataDir, userId, path.join(dataDir, entry.name), entries))
  }
  return found
}

/**
 * Find `ynote-data` directories under a root.
 *
 * Two levels are enough for both layouts seen in the wild: the normal
 * `ynote-desktop\<userId>\ynote-data` and an Electron profile nesting such as
 * `ynote-desktop\Partitions\<profile>\...`. There is deliberately **no recursive
 * walk** of AppData.
 * @param {string} root
 */
export function findLocalDataDirs(root) {
  const base = path.resolve(root)
  if (!isDirectory(base)) return []
  if (candidatesFromDataDir(base).length) return [base]
  const found = new Set()
  const addChildren = (dir) => {
    for (const entry of safeReaddir(dir)) {
      if (!entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      if (entry.name === LOCAL_DATA_DIR) found.add(full)
      else {
        const nested = path.join(full, LOCAL_DATA_DIR)
        if (isDirectory(nested)) found.add(nested)
      }
    }
  }
  addChildren(base)
  if (!found.size) for (const entry of safeReaddir(base)) {
    if (entry.isDirectory()) addChildren(path.join(base, entry.name))
  }
  return [...found]
}

/**
 * Pick the data directory to read. Newest `main` wins when the user has more
 * than one account logged in; that is the best guess available without asking
 * the client.
 * @param {string} root
 */
export function detectLocalData(root) {
  const candidates = []
  for (const dataDir of findLocalDataDirs(root)) candidates.push(...candidatesFromDataDir(dataDir))
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
  return { root: path.resolve(root), candidates }
}

/**
 * "The client is probably running": a non-empty `-wal` is direct evidence that
 * someone has the database open, and a recent `lastPushTime` (when the client
 * version writes that key) is a second signal. **No process enumeration**:
 * `tasklist` costs seconds and is not worth it for a hint.
 */
export function isClientRunning(options = {}) {
  const walBytes = Number(options.walBytes ?? 0)
  if (Number.isFinite(walBytes) && walBytes > 0) return true
  const lastPushMs = Number(options.lastPushMs ?? 0)
  if (!Number.isFinite(lastPushMs) || lastPushMs <= 0) return false
  const now = Number(options.now ?? Date.now())
  const aliveMs = Number(options.aliveMs ?? LOCAL_CLIENT_ALIVE_MS)
  return Math.abs(now - lastPushMs) < aliveMs
}

/** Column names of a table; `[]` when it does not exist or is unreadable. */
export function tableColumns(db, table) {
  try {
    return db.prepare(`PRAGMA table_info('${table}')`).all().map((row) => String(row.name))
  } catch {
    return []
  }
}

function schemaFailure(where, missing, schemaVersion) {
  const version = schemaVersion ? `schemaVersion=${schemaVersion}` : 'schemaVersion 未知'
  return new Error(`youdao: 本地库表结构对不上（${where} 缺列：${missing.join('、')}；${version}）。`
    + '客户端版本变了，先用 youdao_local_status 看现状；也可以继续用浏览器会话模式。')
}

/**
 * Validate the columns this plugin reads. `root` is optional: the tree can be
 * built from `note_book.parentId` alone, and older builds may not ship it.
 */
export function validateMainSchema(db, schemaVersion) {
  const noteColumns = tableColumns(db, 'note')
  if (!noteColumns.length) throw schemaFailure('note 表不存在', ['note'], schemaVersion)
  const noteMissing = NOTE_REQUIRED.filter((column) => !noteColumns.includes(column))
  if (noteMissing.length) throw schemaFailure('note', noteMissing, schemaVersion)
  const bookColumns = tableColumns(db, 'note_book')
  if (!bookColumns.length) throw schemaFailure('note_book 表不存在', ['note_book'], schemaVersion)
  const bookMissing = NOTEBOOK_REQUIRED.filter((column) => !bookColumns.includes(column))
  if (bookMissing.length) throw schemaFailure('note_book', bookMissing, schemaVersion)
}

export function validateContentSchema(db, schemaVersion) {
  const columns = tableColumns(db, 'contenttable')
  if (!columns.length) throw schemaFailure('contenttable 表不存在', ['contenttable'], schemaVersion)
  const missing = CONTENT_REQUIRED.filter((column) => !columns.includes(column))
  if (missing.length) throw schemaFailure('contenttable', missing, schemaVersion)
}

export function validateSearchSchema(db, schemaVersion) {
  const columns = tableColumns(db, 'file_content_table')
  if (!columns.length) throw schemaFailure('file_content_table 表不存在', ['file_content_table'], schemaVersion)
  const missing = SEARCH_REQUIRED.filter((column) => !columns.includes(column))
  if (missing.length) throw schemaFailure('file_content_table', missing, schemaVersion)
}

/** The client version that last wrote this db (`db_state.appVersion`), or null. */
export function schemaVersionOf(db) {
  try {
    const row = db.prepare("SELECT stateValue FROM db_state WHERE stateKey = 'appVersion' LIMIT 1").get()
    return row && row.stateValue !== null && row.stateValue !== undefined ? String(row.stateValue) : null
  } catch {
    return null
  }
}

function toMillis(value) {
  if (value === null || value === undefined || value === '') return null
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? Math.round(numeric * 1000) : Math.round(numeric)
  const parsed = Date.parse(String(value))
  return Number.isNaN(parsed) ? null : parsed
}

/** `db_state.lastPushTime` when this client version has it. */
export function lastPushOf(db) {
  try {
    const row = db.prepare("SELECT stateValue FROM db_state WHERE stateKey = 'lastPushTime' LIMIT 1").get()
    const ms = toMillis(row?.stateValue)
    return ms === null ? null : { ms, iso: new Date(ms).toISOString() }
  } catch {
    return null
  }
}

function translateDbError(error, file) {
  const message = String(error?.message ?? error)
  const code = String(error?.code ?? '')
  if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || /database is locked|database is busy|\bbusy\b/i.test(message)) {
    return new Error(`youdao: 本地库被占用了（客户端正在写？已等 ${LOCAL_BUSY_TIMEOUT_MS / 1000} 秒）：${message}。`
      + '稍后重试，或退出有道云客户端再跑。')
  }
  if (code === 'ENOENT' || /no such file/i.test(message)) {
    return new Error(`youdao: 本地库文件不存在：${file}。确认有道云客户端装过并登录过一次。`)
  }
  if (code === 'SQLITE_NOTADB' || /file is not a database/i.test(message)) {
    return new Error(`youdao: 本地库不是有效的 SQLite 文件（${file}），可能已损坏或客户端正在写。`
      + '稍后重试；主库坏了会自动试 backupDb。')
  }
  return new Error(`youdao: 打开本地库失败（${file}）：${message}`)
}

/**
 * Open one SQLite file read-only and set the two connection guards.
 * **No `immutable` flag**: that would make SQLite ignore the `-wal` and return the
 * stale checkpointed state, which is exactly what we must not do.
 * @param {string} file
 */
export async function openReadOnlyDatabase(file) {
  const { DatabaseSync } = await loadLocalSqlite()
  let db
  try {
    db = new DatabaseSync(file, { readOnly: true })
  } catch (error) {
    throw translateDbError(error, file)
  }
  try {
    db.exec(`PRAGMA busy_timeout = ${LOCAL_BUSY_TIMEOUT_MS}`)
    db.exec('PRAGMA query_only = 1')
    // `new DatabaseSync()` opens lazily: a non-SQLite file only fails on the
    // first read. Touch the schema here so "main is corrupt/unreadable" is
    // detectable before the backup fallback decision (and before status lies).
    db.prepare('SELECT COUNT(*) AS value FROM sqlite_master').get()
  } catch (error) {
    try {
      db.close()
    } catch {
      // The handle is already unusable; the original error is the useful one.
    }
    throw translateDbError(error, file)
  }
  return db
}

/** Newest `backupDb\YYYYMMDD.db`, used only when the live main db cannot be opened. */
export function newestBackup(dataDir) {
  const dir = path.join(dataDir, 'backupDb')
  const files = safeReaddir(dir)
    .filter((entry) => entry.isFile() && entry.name.endsWith('.db'))
    .map((entry) => ({ name: entry.name, path: path.join(dir, entry.name) }))
    .sort((left, right) => right.name.localeCompare(left.name))
  return files[0] ?? null
}

/**
 * Open everything one tool call needs.
 *
 * Returns the main handle immediately (plus lazy `openContent()` / `openSearch()`
 * so a read of a `domain=1` note with a good `entryPath` never touches the 36 MB
 * content db), the detected paths, and `close()`.
 *
 * @param {{ settings?: object, env?: NodeJS.ProcessEnv, now?: number, tolerantSchema?: boolean }} [options]
 */
export async function openLocalStore(options = {}) {
  const settings = options.settings && typeof options.settings === 'object' ? options.settings : {}
  const env = options.env ?? process.env
  if (settings.localEnabled === false) {
    throw new Error('youdao: 本地只读模式已关闭（localEnabled=false）；要打开请用 youdao_configure 传 localEnabled: true。')
  }
  const { root } = resolveLocalDbRoot(settings.localDbRoot, env)
  if (!root) {
    throw new Error('youdao: 没找到有道云本地数据：读不到 APPDATA。'
      + '请用 youdao_configure 的 localDbRoot 直接指到 %APPDATA%\\ynote-desktop。')
  }
  if (!isDirectory(root)) {
    throw new Error(`youdao: 本地数据目录不存在：${root}。确认有道云客户端装过并登录过一次，`
      + '或用 youdao_configure 的 localDbRoot 指到正确目录。')
  }
  const detection = detectLocalData(root)
  if (!detection.candidates.length) {
    throw new Error(`youdao: 在 ${root} 下没找到有道云本地数据（应有 <userId>\\ynote-data\\<userId>-content.db）。`
      + '确认客户端装过并登录过一次；或用 youdao_configure 的 localDbRoot 指到 ynote-desktop 目录。')
  }
  const chosen = detection.candidates[0]
  const warnings = []
  if (detection.candidates.length > 1) {
    warnings.push(`检测到 ${detection.candidates.length} 个本地数据目录，正在读最新的一个（${chosen.dataDir}）；`
      + '要换一个请用 youdao_configure 的 localDbRoot 指定。')
  }
  let main
  let mainDb = chosen.mainDb
  let usedBackup = false
  try {
    main = await openReadOnlyDatabase(chosen.mainDb)
  } catch (error) {
    const backup = newestBackup(chosen.dataDir)
    if (!backup) throw error
    main = await openReadOnlyDatabase(backup.path)
    mainDb = backup.path
    usedBackup = true
    warnings.push(`主库打不开，正在读备份库 ${backup.name}（${error.message}）`)
  }
  const schemaVersion = schemaVersionOf(main)
  let schemaError = null
  try {
    validateMainSchema(main, schemaVersion)
  } catch (error) {
    if (!options.tolerantSchema) {
      try {
        main.close()
      } catch {
        // Already failing; do not hide the schema error behind a close error.
      }
      throw error
    }
    schemaError = error.message
    warnings.push(error.message)
  }
  const walBytes = sizeOf(chosen.walPath) ?? 0
  const lastPush = lastPushOf(main)
  const clientRunning = isClientRunning({
    walBytes,
    lastPushMs: lastPush?.ms ?? null,
    now: options.now ?? Date.now(),
  })
  let content = null
  let search = null
  const openContent = async () => {
    if (content) return content
    if (!chosen.contentDb) {
      throw new Error(`youdao: 内容库不存在（${chosen.dataDir} 下没有 ${chosen.userId}${CONTENT_SUFFIX}）。`
        + '正文读不到；用 youdao_local_status 看 warnings。')
    }
    const db = await openReadOnlyDatabase(chosen.contentDb)
    try {
      validateContentSchema(db, schemaVersion)
    } catch (error) {
      try {
        db.close()
      } catch {
        // See above: keep the schema error.
      }
      throw error
    }
    content = db
    return content
  }
  const openSearch = async () => {
    if (search) return search
    if (!chosen.searchDb) {
      throw new Error(`youdao: 搜索库不存在（${chosen.dataDir} 下没有 ${chosen.userId}${SEARCH_SUFFIX}）；`
        + 'youdao_local_search 会退回扫内容库。')
    }
    const db = await openReadOnlyDatabase(chosen.searchDb)
    try {
      validateSearchSchema(db, schemaVersion)
    } catch (error) {
      try {
        db.close()
      } catch {
        // Keep the schema error.
      }
      throw error
    }
    search = db
    return search
  }
  const close = () => {
    for (const db of [content, search, main]) {
      try {
        db?.close()
      } catch {
        // Closing a sqlite handle must never mask the tool result.
      }
    }
    content = null
    search = null
    main = null
  }
  return {
    root,
    dataDir: chosen.dataDir,
    userId: chosen.userId,
    mainDb,
    contentDb: chosen.contentDb,
    searchDb: chosen.searchDb,
    walPath: chosen.walPath,
    walBytes,
    main,
    schemaVersion,
    schemaError,
    usedBackup,
    clientRunning,
    lastPushAt: lastPush?.iso ?? null,
    warnings,
    openContent,
    openSearch,
    close,
  }
}
