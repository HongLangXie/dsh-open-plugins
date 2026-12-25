/**
 * `yuque_import_dir` - bounded, resumable batch import of a local Markdown tree.
 * Bounded (`limit`), resumable (ledger keyed by sha1 of each note's `relPath`),
 * explicit (nothing uploads without `apply: true`, the `ble_batch` rule - which
 * is why `readOnly` is not a second gate here). Uploads reuse `api.createDoc()`,
 * so the >=300ms pacing stays in `api.js`; one failure never stops a batch.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { redact } from './redact.js'
import { buildRuntime, requireReady } from './runtime.js'
import { normalizeNamespace, pluginDir } from './settings.js'
import { fail, nullable, text } from './tooling.js'

/** The one tool this file adds. */
export const IMPORT_TOOL_NAMES = Object.freeze(['yuque_import_dir'])
export const DEFAULT_IMPORT_LIMIT = 25
export const MAX_IMPORT_LIMIT = 100
export const MAX_IMPORT_BODY_CHARS = 200_000 // no published ceiling; stay low
export const MAX_IMPORT_FAILURES = 50 // a report, not an archive
export const IMPORT_TOOL_TIMEOUT_MS = 180_000 // 25 docs x >=300ms + network
/** Export bookkeeping files - never notes. */
const NON_NOTE_FILES = new Set(['index.json', 'report.txt'])
const nowIso = () => new Date().toISOString()

export const sha1Of = (value) => createHash('sha1').update(String(value)).digest('hex')
export const importDirOf = (dshHome) => path.join(pluginDir(dshHome), 'import')
/** `login/repo` -> one safe filename; the ledger name mirrors the namespace. */
export function escapeNamespace(namespace) {
  return String(namespace ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '') || 'default'
}

export const ledgerFileOf = (dshHome, ns) => path.join(importDirOf(dshHome), `${escapeNamespace(ns)}.json`)

/** `limit` into `[1, MAX_IMPORT_LIMIT]`; nonsense falls back to the default. */
export function clampImportLimit(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0
    ? Math.min(MAX_IMPORT_LIMIT, Math.max(1, Math.round(number)))
    : DEFAULT_IMPORT_LIMIT
}

const stripBom = (value) => (value.length && value.charCodeAt(0) === 0xfeff ? value.slice(1) : value)
const notePathOf = (dir, relPath) => path.resolve(dir, ...String(relPath).split('/').filter((part) => part && part !== '.'))

/** Path form used by the export and by the ledger: forward slashes, no `./`. */
function normalizeRelPath(value) {
  const unified = (typeof value === 'string' ? value.trim() : '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '')
  return !unified || unified.split('/').includes('..') ? '' : unified
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

function newLedger(namespace) {
  const at = nowIso()
  return { version: 1, namespace, startedAt: at, updatedAt: at, done: {}, failures: [] }
}
/** A corrupt ledger is reported, never replaced: it is the only "already exists" record. */
async function readLedger(file, namespace) {
  const raw = await readFile(file, 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return null
    throw new Error(`yuque: 导入台账读不出来（${file}）：${redact(error?.message ?? error)}`)
  })
  if (raw === null) return newLedger(namespace)
  let input
  try {
    input = JSON.parse(stripBom(raw))
  } catch (error) {
    throw new Error(`yuque: 导入台账不是合法 JSON（${file}）：${redact(error?.message ?? error)}；先看一眼，确认不要了再删`)
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {}
  const at = nowIso()
  return {
    version: 1, namespace, startedAt: typeof input.startedAt === 'string' ? input.startedAt : at,
    updatedAt: typeof input.updatedAt === 'string' ? input.updatedAt : at,
    done: input.done && typeof input.done === 'object' && !Array.isArray(input.done) ? input.done : {},
    failures: Array.isArray(input.failures) ? input.failures.filter((item) => item && typeof item === 'object') : [],
  }
}

/** The source library must never be the target: it holds sqlite, not Markdown. */
export function ynoteDataDir(env = process.env) {
  const appData = env.APPDATA?.trim() || path.join(homedir(), 'AppData', 'Roaming')
  return path.resolve(appData, 'ynote-desktop')
}

/** Validate `dir`: required, absolute, an existing directory, not the source library. */
export async function resolveImportDir(raw, env = process.env) {
  const given = text(raw)
  if (!given) throw new Error('yuque: dir 不能为空：要给一个已存在的本地目录（导出的 Markdown 目录树）')
  if (!path.isAbsolute(given)) throw new Error(`yuque: dir 要是绝对路径，收到的是相对的 "${given}"；避免解析到别处`)
  const dir = path.resolve(given)
  const info = await stat(dir).catch(() => null)
  if (!info) throw new Error(`yuque: dir 不存在：${dir}。先确认导出目录还在（本工具不联网、也不会去猜路径）`)
  if (!info.isDirectory()) throw new Error(`yuque: dir 不是目录：${dir}（批量导入要一个目录，不是单个文件）`)
  const forbidden = ynoteDataDir(env)
  const norm = (value) => value.replace(/[\\/]+/g, '/').toLowerCase()
  const root = norm(forbidden)
  const at = norm(dir)
  if (at === root || at.startsWith(`${root}/`)) {
    throw new Error(`yuque: 拒绝导入 ${dir}：它在有道云客户端的本地数据目录（${forbidden}）下。`
      + '要导的是"导出后的 Markdown 目录树"，不是客户端源库——请指向导出目录')
  }
  return dir
}

/** `index.json` (`{notes:[{relPath,title,notebookPath,chars}]}`), or null. */
async function readIndexNotes(dir) {
  const file = path.join(dir, 'index.json')
  const raw = await readFile(file, 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return null
    throw new Error(`yuque: index.json 读不出来（${file}）：${redact(error?.message ?? error)}`)
  })
  if (raw === null) return null
  let parsed
  try {
    parsed = JSON.parse(stripBom(raw))
  } catch (error) {
    throw new Error(`yuque: index.json 不是合法 JSON（${file}）：${redact(error?.message ?? error)}；删掉它就会退化为递归扫描 *.md`)
  }
  if (!Array.isArray(parsed?.notes)) return null
  const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
  // The body (and its real length) is read per batch, not trusted from `chars`.
  return parsed.notes.map((note) => {
    const relPath = normalizeRelPath(note?.relPath)
    return relPath ? { relPath, title: textOf(note?.title), notebookPath: textOf(note?.notebookPath) } : null
  }).filter(Boolean)
}

/** Fallback when there is no usable `index.json`: every `.md` under `dir`. */
async function walkMarkdown(dir, prefix = '', out = []) {
  for (const entry of (await readdir(path.join(dir, prefix), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name
    const lower = entry.name.toLowerCase()
    if (entry.isDirectory()) await walkMarkdown(dir, relPath, out)
    else if (entry.isFile() && lower.endsWith('.md') && !NON_NOTE_FILES.has(lower)) out.push({ relPath, title: '', notebookPath: prefix, chars: null })
  }
  return out
}

/** index order, grouped by notebook (first appearance), relPath inside a group. */
export function orderNotes(notes) {
  const groups = new Map()
  for (const note of notes) groups.set(note.notebookPath || '', [...(groups.get(note.notebookPath || '') ?? []), note])
  return [...groups.values()].flatMap((group) => group.slice().sort((a, b) => a.relPath.localeCompare(b.relPath)))
}

export const titleFor = (note, titlePrefix) => `${typeof titlePrefix === 'string' ? titlePrefix : ''}`
  + (note.title || path.posix.basename(note.relPath).replace(/\.md$/i, ''))

/** One row per note: the newest failure replaces the older one for that path. */
function noteFailure(ledger, relPath, error) {
  ledger.failures = ledger.failures.filter((item) => item?.relPath !== relPath)
  ledger.failures.push({ relPath, error, at: nowIso() })
  if (ledger.failures.length > MAX_IMPORT_FAILURES) ledger.failures.splice(0, ledger.failures.length - MAX_IMPORT_FAILURES)
}

function registerImportDir(ctx, deps) {
  return ctx.tools.register({
    name: 'yuque_import_dir',
    description: '把一棵本地 Markdown 目录树批量导入语雀知识库（**有界、可续跑**）：默认 dryRun 只扫描与规划、一个请求都不发，'
      + '真上传必须显式 apply: true；台账在 <DSH_HOME>/yuque/import/<namespace>.json，resume 默认 true 跳过已上传的篇目；'
      + '一次最多传 limit 篇（默认 25，上限 100）；单篇失败不中断（本批有失败时 ok=false）；apply 时才要令牌，readOnly 不参与。',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: '本地目录绝对路径：导出后的 Markdown 目录树（可含 index.json）' },
        namespace: { type: 'string', description: '目标知识库 namespace，例如 example/mynotes' },
        dryRun: { type: 'boolean', description: '默认 true：只扫描与规划、不上传；真上传还必须 apply: true' },
        apply: { type: 'boolean', description: '必须为 true 才真的调语雀 API 上传（默认 false，与 ble_batch / residue 同款）' },
        limit: { type: 'number', description: `本次最多上传几篇，默认 ${DEFAULT_IMPORT_LIMIT}，上限 ${MAX_IMPORT_LIMIT}` },
        resume: { type: 'boolean', description: '默认 true：按台账跳过已上传的篇目' },
        titlePrefix: { type: 'string', description: '可选：给每篇标题加前缀，例如 "[迁移] "' },
      },
      required: ['dir', 'namespace'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' }, dir: { type: 'string' }, namespace: { type: 'string' },
          scanned: { type: 'number' }, planned: { type: 'number' }, uploaded: { type: 'number' },
          skipped: { type: 'number' }, failed: { type: 'number' }, remaining: { type: 'number' },
          ledgerPath: { type: 'string' },
          sample: { type: 'array', items: { type: 'object', properties: {
            title: { type: 'string' }, chars: { type: 'number' },
            id: nullable('上传成功后的文档 id；未上传或失败时为 null'),
            error: nullable('失败原因；成功时为 null'),
          } } },
        },
      },
      render(args, value) {
        const dry = args?.apply !== true || args?.dryRun === true
        const lines = [
          `批量导入 ${value?.namespace ?? '?'} ← ${value?.dir ?? '?'}${dry ? '（dry run：未上传）' : ''}`,
          `扫描 ${value?.scanned ?? 0} 篇｜本批计划 ${value?.planned ?? 0}｜已上传 ${value?.uploaded ?? 0}`
            + `｜跳过（台账命中）${value?.skipped ?? 0}｜失败 ${value?.failed ?? 0}｜还没成功 ${value?.remaining ?? 0}`,
          `台账：${value?.ledgerPath ?? '?'}`,
          ...(value?.sample ?? []).map((item) => `  · ${item.title}（${item.chars} 字符）— `
            + (item.id !== null ? `已上传 id=${item.id}` : item.error ? `失败：${item.error}` : '待上传')),
        ]
        if (dry) lines.push('要真上传：再调一次并带 apply: true（按 limit 一批一批传）')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    timeoutMs: IMPORT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const dir = await resolveImportDir(args?.dir)
        const namespace = normalizeNamespace(args?.namespace)
        if (!/^[^/\s]+\/[^/\s]+$/.test(namespace)) throw new Error('yuque: namespace 不能为空，且要形如 login/repo-name（先用 yuque_repos 看准确的）')
        const apply = args?.apply === true && args?.dryRun !== true
        const resume = args?.resume !== false
        const prefix = typeof args?.titlePrefix === 'string' ? args.titlePrefix : ''
        let api = null
        const runtime = apply ? await buildRuntime(ctx, deps.config, deps.fetchImpl, deps.dshHome) : null
        if (runtime) {
          requireReady(runtime.readiness, '批量导入')
          api = runtime.api
        }
        const indexed = await readIndexNotes(dir)
        const ordered = orderNotes(indexed && indexed.length ? indexed : await walkMarkdown(dir))
        const ledgerFile = ledgerFileOf(deps.dshHome, namespace)
        const ledger = await readLedger(ledgerFile, namespace)
        const done = resume ? ledger.done : {}
        const pending = ordered.filter((note) => !done[sha1Of(note.relPath)])
        const batch = pending.slice(0, clampImportLimit(args?.limit))
        const records = []
        let uploaded = 0
        let failed = 0
        const persist = async () => {
          await writeJsonAtomic(ledgerFile, { ...ledger, namespace, updatedAt: nowIso() })
        }
        const markFailed = async (note, title, chars, message) => {
          failed += 1
          records.push({ title, chars, id: null, error: message })
          if (apply) { noteFailure(ledger, note.relPath, message); await persist() }
        }
        if (apply) await persist() // startedAt on disk before the first upload
        for (const note of batch) {
          const title = titleFor(note, prefix)
          let body
          try { body = stripBom(await readFile(notePathOf(dir, note.relPath), 'utf8')) } catch (error) {
            await markFailed(note, title, 0, `读不出文件：${redact(error?.message ?? error)}`); continue
          }
          const chars = body.length
          if (chars > MAX_IMPORT_BODY_CHARS) {
            await markFailed(note, title, chars, `正文 ${chars} 字符，超过本工具保守上限 ${MAX_IMPORT_BODY_CHARS}，已跳过`); continue
          }
          if (!apply) { records.push({ title, chars, id: null, error: null }); continue }
          try {
            const created = await api.createDoc({ namespace, title, body })
            uploaded += 1
            ledger.done[sha1Of(note.relPath)] = {
              id: created.id, slug: created.slug, title: created.title || title, chars, at: nowIso(), relPath: note.relPath,
            }
            ledger.failures = ledger.failures.filter((item) => item?.relPath !== note.relPath)
            records.push({ title, chars, id: created.id, error: null })
          } catch (error) {
            failed += 1
            const message = fail(error, '新建文档').message
            noteFailure(ledger, note.relPath, message)
            records.push({ title, chars, id: null, error: message })
          }
          await persist()
        }
        return {
          ok: failed === 0, dir, namespace, scanned: ordered.length, planned: batch.length, uploaded,
          skipped: ordered.length - pending.length, failed,
          remaining: Math.max(0, ordered.length - Object.keys(ledger.done).length),
          ledgerPath: ledgerFile, sample: records.slice(0, 5),
        }
      } catch (error) {
        throw fail(error, '批量导入')
      }
    },
  })
}

/** Register the batch import tool; returns its disposer. */
export function registerImportTools(ctx, deps) {
  const dispose = registerImportDir(ctx, deps)
  return () => {
    try {
      dispose()
    } catch {
      // Unregistering must not throw during unload.
    }
  }
}
