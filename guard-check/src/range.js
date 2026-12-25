/**
 * 最小 semver 实现（零依赖）：版本解析/比较 + 与宿主一致的完整范围判定。
 * 2026-12-22 从 compat.js 拆出（compat.js 触到 600 行上限）；compat.js 仍 re-export 这三个函数。
 * 范围规则对齐宿主 semver.satisfies(runtime, range, { includePrerelease: true })。
 */
const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * 宽松解析语义化版本；解析不了返回 null（不抛——坏 manifest 不该让自检挂掉）。
 * @returns {{major: number, minor: number, patch: number, pre: string[]} | null}
 */
export function parseVersion(input) {
  if (typeof input !== 'string') return null
  const m = VERSION_RE.exec(input.trim())
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] }
}

/** semver 的 prerelease 比较：数字段按数字比，其余按字典序；无 pre 的版本更大。 */
function comparePre(a, b) {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i]
    const y = b[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d < 0 ? -1 : 1
      continue
    }
    if (nx !== ny) return nx ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** -1 / 0 / 1；解析不了的版本视为最小。 */
export function compareVersions(a, b) {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return !x && !y ? 0 : (x ? 1 : -1)
  for (const key of ['major', 'minor', 'patch']) {
    if (x[key] !== y[key]) return x[key] < y[key] ? -1 : 1
  }
  return comparePre(x.pre, y.pre)
}

/**
 * 范围判定的完整实现（2026-12-22 更新前预检时补齐）：
 * 与宿主 `semver.satisfies(runtime, range, { includePrerelease: true })` 同一套规则——
 * 比较符（含 `>= 1.2.3` 这种操作符与版本间带空格的写法）、`^` / `~` / `~>`、x-range 与通配、
 * 连字符区间（`1.2.3 - 2.0.0`）、`||`、以及 includePrerelease 对预发布标签的放行方式。
 * 旧实现只覆盖了常见写法（`^0.3.0`、带空格的比较符、部分版本都有偏差），预检会漏报/误报。
 */
function isWild(part) {
  return part === undefined || part === null || part === '' || part === 'x' || part === 'X' || part === '*'
}

/** 解析一个可能不完整的版本（`1` / `1.2` / `1.2.x` / `1.2.3-rc.1+build`）；不认识返回 null。 */
function parsePartial(text) {
  const m = /^v?([0-9]+|[xX*])(?:\.([0-9]+|[xX*]))?(?:\.([0-9]+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text)
  if (!m) return null
  const num = (s) => (isWild(s) ? null : Number(s))
  const major = num(m[1])
  const minor = num(m[2])
  const patch = num(m[3])
  if ((major === null && (minor !== null || patch !== null)) || (minor === null && patch !== null)) return null
  return { major, minor, patch, pre: m[4] ?? null }
}

function fullVersion(p) {
  return `${p.major}.${p.minor}.${p.patch}${p.pre ? `-${p.pre}` : ''}`
}

function expandTilde(p) {
  if (p.major === null) return []
  if (p.minor === null) return [{ op: '>=', version: `${p.major}.0.0-0` }, { op: '<', version: `${p.major + 1}.0.0-0` }]
  if (p.patch === null) return [{ op: '>=', version: `${p.major}.${p.minor}.0-0` }, { op: '<', version: `${p.major}.${p.minor + 1}.0-0` }]
  return [{ op: '>=', version: fullVersion(p) }, { op: '<', version: `${p.major}.${p.minor + 1}.0-0` }]
}

function expandCaret(p) {
  if (p.major === null) return []
  const M = p.major
  const m = p.minor
  if (m === null) return [{ op: '>=', version: `${M}.0.0-0` }, { op: '<', version: `${M + 1}.0.0-0` }]
  if (p.patch === null) {
    const upper = M === 0 ? `${M}.${m + 1}.0-0` : `${M + 1}.0.0-0`
    return [{ op: '>=', version: `${M}.${m}.0-0` }, { op: '<', version: upper }]
  }
  const upper = M === 0 ? (m === 0 ? `${M}.${m}.${p.patch + 1}-0` : `${M}.${m + 1}.0-0`) : `${M + 1}.0.0-0`
  return [{ op: '>=', version: fullVersion(p) }, { op: '<', version: upper }]
}

function expandX(p, rawOp) {
  const op = rawOp === '=' ? '' : rawOp
  if (p.major === null) return op === '>' || op === '<' ? [{ op: '<', version: '0.0.0-0' }] : []
  const anyX = p.minor === null || p.patch === null
  if (op && anyX) {
    let o = op
    let M = p.major
    let m = p.minor === null ? 0 : p.minor
    if (o === '>') {
      o = '>='
      if (p.minor === null) { M += 1; m = 0 } else { m += 1 }
    } else if (o === '<=') {
      o = '<'
      if (p.minor === null) M += 1
      else m += 1
    }
    return [{ op: o, version: `${M}.${m}.0-0` }]
  }
  if (p.minor === null) return [{ op: '>=', version: `${p.major}.0.0-0` }, { op: '<', version: `${p.major + 1}.0.0-0` }]
  if (p.patch === null) return [{ op: '>=', version: `${p.major}.${p.minor}.0-0` }, { op: '<', version: `${p.major}.${p.minor + 1}.0-0` }]
  return [{ op: op || '=', version: fullVersion(p) }]
}

function expandHyphen(fromText, toText) {
  const f = parsePartial(fromText)
  const t = parsePartial(toText)
  if (!f || !t) return null
  const out = []
  if (f.major !== null) {
    let low
    if (f.minor === null) low = `${f.major}.0.0-0`
    else if (f.patch === null) low = `${f.major}.${f.minor}.0-0`
    else if (f.pre) low = fullVersion(f)
    else low = `${fullVersion(f)}-0`
    out.push({ op: '>=', version: low })
  }
  if (t.major !== null) {
    if (t.minor === null) out.push({ op: '<', version: `${t.major + 1}.0.0-0` })
    else if (t.patch === null) out.push({ op: '<', version: `${t.major}.${t.minor + 1}.0-0` })
    else if (t.pre) out.push({ op: '<=', version: fullVersion(t) })
    else out.push({ op: '<', version: `${t.major}.${t.minor}.${t.patch + 1}-0` })
  }
  return out
}

/** 解析一个 `||` 分支成比较器数组；空数组 = 任意版本；返回 null = 写法无效。 */
function parseComparatorSet(alternative) {
  let text = alternative.trim().replace(/\+[0-9A-Za-z.-]+/g, '')
  if (!text) return []
  let bad = false
  text = text.replace(/(\S+)\s+-\s+(\S+)/g, (whole, a, b) => {
    const expanded = expandHyphen(a, b)
    if (!expanded) { bad = true; return whole }
    return expanded.map((c) => `${c.op}${c.version}`).join(' ')
  })
  if (bad) return null
  text = text.replace(/(>=|<=|>|<|=|\^|~>?)\s+/g, '$1')
  const comparators = []
  for (const token of text.split(/\s+/).filter(Boolean)) {
    if (token === '*' || token === 'x' || token === 'X') continue
    const m = /^(>=|<=|>|<|=|\^|~>|~)?(.*)$/.exec(token)
    if (!m || !m[2]) return null
    const op = m[1] === '~>' ? '~' : (m[1] ?? '')
    const p = parsePartial(m[2])
    if (!p) return null
    if (op === '^') comparators.push(...expandCaret(p))
    else if (op === '~') comparators.push(...expandTilde(p))
    else comparators.push(...expandX(p, op))
  }
  return comparators
}

function testComparator(version, { op, version: bound }) {
  const c = compareVersions(version, bound)
  switch (op) {
    case '>=': return c >= 0
    case '<=': return c <= 0
    case '>': return c > 0
    case '<': return c < 0
    case '=': return c === 0
    default: return false
  }
}

/**
 * 是否满足范围。与宿主一致地放行 prerelease（它用 `includePrerelease: true`）。
 * 空串 / 认识不了的写法一律判 **不满足**（宿主的 `satisfies` 对非法范围返回 false，空范围另由调用方挡）。
 */
export function satisfies(version, range) {
  if (!parseVersion(version)) return false
  if (typeof range !== 'string' || !range.trim()) return false
  for (const alternative of range.split('||')) {
    const alt = alternative.trim()
    if (!alt) return true
    const comparators = parseComparatorSet(alt)
    if (comparators === null) continue
    if (comparators.every((c) => testComparator(version, c))) return true
  }
  return false
}
