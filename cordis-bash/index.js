/**
 * cordis-bash — register one agent preset: the host's own `cordis` composition with its shell
 * surface swapped for the Windows-native bash that `dsh-bash-native` ships.
 *
 * Why a plugin and not a patch row. A row declared in a profile patch resolves its modules against
 * the profile's `node_modules`, which carries this repository's plugins and little else, so a
 * `plugins:` list spelled there cannot reach `@deepseek-ai/dsh-persona`, `@deepseek-ai/dsh-tool-fs`
 * and the rest of the harness packages the preset needs. `agentPresets.register()` mounts a
 * definition with the registry's own base inside the harness installation, which is the base those
 * rows resolve from. Registration therefore has to happen from code, not from YAML.
 *
 * Why read the shipped file instead of copying the composition. `presets/cordis.patch.yml` is the
 * host's contract with its own presets, and it moves when the host updates. Reading it at boot and
 * replacing only the two shell rows means every other row — and every `!!js` branch the file
 * carries — arrives from that file rather than from a copy taken at release time. The composition
 * itself lives in `./lib/preset.js`, which is what the tests exercise.
 *
 * Boundaries. This plugin never touches the host plane: `pwsh-sandbox` keeps providing `ctx.shell`
 * for every other preset, and the shipped `cordis` preset keeps its `pwsh` tool. Only sessions that
 * select `cordis-bash` see the swap, and a preset id is pinned when a session is created, so
 * existing sessions keep what they started with.
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { buildDefinition, declareRows } from './lib/preset.js'

export const name = 'cordis-bash'

/** The registry service this entry registers with; it is what decides when this plugin may run. */
export const inject = ['agentPresets']

/** The shipped preset whose rows are carried, and the id this plugin publishes. */
const SOURCE_PRESET = 'cordis'
const TARGET_ID = 'cordis-bash'
const TARGET_NAME = 'Cordis + Native Bash (Windows)'
const TARGET_DESCRIPTION =
  'The full cordis preset with its shell surface replaced by a native POSIX bash on Windows ' +
  '(the rubash engine dsh-bash-native ships and verifies, under the harness file sandbox), and ' +
  'every other cordis row carried unchanged.'
/** Same order as the shipped cordis preset: this is a variant of it, not a new tier. */
const TARGET_ORDER = 4

/** The package that carries the shipped preset files. */
const WEB_APP_PACKAGE = '@deepseek-ai/dsh-web-app'
/** The package that ships the bash engine and its executor entry. */
const ENGINE_PACKAGE = 'dsh-bash-native'

/**
 * The Loader's `!!js` tag.
 *
 * The node shape is the Loader's own contract (`isJsExpr` reads the `__jsExpr` key alone), so a
 * carried expression is evaluated against the row's own context in exactly the scope the shipped
 * preset would get, and the raw form survives until then.
 */
const JS_EXPRESSION_TAG = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (expression) => ({ __jsExpr: expression }),
}

/**
 * Register the variant preset.
 *
 * @param ctx - this entry's context; `agentPresets` is present because of `inject`.
 * @param config - optional overrides from the profile patch: `engineDir` names the installed
 *   `dsh-bash-native` package, and `parse` supplies the YAML parser (tests and unusual hosts only).
 * @throws when the shipped preset cannot be read as this composition, the engine package cannot be
 *   found, or the registry rejects the definition. A failure here is a deployment the operator has
 *   to see: silently registering nothing would publish a preset whose shell cannot start.
 */
export async function apply(ctx, config = {}) {
  if (process.platform !== 'win32') {
    // The engine this preset points at is the Windows rubash build; registering it elsewhere would
    // advertise a shell that cannot start.
    ctx.logger?.warn?.(
      `cordis-bash: not registering '${TARGET_ID}': the engine is the Windows rubash build and ` +
        `platform '${process.platform}' is not supported`,
    )
    return
  }

  const registry = ctx.agentPresets
  const base = registry.ctx?.baseUrl
  const engineDir = resolveEngineDir(ctx, base, config.engineDir)
  const webAppDir = resolvePackageDir(ctx, WEB_APP_PACKAGE, base)
  const sourcePath = join(webAppDir, 'presets', `${SOURCE_PRESET}.patch.yml`)

  const text = await readSource(sourcePath)
  const parse = typeof config.parse === 'function' ? config.parse : await loadYaml(engineDir)
  const document = parseSource(parse, text, sourcePath)
  const rows = declareRows(document, SOURCE_PRESET, sourcePath)
  const definition = buildDefinition({
    rows,
    engineDir,
    at: sourcePath,
    sourcePreset: SOURCE_PRESET,
    id: TARGET_ID,
    name: TARGET_NAME,
    description: TARGET_DESCRIPTION,
    order: TARGET_ORDER,
  })

  let unregister
  try {
    unregister = await registry.register(definition)
  } catch (error) {
    if (!isDuplicateId(error)) throw error
    // An app upgraded in place still has the previous copy of this list mounted, and a bundle's
    // layers are read once at start. The id is served by the older composition until the next
    // restart, which is an upgrade artifact rather than a misconfiguration.
    ctx.logger?.warn?.(
      `cordis-bash: preset '${TARGET_ID}' is already registered in this process — an older copy is ` +
        `still mounted, so it keeps serving until the app restarts`,
    )
    return
  }

  ctx.effect(() => () => void unregister(), 'cordis-bash: agent preset registration')
  ctx.logger?.info?.(
    `cordis-bash: preset '${TARGET_ID}' registered (${definition.plugins.length} rows, carried from ${sourcePath})`,
  )
}

/**
 * Read the shipped preset file.
 * @param path - the file.
 * @returns its text.
 * @throws when it cannot be read.
 */
async function readSource(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`cordis-bash: cannot read the shipped preset at ${path}: ${messageOf(error)}`)
  }
}

/**
 * Parse one patch file with the Loader's own dialect.
 * @param parse - a `yaml.parse`-compatible function.
 * @param text - the file's contents.
 * @param at - the path to name in a diagnostic.
 * @returns the parsed document.
 * @throws when the text is not YAML this dialect accepts.
 */
function parseSource(parse, text, at) {
  try {
    return parse(text, { customTags: [JS_EXPRESSION_TAG] })
  } catch (error) {
    throw new Error(`cordis-bash: the shipped preset at ${at} is not valid YAML: ${messageOf(error)}`)
  }
}

/**
 * The directory of the installed engine package.
 *
 * Tried in the order that stays correct as things move: an explicit `engineDir` from the profile
 * patch, the launcher's package service, a module resolve from the registry's base, and finally a
 * scan of every profile under `DSH_HOME` — the last one because the engine lives in the profile's
 * dependency tree, which is not a base any of the first three questions is asked from.
 *
 * @param ctx - this entry's context.
 * @param base - the registry's resolution base.
 * @param override - an explicit directory from configuration.
 * @returns the package directory.
 * @throws when no answer names a directory.
 */
function resolveEngineDir(ctx, base, override) {
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  const problems = []
  try {
    const dir = resolvePackageDir(ctx, ENGINE_PACKAGE, base)
    if (dir !== undefined) return dir
  } catch (error) {
    problems.push(messageOf(error))
  }
  const [found] = scanProfiles(profilesRoot(), ENGINE_PACKAGE)
  if (found !== undefined) return found
  problems.push(`no profile under ${profilesRoot()} carries ${ENGINE_PACKAGE}`)
  throw new Error(
    `cordis-bash: cannot locate ${ENGINE_PACKAGE}, which ships the bash engine this preset runs: ` +
      problems.join('; '),
  )
}

/**
 * Resolve one package directory from a resolution base.
 *
 * `pluginPackages.packageOf` is the launcher's own "which copy does this profile resolve" answer and
 * needs no package export; a `createRequire` resolve from the same base is the fallback for a host
 * that launches without that service.
 *
 * @param ctx - this entry's context.
 * @param packageName - the package to locate.
 * @param base - the resolution base, normally the registry's `baseUrl`.
 * @returns the directory.
 * @throws when neither question resolves the package.
 */
function resolvePackageDir(ctx, packageName, base) {
  const parent = base ?? import.meta.url
  const problems = []
  const packages = ctx.get?.('pluginPackages')
  if (packages !== undefined) {
    try {
      const found = packages.packageOf(packageName, parent)
      if (found !== undefined) {
        const dir = found.dir ?? (found.manifestPath === undefined ? undefined : dirname(found.manifestPath))
        if (dir !== undefined) return dir
        problems.push(`pluginPackages.packageOf named no directory for ${packageName}`)
      } else {
        problems.push(`pluginPackages.packageOf found no ${packageName}`)
      }
    } catch (error) {
      problems.push(`pluginPackages.packageOf threw: ${messageOf(error)}`)
    }
  } else {
    problems.push('pluginPackages is not mounted')
  }
  try {
    return dirname(createRequire(parent).resolve(`${packageName}/package.json`))
  } catch (error) {
    problems.push(`the module resolve could not resolve ${packageName}/package.json: ${messageOf(error)}`)
  }
  throw new Error(`cordis-bash: cannot locate ${packageName} from ${parent}: ${problems.join('; ')}`)
}

/**
 * The YAML parser, taken from the engine package's own dependency tree.
 *
 * Not a dependency of this plugin: the repository's plugin contract is zero dependencies, and the
 * one package that has to be installed for this preset to mean anything already depends on `yaml`.
 *
 * @param engineDir - the installed engine package, tried first.
 * @returns `yaml.parse`.
 * @throws when no installed copy carries the parser.
 */
async function loadYaml(engineDir) {
  const problems = []
  const candidates = [engineDir, ...scanProfiles(profilesRoot(), ENGINE_PACKAGE)]
  for (const dir of candidates) {
    try {
      const { parse } = createRequire(join(dir, 'package.json'))('yaml')
      if (typeof parse === 'function') return parse
      problems.push(`${dir}: 'yaml' exported no parse`)
    } catch (error) {
      problems.push(`${dir}: ${messageOf(error)}`)
    }
  }
  try {
    const { parse } = await import('yaml')
    return parse
  } catch (error) {
    problems.push(`a bare 'yaml' import failed: ${messageOf(error)}`)
  }
  throw new Error(`cordis-bash: cannot load a YAML parser to read the shipped preset: ${problems.join('; ')}`)
}

/** @returns the `profiles` directory of this machine's DSH home. */
function profilesRoot() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles')
}

/**
 * Every profile directory under `profiles` that carries the named package.
 * @param root - the `profiles` directory.
 * @param packageName - the package to look for.
 * @returns package directories, most recently installed first.
 */
function scanProfiles(root, packageName) {
  let entries
  try {
    // Synchronous on purpose: composing a definition at boot has no other work to interleave with,
    // and the number of profiles is a handful.
    entries = readdirSync(root)
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    const candidate = join(root, entry, 'node_modules', packageName)
    if (existsSync(candidate)) found.push(candidate)
  }
  return found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
}

/** @param error - a rejection from the registry. @returns whether it is this plugin's id taken. */
function isDuplicateId(error) {
  return error instanceof Error && error.message === `Duplicate agent preset: ${TARGET_ID}`
}

/** @param error - a failed step. @returns its message, for one diagnostic line. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
