/**
 * 共享地基：DSH 的目录布局算法、会话文件读写、原子写。
 *
 * 这里面的三个算法（projectKey / encodeSegment / generationLogFilename）是**逐字符复刻**
 * DSH 自己的实现（@deepseek-ai/dsh-session-persistence-jsonl 的 lib/index.js）。
 * 复刻错了的症状非常隐蔽：插件把会话写进了"另一个目录"，DSH 那边看起来就是"会话不见了"。
 * 所以这三处**不要"优化"、不要改写法**，要改先改 docs/设计/远程备份插件.md 里的说明。
 *
 * 零依赖：只用 node: 内置模块（zstd 用 Node 24 自带的 zlib 实现，实测可用）。
 */
import { createHash } from 'node:crypto'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** 会话文件当前使用的压缩方式；DSH 的默认值也是它。 */
export const DEFAULT_COMPRESSION = 'zstd'

/** 备份格式版本；备份目录里的 manifest.json 会带上它。 */
export const BACKUP_FORMAT_VERSION = 1

/**
 * 解析 DSH_HOME。与 DSH 一致：环境变量优先，否则 `~/.dsh`。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} 绝对路径
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env.DSH_HOME
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim())
  return path.join(homedir(), '.dsh')
}

/**
 * 把工作区路径编码成一个可读的目录键（会话桶名）。
 *
 * 规则（照抄官方 projectKey）：`/`、`\`、`:` 的**连续串**折叠成一个 `-`；
 * `[A-Za-z0-9._-]` 原样；其余（含 `~`）写成 `~` + 4 位大写十六进制（UTF-16 码元）；
 * 掐掉开头的 `-`；为空则用 `root`；截断到 251 字符；两端包 `--`。
 *
 * 例：`D:\DeepSeekHarness` → `--D-DeepSeekHarness--`
 *
 * @param {string} cwd
 * @returns {string}
 */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new Error('projectKey: 工作区路径不能为空')
  }
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const trimmed = readable.replace(/^-+/, '') || 'root'
  return `--${trimmed.slice(0, 251)}--`
}

/**
 * 把一个字符串编码成一个安全的路径段（会话目录名就是这么来的）。
 *
 * 规则（照抄官方 encodeSegment）：`[A-Za-z0-9._-]` 原样，其余（含 `~`）→ `~XXXX`；
 * `.` 与 `..` 特判，防止目录穿越。可逆（见 {@link decodeSegment}）。
 *
 * @param {string} raw
 * @returns {string}
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('encodeSegment: 不能编码空字符串')
  }
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * {@link encodeSegment} 的逆运算。会话 id 也可以直接从文件 header 里读，
 * 这个函数是给"只看目录名"的场景用的。
 * @param {string} segment
 * @returns {string}
 */
export function decodeSegment(segment) {
  let out = ''
  for (let i = 0; i < segment.length; i++) {
    if (segment[i] === '~') {
      const hex = segment.slice(i + 1, i + 5)
      if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16))
        i += 4
        continue
      }
    }
    out += segment[i]
  }
  return out
}

/** 会话根目录：`<DSH_HOME>/sessions`。 */
export function sessionRoot(dshHome) {
  return path.join(dshHome, 'sessions')
}

/** 某个工作区路径对应的会话桶目录。 */
export function projectDirOf(root, cwd) {
  return cwd === undefined ? path.join(root, '_no-cwd') : path.join(root, projectKey(cwd))
}

/** 某个会话的目录。 */
export function sessionDir(root, cwd, id) {
  return path.join(projectDirOf(root, cwd), encodeSegment(id))
}

/** 压缩后缀：zstd → `.zstd`，否则空串。 */
export function compressionSuffix(compression) {
  return compression === 'zstd' ? '.zstd' : ''
}

/** 会话日志的文件名后缀：`.jsonl` / `.jsonl.zstd`。 */
export function logSuffix(compression) {
  return `.jsonl${compressionSuffix(compression)}`
}

/**
 * 某个格式世代的名字主干（不含压缩后缀）：
 * **版本 0 保留原名**（`session.jsonl`），之后的世代带小写 `vN`（`session.v4.jsonl`）。
 * @param {number} version
 * @returns {string}
 */
export function sessionFormatLogFilename(version) {
  return version === 0 ? 'session.jsonl' : `session.v${version}.jsonl`
}

/**
 * 某个格式世代的完整文件名（照抄官方 generationLogFilename）：
 * v0 → `session.jsonl.zstd`，v4 → `session.v4.jsonl.zstd`。
 * @param {number} version
 * @param {string} compression
 * @returns {string}
 */
export function generationLogFilename(version, compression) {
  return `${sessionFormatLogFilename(version)}${compressionSuffix(compression)}`
}

/** 从文件名反解格式版本；不是规范名字则返回 undefined。 */
export function parseGenerationLogFilename(filename, compression) {
  const suffix = compressionSuffix(compression)
  if (!filename.endsWith(suffix)) return undefined
  const base = filename.slice(0, filename.length - suffix.length)
  if (!base.endsWith('.jsonl')) return undefined
  const name = base.slice(0, -'.jsonl'.length)
  if (name === 'session') return 0
  const matched = /^session\.v(\d+)$/.exec(name)
  if (!matched) return undefined
  const version = Number(matched[1])
  // 官方明确：前导零、版本 0 带标签的名字都**不算**合法世代
  if (!Number.isSafeInteger(version) || version <= 0 || String(version) !== matched[1]) return undefined
  return version
}

/** 按文件后缀决定压缩方式。 */
export function compressionOf(file) {
  return file.endsWith('.zstd') ? 'zstd' : 'none'
}

/**
 * 压/解压一层。zstd 用 Node 内置实现（Node 22.15+/23.8+ 才有；本机 Node 24 实测可用）。
 * @param {Buffer} buffer
 * @param {string} compression
 * @returns {Buffer}
 */
export function decompress(buffer, compression = DEFAULT_COMPRESSION) {
  return compression === 'zstd' ? zstdDecompressSync(buffer) : buffer
}

export function compress(buffer, compression = DEFAULT_COMPRESSION) {
  if (compression !== 'zstd') return buffer
  // 带上校验位，与 DSH 自己写出来的帧保持同一形态（它用 ZSTD_c_checksumFlag）。
  return zstdCompressSync(buffer, {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

/**
 * 读一个会话文件的第一行（header）。
 * @param {string} file 会话日志文件（`session*.jsonl[.zstd]`）
 * @returns {{ header: object, version: number, compression: string, truncated: boolean }}
 */
export function readSessionHeader(file) {
  const compression = compressionOf(file)
  const version = parseGenerationLogFilename(path.basename(file), compression)
  const text = decompress(readFileSync(file), compression).toString('utf8')
  const newline = text.indexOf('\n')
  const firstLine = newline === -1 ? text : text.slice(0, newline)
  return {
    header: JSON.parse(firstLine),
    version: version ?? 0,
    compression,
    truncated: newline === -1,
  }
}

/**
 * 改写会话 header 里的 `cwd`，**其余内容一个字节不动**。
 *
 * 做法是只替换第一行（header），后面的行原样拼回去——比"整体反序列化再序列化"安全，
 * 因为事件行里可能有我们不认识的新字段。
 *
 * @param {string} file 会话日志文件
 * @param {string} newCwd 新的工作区路径
 * @returns {{ changed: boolean, version: number }}
 */
export async function rewriteSessionCwd(file, newCwd) {
  const compression = compressionOf(file)
  const raw = Buffer.from(await readFile(file))
  const text = decompress(raw, compression).toString('utf8')
  const newline = text.indexOf('\n')
  const firstLine = newline === -1 ? text : text.slice(0, newline)
  const rest = newline === -1 ? '' : text.slice(newline)

  const header = JSON.parse(firstLine)
  if (header.cwd === newCwd) return { changed: false, version: header.version ?? 0 }

  header.cwd = newCwd
  const rebuilt = `${JSON.stringify(header)}${rest}`
  await writeFileAtomic(file, compress(Buffer.from(rebuilt, 'utf8'), compression))
  return { changed: true, version: header.version ?? 0 }
}

/**
 * 扫描 `$DSH_HOME/sessions`，列出全部会话。
 *
 * 会话的 `cwd` 以**文件 header 为准**（目录名是它编码来的，但编码有截断，可能退化），
 * 所以这里会真的读一次 header。
 *
 * @param {string} dshHome
 * @returns {Promise<Array<{ id: string, cwd: string|undefined, bucket: string, dir: string, files: string[] }>>}
 */
export async function listSessions(dshHome) {
  const root = sessionRoot(dshHome)
  const result = []
  for (const bucket of await safeReadDir(root)) {
    if (!bucket.isDirectory()) continue
    const bucketDir = path.join(root, bucket.name)
    for (const entry of await safeReadDir(bucketDir)) {
      if (!entry.isDirectory()) continue
      const dir = path.join(bucketDir, entry.name)
      const files = (await safeReadDir(dir)).filter((f) => f.isFile() && /\.jsonl(\.zstd)?$/.test(f.name)).map((f) => f.name)
      if (!files.length) continue
      let id = decodeSegment(entry.name)
      let cwd
      // 取版本最高的那个文件读 header（它才是当前世代）
      const ordered = files
        .map((name) => ({ name, version: parseGenerationLogFilename(name, compressionOf(name)) ?? 0 }))
        .sort((a, b) => b.version - a.version)
      for (const candidate of ordered) {
        try {
          const { header } = readSessionHeader(path.join(dir, candidate.name))
          if (typeof header.id === 'string' && header.id) id = header.id
          cwd = typeof header.cwd === 'string' ? header.cwd : undefined
          break
        } catch {
          // 这个世代读不了就试下一个；都读不了才退化成用目录名反解
        }
      }
      result.push({ id, cwd, bucket: bucket.name, dir, files })
    }
  }
  return result
}

/** 读 JSON；文件不存在返回 undefined。 */
export async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * 原子写 JSON（先写 `.tmp` 再改名）。会话与注册表都用它，避免半截文件。
 * @param {string} file
 * @param {unknown} value
 */
export async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true })
  const text = `${JSON.stringify(value, null, 2)}\n`
  await writeFileAtomic(file, Buffer.from(text, 'utf8'))
}

/**
 * 原子写文件：同目录下写临时文件再改名。
 * 目标与临时文件同目录，所以不会跨盘（跨盘 rename 会 EXDEV，见 tools/README.md 约定 2）。
 * @param {string} file
 * @param {Buffer|string} content
 */
export async function writeFileAtomic(file, content) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  await writeFile(tmp, content)
  try {
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

/** 原子复制文件（同目录临时文件 + 改名），跨盘安全。 */
export async function copyFileAtomic(from, to) {
  await mkdir(path.dirname(to), { recursive: true })
  const tmp = `${to}.tmp-${process.pid}-${Date.now().toString(36)}`
  await copyFile(from, tmp)
  try {
    await rename(tmp, to)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

/** 文件是否存在（且是文件）。 */
export async function fileExists(file) {
  try {
    return (await stat(file)).isFile()
  } catch {
    return false
  }
}

/** 目录是否存在。 */
export async function dirExists(dir) {
  try {
    return (await stat(dir)).isDirectory()
  } catch {
    return false
  }
}

/** 计算 sha256（备份 manifest 里用）。 */
export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** 递归列目录下的所有文件（相对路径用 `/`，跨平台一致）。 */
export async function walkFiles(dir, base = dir, acc = []) {
  for (const entry of await safeReadDir(dir)) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await walkFiles(full, base, acc)
    else if (entry.isFile()) acc.push({ abs: full, rel: path.relative(base, full).split(path.sep).join('/') })
  }
  return acc
}

/** readdir 的容错版：目录不存在返回空数组。 */
export async function safeReadDir(dir) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return []
    throw error
  }
}

/**
 * 防目录穿越：确认 target 落在 root 之内。
 * 备份树是外部输入（远端仓库内容），写回本机前必须过这一关。
 * @param {string} root
 * @param {string} target
 * @returns {boolean}
 */
export function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}
