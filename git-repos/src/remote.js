/**
 * Remote workspace support — transport.
 *
 * A remote workspace in this harness is a LOCAL MIRROR directory that carries a
 * `.remote-ssh.json` marker (written by the remote-ssh plugin) with the SSH
 * connection and the remote directory it stands for. The mirror holds synced
 * files but **no `.git`**, so every git question asked inside it used to be
 * answered by a local `git` over an empty tree: zero repositories, no changes,
 * nothing to operate on.
 *
 * This module turns "the path is a remote mirror" into one transport:
 *   `runRemoteBatch(context, specs)` runs several shell/git commands in ONE ssh
 *   round trip and returns each command's exit code, stdout and stderr.
 *
 * Why one round trip: a measured ssh call to a LAN host costs 0.9–1.2 s, and a
 * panel refresh needs 4–5 git answers. One command per ssh would make the panel
 * unusable; batching keeps a refresh at ~1 s.
 *
 * Safety is unchanged: arguments are never concatenated into an unquoted
 * shell string — every argument goes through `shellQuote`, and paths were
 * already proven repository-relative by `op-common.js` before they get here.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

export const REMOTE_MARKER = '.remote-ssh.json'
/** Deepest ancestor we walk looking for the marker (workspaces nest a few levels). */
const MAX_MARKER_WALK = 12
const MAX_STDERR = 8_192
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

/**
 * Walk up from any local path and return the nearest remote-workspace marker.
 * The path itself need not exist: repos found on the host may never have been
 * synced into the mirror, yet their spelling is still `mirror/repo`.
 * @param {string} startPath absolute local path (directory)
 * @returns {{ mirrorRoot:string, info:object, remotePath:string }|null}
 */
export function readRemoteMarker(startPath) {
  if (typeof startPath !== 'string' || startPath.trim() === '') return null
  let dir = startPath.trim()
  for (let step = 0; step <= MAX_MARKER_WALK; step += 1) {
    let info = null
    try {
      const parsed = JSON.parse(readFileSync(join(dir, REMOTE_MARKER), 'utf8'))
      if (parsed && typeof parsed === 'object') info = parsed
    } catch {
      info = null
    }
    if (info) {
      const remotePath = typeof info.remotePath === 'string' ? info.remotePath.trim() : ''
      if (remotePath === '') return null
      return { mirrorRoot: dir, info, remotePath }
    }
    const parent = dirname(dir)
    if (!parent || parent === dir) break
    dir = parent
  }
  return null
}

/**
 * Map a local path inside the mirror to the remote one.
 * @param {{ mirrorRoot:string, remotePath:string }} context
 * @param {string} localPath absolute local path
 * @returns {{ ok:true, rel:string, remoteDir:string }|{ ok:false, error:string, detail:string }}
 */
export function localToRemote(context, localPath) {
  let abs
  try {
    abs = resolve(localPath)
  } catch (error) {
    return { ok: false, error: 'bad-repo', detail: String(error?.message ?? error) }
  }
  const rel = relative(resolve(context.mirrorRoot), abs)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, error: 'outside-workspace', detail: localPath }
  }
  const relPosix = rel.split('\\').join('/')
  return { ok: true, rel: relPosix, remoteDir: posixJoin(context.remotePath, relPosix) }
}

/** Join a POSIX base with a relative POSIX path (`''` / `'.'` = the base). */
export function posixJoin(base, rel) {
  const head = String(base ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  const tail = String(rel ?? '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (tail === '' || tail === '.') return head === '' ? '.' : head
  return head === '' ? tail : `${head}/${tail}`
}

/** POSIX single-quote: the only thing a shell string is built from. */
export function shellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`
}

/** The system OpenSSH on Windows; PATH may resolve to git's MSYS ssh instead. */
export function sshBinary() {
  if (process.platform === 'win32') {
    const system = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')
    if (existsSync(system)) return system
  }
  return 'ssh'
}

/** Expand a leading `~` in an ssh option path (the ssh binary does not do it). */
function expandHome(value) {
  const text = String(value ?? '')
  if (!text.startsWith('~')) return text
  try {
    return join(homedir(), text.slice(1).replace(/^[\\/]+/, ''))
  } catch {
    return text
  }
}

/**
 * ssh argv for one non-interactive command. Mirrors the remote-ssh plugin's
 * options on purpose: same host-key policy, same keep-alive, no port forwards.
 * @param {object} info marker payload
 */
export function sshArgv(info) {
  const argv = [
    '-p', String(info?.port || 22),
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'Compression=yes',
    '-o', 'BatchMode=yes',
    '-o', 'PreferredAuthentications=publickey',
  ]
  const keyPath = typeof info?.keyPath === 'string' ? info.keyPath.trim() : ''
  if (keyPath) argv.push('-i', expandHome(keyPath))
  const proxyJump = typeof info?.proxyJump === 'string' ? info.proxyJump.trim() : ''
  if (proxyJump) argv.push('-o', `ProxyJump=${proxyJump}`)
  argv.push(`${String(info?.user || '')}@${String(info?.host || '')}`)
  return argv
}

/** Turn the usual ssh failures into one actionable sentence. */
export function sshHint(text) {
  const raw = String(text ?? '')
  if (/permission denied \(publickey/i.test(raw)) return 'SSH 公钥认证被拒绝：检查 keyPath 与远端 authorized_keys（远程工作区在「远程连接」里配置）。'
  if (/could not resolve hostname/i.test(raw)) return 'SSH 主机名无法解析：检查远程连接的 host。'
  if (/connection refused/i.test(raw)) return 'SSH 连接被拒绝：远端 sshd 未启动或端口不对。'
  if (/connection timed out|timed out/i.test(raw)) return 'SSH 连接超时：网络/端口不通（内网请先连 VPN）。'
  if (/host key verification failed/i.test(raw)) return 'SSH 主机密钥校验失败：先手动 ssh 一次确认指纹。'
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 3).join(' / ').slice(0, 400)
}

/**
 * Run a POSIX shell script on the host through one ssh call.
 *
 * The script goes over stdin (`sh -s`) instead of the remote command line: a
 * batch for 30 repositories can exceed Windows' 32 KiB argv limit.
 * @param {object} info marker payload
 * @param {string} script POSIX shell script
 * @param {{ timeoutMs?:number, maxBytes?:number }} [options]
 */
export function execRemote(info, script, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  return new Promise((done) => {
    let child
    try {
      child = spawn(sshBinary(), [...sshArgv(info), 'sh -s'], { windowsHide: true })
    } catch (error) {
      done({ code: null, stdout: '', stderr: '', timedOut: false, overflow: false, error: String(error?.message ?? error) })
      return
    }

    let stdout = ''
    let stderr = ''
    let overflow = false
    let settled = false
    let timer = null

    const finish = (code, timedOut, extra = null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      done({ code, stdout, stderr, timedOut, overflow, ...(extra ? { error: extra } : {}) })
    }

    try {
      child.stdin?.on('error', () => { /* ssh may exit before reading the script */ })
      child.stdin?.end(script)
    } catch {
      // The spawn error path below reports it.
    }
    child.stdout?.on('data', (chunk) => {
      if (overflow) return
      stdout += chunk.toString('utf8')
      if (stdout.length > maxBytes) {
        overflow = true
        try { child.kill() } catch { /* already gone */ }
      }
    })
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8')
    })
    child.on('error', (error) => finish(null, false, String(error?.message ?? error)))
    child.on('close', (code) => finish(typeof code === 'number' ? code : null, false))
    timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish(null, true)
    }, timeoutMs)
    if (typeof timer?.unref === 'function') timer.unref()
  })
}

const BATCH_MARKERS = Object.freeze({
  noGit: '@@DSH-NOGIT@@',
  noDir: '@@DSH-NODIR@@',
  noBase64: '@@DSH-NOB64@@',
  nogitHint: '@@DSH-NOGIT-HINT@@',
})

/**
 * Build the shell script that runs `specs` (in order) and reports each result.
 * Every command gets `</dev/null` so it can never eat the rest of the script.
 * @param {string} remoteDir directory every command runs in (`~` allowed)
 * @param {Array<{ id:string, cmd:string, maxBytes?:number }>} specs
 * @param {number} [stderrBytes]
 */
export function buildBatchScript(remoteDir, specs, stderrBytes = MAX_STDERR) {
  const lines = [
    'set +e',
    'export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 LC_ALL=C GIT_PAGER=cat',
    `DSH_ROOT=${shellQuote(remoteDir)}`,
    'case "$DSH_ROOT" in',
    `  '~') DSH_ROOT="$HOME" ;;`,
    `  '~/'*) DSH_ROOT="$HOME/\${DSH_ROOT#'~/'}" ;;`,
    'esac',
    'if ! command -v git >/dev/null 2>&1; then',
    `  printf '%s\\n' ${shellQuote(BATCH_MARKERS.noGit)}`,
    `  printf '%s\\n' ${shellQuote(BATCH_MARKERS.nogitHint)}`,
    '  exit 0',
    'fi',
    `if ! cd "$DSH_ROOT" 2>/dev/null; then printf '%s\\n' ${shellQuote(BATCH_MARKERS.noDir)}; exit 0; fi`,
    `if ! command -v base64 >/dev/null 2>&1; then printf '%s\\n' ${shellQuote(BATCH_MARKERS.noBase64)}; exit 0; fi`,
    'DSH_TMP=$(mktemp -d 2>/dev/null)',
    '[ -n "$DSH_TMP" ] || DSH_TMP="/tmp/dsh-git-$$"',
    'mkdir -p "$DSH_TMP" 2>/dev/null',
  ]
  for (const spec of specs) {
    const limit = Number.isFinite(spec.maxBytes) && spec.maxBytes > 0 ? Math.floor(spec.maxBytes) : DEFAULT_MAX_BYTES
    lines.push(
      `printf '%s\\n' ${shellQuote(`@@DSH-CMD@@${spec.id}`)}`,
      // A subshell, not a brace group: several specs end their decision with
      // `exit 0`, and inside `{ … }` that would kill the whole batch script
      // (the remaining commands would silently never run).
      `( ${spec.cmd} ) </dev/null >"$DSH_TMP/o" 2>"$DSH_TMP/e"`,
      `printf '%s\\n' "@@DSH-CODE@@${spec.id}:$?"`,
      `DSH_SZ=$(wc -c <"$DSH_TMP/o" 2>/dev/null | tr -d ' ')`,
      'case "$DSH_SZ" in',
      `  ''|*[!0-9]*) DSH_SZ=0 ;;`,
      'esac',
      `if [ "$DSH_SZ" -gt ${limit} ]; then`,
      `  printf '%s\\n' ${shellQuote(`@@DSH-OUT@@${spec.id}`)}`,
      `  head -c ${limit} "$DSH_TMP/o" | base64 | tr -d '\\n'`,
      `  printf '\\n'`,
      `  printf '%s\\n' ${shellQuote(`@@DSH-TRUNC@@${spec.id}`)}`,
      'else',
      `  printf '%s\\n' ${shellQuote(`@@DSH-OUT@@${spec.id}`)}`,
      `  base64 <"$DSH_TMP/o" | tr -d '\\n'`,
      `  printf '\\n'`,
      'fi',
      `printf '%s\\n' ${shellQuote(`@@DSH-ERR@@${spec.id}`)}`,
      `head -c ${stderrBytes} "$DSH_TMP/e" | base64 | tr -d '\\n'`,
      `printf '\\n'`,
    )
  }
  lines.push('rm -rf "$DSH_TMP" 2>/dev/null', 'exit 0')
  return `${lines.join('\n')}\n`
}

/** base64 payload → bytes; a malformed payload is empty rather than a throw. */
function decodeBase64(text) {
  if (typeof text !== 'string' || text === '') return Buffer.alloc(0)
  try {
    return Buffer.from(text, 'base64')
  } catch {
    return Buffer.alloc(0)
  }
}

/**
 * Parse the marker protocol produced by `buildBatchScript`.
 * Pure, so the wire format can be tested without a host.
 * @param {string} stdout
 * @returns {Record<string, { code:number|null, buffer:Buffer, stdout:string, stderr:string, truncated:boolean }>}
 */
export function parseBatch(stdout) {
  const text = String(stdout ?? '')
  const results = {}
  let current = null
  for (const line of text.split(/\r?\n/)) {
    const start = /^@@DSH-CMD@@(.+)$/.exec(line)
    if (start) {
      current = { id: start[1], code: null, out: '', err: '', truncated: false, phase: '' }
      results[current.id] = current
      continue
    }
    if (!current) continue
    const code = /^@@DSH-CODE@@(.+):(-?\d+)$/.exec(line)
    if (code && code[1] === current.id) {
      current.code = Number(code[2])
      current.phase = ''
      continue
    }
    if (line === `@@DSH-OUT@@${current.id}`) { current.phase = 'out'; continue }
    if (line === `@@DSH-ERR@@${current.id}`) { current.phase = 'err'; continue }
    if (line === `@@DSH-TRUNC@@${current.id}`) { current.truncated = true; current.phase = ''; continue }
    if (current.phase === 'out') { current.out += line; current.phase = ''; continue }
    if (current.phase === 'err') { current.err += line; current.phase = ''; continue }
  }
  const out = {}
  for (const [id, value] of Object.entries(results)) {
    const buffer = decodeBase64(value.out)
    out[id] = {
      code: value.code,
      buffer,
      stdout: buffer.toString('utf8'),
      stderr: decodeBase64(value.err).toString('utf8'),
      truncated: value.truncated,
    }
  }
  return out
}

/**
 * Run a batch on the host and return `{ ok:true, results }` or a failure value.
 * @param {{ info:object, remotePath:string }} context
 * @param {Array<{ id:string, cmd:string, maxBytes?:number }>} specs
 * @param {{ timeoutMs?:number, maxBytes?:number }} [options]
 */
export async function runRemoteBatch(context, specs, options = {}) {
  const script = buildBatchScript(context.remotePath, specs)
  const raw = await execRemote(context.info, script, options)
  if (raw.error) return failedResult('remote-ssh', raw.error)
  const stdout = raw.stdout || ''
  if (stdout.includes(BATCH_MARKERS.noGit)) {
    return failedResult('remote-no-git', '远端没有 git（command -v git 失败）')
  }
  if (stdout.includes(BATCH_MARKERS.noDir)) {
    return failedResult('remote-dir-missing', `远端目录不存在：${context.remotePath}`)
  }
  if (stdout.includes(BATCH_MARKERS.noBase64)) {
    return failedResult('remote-no-base64', '远端没有 base64 命令，无法取回命令输出')
  }
  if (raw.timedOut) return failedResult('remote-timeout', `远端命令超时（${options.timeoutMs ?? 30_000} ms）`)
  if (raw.overflow) return failedResult('remote-too-large', '远端输出超过上限')
  const results = parseBatch(stdout)
  if (Object.keys(results).length === 0) {
    return failedResult('remote-ssh', sshHint(raw.stderr) || `ssh 退出码 ${raw.code ?? '?'}`)
  }
  // A missing spec means the remote shell stopped mid-script (a syntax error
  // kills the rest of it). Say so with the shell's own words instead of
  // reporting "no result" per command later.
  const missing = specs.filter((spec) => !(spec.id in results)).map((spec) => spec.id)
  if (missing.length > 0) {
    return failedResult('remote-script-error', `${sshHint(raw.stderr) || '远端 shell 提前退出'}（未返回：${missing.join(', ')}）`)
  }
  return { ok: true, results }
}

function failedResult(error, detail) {
  return { ok: false, error, detail: String(detail ?? '') }
}

/** Look one spec result up, with the failure shape gitops callers expect. */
export function specOf(batch, id) {
  const value = batch?.results?.[id]
  if (!value) return { code: null, stdout: '', stderr: '', truncated: false, buffer: Buffer.alloc(0) }
  return value
}
