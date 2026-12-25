/**
 * In-memory .tgz reader used by the pre-install review.
 *
 * The reviewer only ever has the tarball bytes returned by the registry, so unpacking must
 * happen in memory: nothing is written to disk and nothing is executed. This module turns
 * those bytes into a normalized `path -> Buffer` map plus a flat list of tar entries.
 *
 * Deliberate scope limits (read before extending):
 *   - PAX ('x'/'g') and GNU long-name/long-link ('L'/'K') headers are skipped, not applied.
 *     npm tarballs use the 100-byte ustar name in practice; a name that truly needs an
 *     extension is read truncated, and the review then treats that entry as absent instead
 *     of trusting a path it could not read.
 *   - Sparse files, GNU volume headers and multi-volume archives are unsupported.
 *   - Corruption always throws. An unreadable tarball must never look like an empty one,
 *     otherwise "no findings" would be indistinguishable from "could not look".
 */
import { gunzipSync } from 'node:zlib'

const BLOCK = 512
const CHECKSUM_START = 148
const CHECKSUM_END = 156
const TYPE_OFFSET = 156
const PREFIX_START = 345
const PREFIX_LENGTH = 155

/** NUL-terminated field as UTF-8 text (tar allows any bytes up to the field width). */
function readString(header, start, length) {
  const field = header.subarray(start, start + length)
  const end = field.indexOf(0)
  return (end === -1 ? field : field.subarray(0, end)).toString('utf8')
}

/** An all-zero block is the end-of-archive marker; it has no valid checksum by definition. */
function isZeroBlock(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false
  }
  return true
}

/**
 * Read a numeric tar field: octal text with optional trailing spaces/NULs, or GNU base-256
 * (first byte 0x80). Returns null when the field is neither, so callers can report it.
 */
function readNumeric(field) {
  if (field[0] === 0x80) {
    let value = 0
    for (let i = 1; i < field.length; i += 1) value = value * 256 + field[i]
    return value
  }
  const text = field.toString('ascii').split('\0')[0].trim()
  if (!text) return 0
  if (!/^[0-7]+$/.test(text)) return null
  return Number.parseInt(text, 8)
}

/** Header checksum: the field itself counts as spaces. Both signed and unsigned sums occur. */
function verifyChecksum(header, offset) {
  const stored = readNumeric(header.subarray(CHECKSUM_START, CHECKSUM_END))
  if (stored === null) throw new Error(`tar checksum field at offset ${offset} is not octal`)
  let unsigned = 0
  let signed = 0
  for (let i = 0; i < BLOCK; i += 1) {
    const byte = i >= CHECKSUM_START && i < CHECKSUM_END ? 0x20 : header[i]
    unsigned += byte
    signed += byte > 127 ? byte - 256 : byte
  }
  if (stored !== unsigned && stored !== signed) {
    throw new Error(
      `tar checksum mismatch at offset ${offset}: header says ${stored}, computed ${unsigned}`,
    )
  }
}

/**
 * Why a path must not be materialized, or null when it is fine.
 * Absolute paths and Windows drive paths are rejected for the same reason as '..': an
 * archive that names them is trying to escape the package root.
 */
function unsafeReason(rawPath) {
  const normalized = String(rawPath).replace(/\\/g, '/')
  if (normalized.startsWith('/')) return 'absolute'
  if (/^[a-zA-Z]:/.test(normalized)) return 'drive'
  if (normalized.split('/').includes('..')) return 'parent'
  return null
}

/**
 * Normalize a package-internal path: forward slashes, no leading './' or '/', and no npm
 * tarball 'package/' prefix. Deliberately does NOT resolve '..'; callers must reject such
 * paths before calling this (see unsafeReason), so a leftover '..' stays visible.
 */
export function safePackagePath(input) {
  if (typeof input !== 'string') return ''
  let path = input.replace(/\\/g, '/').trim()
  path = path.replace(/^(?:\.\/)+/, '')
  path = path.replace(/^\/+/, '')
  path = path.replace(/^package\//, '')
  path = path.replace(/^(?:\.\/)+/, '')
  path = path.replace(/\/{2,}/g, '/')
  return path
}

function parseTar(tar) {
  const files = new Map()
  const entries = []
  let offset = 0
  let ended = false

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK)
    if (isZeroBlock(header)) {
      ended = true
      break
    }
    verifyChecksum(header, offset)

    const size = readNumeric(header.subarray(124, 136))
    if (size === null || size < 0) {
      throw new Error(`tar header at offset ${offset} has an unreadable size field`)
    }

    const typeflag = String.fromCharCode(header[TYPE_OFFSET] || 0)
    const name = readString(header, 0, 100)
    const prefix = readString(header, PREFIX_START, PREFIX_LENGTH)
    const rawPath = prefix ? `${prefix}/${name}` : name
    const dataStart = offset + BLOCK
    const dataEnd = dataStart + size

    if (dataEnd > tar.length) {
      throw new Error(
        `tar truncated: entry "${rawPath}" at offset ${offset} declares ${size} bytes ` +
          `but only ${tar.length - dataStart} remain`,
      )
    }

    // Data blocks are always consumed, even for entry types we do not materialize: skipping
    // the wrong amount here is how a reader starts interpreting file content as headers.
    const nextOffset = dataStart + Math.ceil(size / BLOCK) * BLOCK

    if (!rawPath.trim()) {
      offset = nextOffset
      continue
    }

    const unsafe = unsafeReason(rawPath)
    if (unsafe) {
      entries.push({ path: rawPath, size, type: 'unsafe' })
      offset = nextOffset
      continue
    }

    const safePath = safePackagePath(rawPath)
    switch (typeflag) {
      case '0':
      case '\0':
      case '7': // contiguous file: regular content, no special handling needed
        // Copy: a subarray would keep the whole decompressed tarball alive.
        files.set(safePath, Buffer.from(tar.subarray(dataStart, dataEnd)))
        entries.push({ path: rawPath, size, type: 'file' })
        break
      case '5':
        entries.push({ path: rawPath, size, type: 'directory' })
        break
      case 'x':
      case 'g':
      case 'L':
      case 'K':
        entries.push({ path: rawPath, size, type: 'meta' })
        break
      case '1':
        entries.push({ path: rawPath, size, type: 'hardlink' })
        break
      case '2':
        entries.push({ path: rawPath, size, type: 'symlink' })
        break
      default:
        entries.push({ path: rawPath, size, type: `other:${typeflag}` })
        break
    }
    offset = nextOffset
  }

  if (!ended && offset < tar.length) {
    const rest = tar.subarray(offset)
    if (!isZeroBlock(rest)) {
      throw new Error(
        `tar truncated: ${rest.length} trailing byte(s) at offset ${offset} cannot form a header`,
      )
    }
  }

  return { files, entries }
}

/**
 * Gunzip and parse a .tgz held entirely in memory.
 *
 * @param {Buffer|Uint8Array} buffer raw .tgz bytes
 * @returns {{files: Map<string, Buffer>, entries: Array<{path: string, size: number, type: string}>}}
 */
export function readTarGz(buffer) {
  if (!buffer || typeof buffer.length !== 'number') {
    throw new Error('readTarGz: expected a Buffer of .tgz bytes')
  }
  const gz = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  let tar
  try {
    tar = gunzipSync(gz)
  } catch (error) {
    throw new Error(`readTarGz: gzip decode failed (${error.message}); this is not a valid .tgz`)
  }
  return parseTar(tar)
}

/** UTF-8 text of one package file, or null when the archive does not contain it. */
export function fileText(archive, path) {
  const files = archive?.files
  if (!(files instanceof Map)) return null
  const buffer = files.get(safePackagePath(path))
  return buffer === undefined ? null : buffer.toString('utf8')
}

/** Count and total size of regular files only (directories, links and extension headers do not count). */
export function fileSizes(archive) {
  const files = archive?.files
  if (!(files instanceof Map)) return { count: 0, bytes: 0 }
  let bytes = 0
  for (const buffer of files.values()) bytes += buffer.length
  return { count: files.size, bytes }
}
