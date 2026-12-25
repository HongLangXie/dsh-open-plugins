/**
 * Fake host pieces for guard-check tests.
 *
 * Every dependency this plugin reaches for is a plain object here: no network, no real
 * DSH_HOME, no real session. Each fake records what it was asked to do so a test can
 * assert both the answer and the call it produced.
 */

/** The `{ get(key) }` shape this plugin uses to reach host services. */
export function fakeCtx(services = {}) {
  return {
    get(key) {
      if (!(key in services)) return undefined
      const value = services[key]
      if (value instanceof Error) throw value
      return value
    },
  }
}

/**
 * A scriptable pluginManager. Every method records `{ method, args }`; an override can be a
 * value (returned as-is) or a function (called with the arguments the plugin passed).
 */
export function fakePluginManager(overrides = {}) {
  const calls = []
  const answer = (key, fallback) =>
    typeof overrides[key] === 'function'
      ? overrides[key]
      : () => (overrides[key] === undefined ? fallback : overrides[key])
  return {
    calls,
    of(method) {
      return calls.filter((call) => call.method === method)
    },
    async listBundles(...args) {
      calls.push({ method: 'listBundles', args })
      return answer('listBundles', [])(...args)
    },
    async listVersions(...args) {
      calls.push({ method: 'listVersions', args })
      return answer('listVersions', { status: 'refused', reason: '测试里默认拒绝' })(...args)
    },
    async updateBundle(...args) {
      calls.push({ method: 'updateBundle', args })
      return answer('updateBundle', { result: { changed: true, application: 'applied' } })(...args)
    },
    async removeBundle(...args) {
      calls.push({ method: 'removeBundle', args })
      return answer('removeBundle', undefined)(...args)
    },
    async installBundle(...args) {
      calls.push({ method: 'installBundle', args })
      return answer('installBundle', { changed: true, application: 'applied' })(...args)
    },
  }
}

/** A scriptable sessionController: create / rename / prompt, all recorded. */
export function fakeSessionController(overrides = {}) {
  const calls = { create: [], rename: [], prompt: [] }
  let created = 0
  return {
    calls,
    async create(input) {
      calls.create.push(input)
      if (typeof overrides.create === 'function') return overrides.create(input)
      if (overrides.create !== undefined) return overrides.create
      created += 1
      return { sessionId: `s${created}` }
    },
    async rename(input, signal) {
      calls.rename.push({ input, signal })
      if (typeof overrides.rename === 'function') return overrides.rename(input, signal)
      return { ok: true }
    },
    async prompt(input, signal) {
      calls.prompt.push({ input, signal })
      if (typeof overrides.prompt === 'function') return overrides.prompt(input, signal)
      return { ok: true }
    },
  }
}

/**
 * One npm registry document as `npmMeta` reads it: dist-tags.latest, time[latest], and the
 * version entry that carries `dist.tarball` / `license`.
 */
export function npmDoc(name, { latest = '1.0.0', publishedAt = null, license = 'MIT', versions = null } = {}) {
  const list = Array.isArray(versions) && versions.length ? versions : [latest]
  const files = {}
  for (const version of list) {
    files[version] = {
      version,
      license,
      dist: { tarball: `https://registry.example.test/${encodeURIComponent(name)}/-/${name.split('/').pop()}-${version}.tgz` },
    }
  }
  return {
    'dist-tags': { latest },
    time: publishedAt ? { [latest]: publishedAt } : {},
    license,
    versions: files,
  }
}

function parseNpmUrl(url) {
  const match = /^https:\/\/registry\.npmjs\.org\/(.+)$/.exec(url)
  if (!match) return null
  let rest = match[1]
  try {
    rest = decodeURIComponent(rest)
  } catch {
    // a malformed escape is simply "not one of our URLs"
  }
  const parts = rest.split('/')
  if (rest.startsWith('@')) return { name: parts.slice(0, 2).join('/'), version: parts[2] ?? null }
  return { name: parts[0], version: parts[1] ?? null }
}

/**
 * A fake `fetch` that answers npm registry metadata from `docs` (name -> doc) and 404s
 * everything else — tarball downloads included. Tarball URLs deliberately point at another
 * host so an update attempt stops at the download stage instead of parsing fake bytes.
 */
export function npmRegistryFetch(docs = {}) {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(String(url))
    const parsed = parseNpmUrl(String(url))
    if (!parsed || !docs[parsed.name]) return { ok: false, status: 404, json: async () => ({}) }
    const doc = docs[parsed.name]
    if (!parsed.version) return { ok: true, status: 200, json: async () => doc }
    const entry = doc.versions?.[parsed.version]
    if (!entry) return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => entry }
  }
  fetchImpl.calls = calls
  return fetchImpl
}
