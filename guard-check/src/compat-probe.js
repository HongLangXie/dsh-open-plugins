/**
 * 第三方插件的「能不能加载」证据链（只读，不动任何声明）。
 *
 * 判据是**符号级**，不是猜：
 *   1. 从插件源码里抽出它真的从 `@deepseek-ai/*` 具名导入的符号（`import { a, b } from …`）；
 *   2. 从 DSH 安装包里读同一个包的入口产物，抽出它现在导出的名字；
 *   3. 缺符号 = 强证据「0.3 下 import 就会失败」；全在 = 「静态层面可以加载」。
 *
 * 边界（必须说清，不夸大成"安全证明"）：只看具名导入与导出名，不看语义/签名变化，
 * 也不覆盖动态拼接的导入。它是**否证工具**：能证明「明确被删的 API」不能用，
 * 不能证明「行为没变」。
 */
import { existsSync, openSync, readSync, closeSync } from 'node:fs'

/** 具名导入：`import { a, b as c } from 'x'`（跳过 `import type` 与默认/命名空间导入）。 */
export function namedDshImports(sourceText) {
  const out = new Map()
  if (typeof sourceText !== 'string' || !sourceText) return out
  const re = /import\s+(?:type\s+)?[{]([^}]+)[}]\s+from\s+["'](@deepseek-ai\/[^"']+)["']/g
  for (const match of sourceText.matchAll(re)) {
    const clause = match[1]
    const pkg = match[2]
    for (const piece of clause.split(',')) {
      const raw = piece.trim()
      if (!raw) continue
      const name = raw.split(/\s+as\s+/)[0].trim()
      if (!name || name.startsWith('type ')) continue
      if (!out.has(pkg)) out.set(pkg, new Set())
      out.get(pkg).add(name)
    }
  }
  return out
}

/** 一份产物文本对外导出的名字（export {…} / export function|class|const|let|var X）。 */
export function exportedNames(sourceText) {
  const names = new Set()
  if (typeof sourceText !== 'string' || !sourceText) return names
  for (const match of sourceText.matchAll(/export\s*[{]([^}]+)[}]/g)) {
    for (const piece of match[1].split(',')) {
      const name = piece.trim().split(/\s+as\s+/).pop().trim()
      if (name) names.add(name)
    }
  }
  for (const match of sourceText.matchAll(/export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(match[1])
  }
  return names
}

/** asar 索引：路径 → 字节区间。只读一次，调用方自己缓。 */
export function readAsarIndex(asarPath) {
  const fd = openSync(asarPath, 'r')
  try {
    const head = Buffer.alloc(16)
    readSync(fd, head, 0, 16, 0)
    const headerSize = head.readUInt32LE(12)
    const buf = Buffer.alloc(headerSize)
    readSync(fd, buf, 0, headerSize, 16)
    const header = JSON.parse(buf.toString('utf8').replace(/\0+$/, ''))
    const base = 16 + ((headerSize + 3) & ~3)
    const entries = new Map()
    const walk = (node, prefix) => {
      for (const [k, v] of Object.entries(node.files || {})) {
        const p = `${prefix}/${k}`
        if (v.files) walk(v, p)
        else if (typeof v.size === 'number') entries.set(p, { offset: Number(v.offset), size: Number(v.size) })
      }
    }
    walk(header, '')
    return { fd, base, entries }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

export function readAsarText(index, innerPath) {
  const entry = index?.entries?.get(innerPath)
  if (!entry) return null
  const out = Buffer.alloc(entry.size)
  readSync(index.fd, out, 0, entry.size, index.base + entry.offset)
  return out.toString('utf8')
}

/** DSH 安装包里有哪些 `@deepseek-ai/*` 包。 */
export function installedDshPackages(index) {
  const names = new Set()
  for (const p of index?.entries?.keys() ?? []) {
    const m = /^\/dsh\/node_modules\/(@deepseek-ai\/[^/]+)\//.exec(p)
    if (m) names.add(m[1])
  }
  return names
}

/** 一个包在安装包里的入口产物（按 package.json 的 exports["."].default / main 找；找不到就拼常见入口）。 */
export function packageEntryText(index, pkg) {
  const prefix = `/dsh/node_modules/${pkg}/`
  const manifestText = readAsarText(index, `${prefix}package.json`)
  let entry = null
  if (manifestText) {
    try {
      const manifest = JSON.parse(manifestText)
      const dot = manifest?.exports?.['.']
      const target = typeof dot === 'string' ? dot : (dot?.default ?? dot?.import)
      if (typeof target === 'string') entry = target
      else if (typeof manifest.main === 'string') entry = manifest.main
    } catch {
      // 坏 manifest 就当没有
    }
  }
  const candidates = []
  if (entry) candidates.push(entry.replace(/^\.\//, ''))
  candidates.push('lib/index.js', 'index.js', 'dist/index.js')
  for (const candidate of candidates) {
    const text = readAsarText(index, `${prefix}${candidate}`)
    if (text) return { file: candidate, text }
  }
  // 最后退回：把该包里所有 js 拼起来（导出可能分散在多个文件）
  const files = [...index.entries.keys()].filter((p) => p.startsWith(prefix) && /\.(?:m?js)$/.test(p))
  if (!files.length) return null
  return { file: `${files.length} 个 js 拼合`, text: files.map((p) => readAsarText(index, p) ?? '').join('\n') }
}

/**
 * 对一个插件做符号级判定（纯逻辑，读写都注入，方便测）。
 *
 * @param {{name: string, imports: Map<string, Set<string>>, packages: Set<string>, entryTextOf: (pkg: string) => string|null}} input
 * @returns {{name: string, verdict: 'symbols-ok'|'missing-symbols'|'missing-packages'|'no-dsh-imports',
 *   checked: Array<{pkg: string, symbols: string[], missing: string[]}>, packages: string[]}}
 */
export function judgeSymbols({ name, imports, packages, entryTextOf }) {
  const checked = []
  const missingPackages = []
  for (const [pkg, symbols] of imports) {
    if (!packages.has(pkg)) {
      missingPackages.push(pkg)
      checked.push({ pkg, symbols: [...symbols], missing: [...symbols] })
      continue
    }
    const text = entryTextOf(pkg)
    const exported = text ? exportedNames(text) : new Set()
    const missing = [...symbols].filter((s) => !exported.has(s))
    checked.push({ pkg, symbols: [...symbols], missing })
  }
  const verdict = imports.size === 0
    ? 'no-dsh-imports'
    : missingPackages.length
      ? 'missing-packages'
      : checked.some((c) => c.missing.length)
        ? 'missing-symbols'
        : 'symbols-ok'
  return { name, verdict, checked, packages: missingPackages }
}

/** 人话结论。 */
export function describeVerdict(result) {
  switch (result.verdict) {
    case 'symbols-ok':
      return `静态符号齐全（${result.checked.length} 个包，用的导出都在）——可以按精确版本豁免试开，崩了再回滚`
    case 'missing-symbols': {
      const detail = result.checked.filter((c) => c.missing.length).map((c) => `${c.pkg} 缺 ${c.missing.join('/')}`)
      return `0.3 里已没有它用的导出（${detail.join('；')}）——放开也会 import 失败，只能等作者或 vendor 自建`
    }
    case 'missing-packages': {
      const detail = result.checked.filter((c) => c.missing.length).map((c) => c.pkg)
      return `0.3 里已没有这些包（${[...new Set(detail)].join(', ')}）——放开也会 import 失败，只能等作者或 vendor 自建`
    }
    default:
      return '没有具名导入 DSH 包（多半是纯客户端/纯协议插件），静态层面判不出风险'
  }
}

/** 端口/文件存在性等运行时探针之外，这里只做静态判定；返回 null 表示没有 asar 可读。 */
export function probeAgainstAsar({ asarPath, plugins }) {
  if (!asarPath || !existsSync(asarPath)) return null
  let index
  // Electron 宿主里 fs 被接管后把 `app.asar` 当目录（openSync 抛 EISDIR/ENOENT）；临时 process.noAsar=true
  // 让 Node 以普通文件方式打开这个归档（与外部 node 同一读法）。读完/失败都还原。
  const previousNoAsar = process.noAsar
  try {
    process.noAsar = true
    index = readAsarIndex(asarPath)
  } catch {
    return null
  } finally {
    process.noAsar = previousNoAsar
  }
  try {
    const packages = installedDshPackages(index)
    const cache = new Map()
    const entryTextOf = (pkg) => {
      if (!cache.has(pkg)) cache.set(pkg, packageEntryText(index, pkg)?.text ?? null)
      return cache.get(pkg)
    }
    return plugins.map((plugin) => judgeSymbols({
      name: plugin.name,
      imports: plugin.imports,
      packages,
      entryTextOf,
    }))
  } finally {
    closeSync(index.fd)
  }
}
