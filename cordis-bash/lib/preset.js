/**
 * The composition this plugin contributes, as pure functions.
 *
 * Split out of the entry so the risky half — replacing exactly two rows of somebody else's preset —
 * is testable against hand-written row lists, without a YAML parser, a harness installation, or a
 * mounted agent-preset registry.
 *
 * @module cordis-bash/preset
 */

import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The row ids this plugin replaces, in the shipped cordis file's spelling. */
export const REPLACED_ROWS = ['tool-bash', 'tool-pwsh']
/** The id of the realm group that stands in for them. */
export const SHELL_GROUP_ID = 'cordis-bash-shell'
/** The row name a shipped preset file declares its composition with. */
export const PRESET_DECLARATION = '@deepseek-ai/dsh-agent-preset'

/**
 * Whether a parsed value is a mapping.
 * @param value - the value to inspect.
 * @returns whether it is a non-null, non-array object.
 */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read the composition one shipped patch file declares.
 *
 * The declaration is looked up among every row the file inserts rather than at a fixed position, so
 * a file that grows another patch entry does not move it, and the declared id is checked: a file
 * that declares a different preset would otherwise be mounted under this plugin's id.
 *
 * @param document - the parsed patch file.
 * @param sourcePreset - the preset id the file is expected to declare.
 * @param at - the file to name in a diagnostic.
 * @returns the declared rows.
 * @throws when the document is not a patch list, declares another preset, or declares no rows.
 */
export function declareRows(document, sourcePreset, at) {
  if (!Array.isArray(document)) {
    throw new Error(`cordis-bash: ${at} is not a list of patch entries`)
  }
  const inserted = []
  for (const entry of document) {
    if (!isRecord(entry) || !Array.isArray(entry.insert)) continue
    for (const row of entry.insert) if (isRecord(row)) inserted.push(row)
  }
  const declaration = inserted.find((row) => row.name === PRESET_DECLARATION)
  if (declaration === undefined) {
    throw new Error(`cordis-bash: ${at} inserts no ${PRESET_DECLARATION} row`)
  }
  if (!isRecord(declaration.config)) {
    throw new Error(`cordis-bash: the ${PRESET_DECLARATION} row at ${at} carries no configuration`)
  }
  if (declaration.config.id !== sourcePreset) {
    throw new Error(
      `cordis-bash: ${at} declares the id ${JSON.stringify(declaration.config.id)}, ` +
        `not ${JSON.stringify(sourcePreset)}`,
    )
  }
  const { plugins } = declaration.config
  if (!Array.isArray(plugins) || plugins.length === 0) {
    throw new Error(`cordis-bash: ${at} declares no rows`)
  }
  return plugins
}

/**
 * Compose the definition: the shipped rows with their shell surface replaced.
 *
 * The group takes the position of the first replaced row; every other row keeps its place and its
 * content, deferred `!!js` nodes included.
 *
 * @param options - the shipped rows, the engine package directory, where they came from, and the
 *   published metadata of the definition.
 * @returns a `PresetDefinition` for `agentPresets.register`.
 * @throws when a replaced row is missing, the surface appears nested instead of top-level, or the
 *   engine package carries no entry file.
 */
export function buildDefinition(options) {
  const { rows, engineDir, at, sourcePreset, id, name, description, order } = options
  return {
    id,
    name,
    description,
    order,
    plugins: replaceShellSurface(rows, engineDir, at, sourcePreset),
  }
}

/**
 * Replace the shipped shell surface with this plugin's realm group.
 * @param rows - the shipped composition.
 * @param engineDir - the installed engine package.
 * @param at - the file to name in a diagnostic.
 * @param sourcePreset - the preset id, for diagnostics only.
 * @returns the composed rows.
 * @throws when the declared surface is not carried exactly once and as top-level rows.
 */
export function replaceShellSurface(rows, engineDir, at, sourcePreset = 'cordis') {
  if (!Array.isArray(rows)) {
    throw new Error(`cordis-bash: ${at} carries no row list for preset '${sourcePreset}'`)
  }
  const indices = []
  const found = new Map()
  for (const [index, row] of rows.entries()) {
    if (!isRecord(row)) continue
    if (REPLACED_ROWS.includes(row.id)) {
      indices.push(index)
      found.set(row.id, row)
      continue
    }
    const children = Array.isArray(row.config) ? row.config : []
    const nested = children.filter((child) => isRecord(child) && REPLACED_ROWS.includes(child.id))
    if (nested.length > 0) {
      throw new Error(
        `cordis-bash: ${at} nests ${nested.map((child) => child.id).join(', ')} inside ${row.id}; ` +
          `this plugin only replaces them as top-level rows`,
      )
    }
  }
  const missing = REPLACED_ROWS.filter((rowId) => !found.has(rowId))
  if (missing.length > 0) {
    throw new Error(
      `cordis-bash: ${at} no longer declares ${missing.join(', ')} as top-level rows; the shell ` +
        `surface this plugin replaces has changed`,
    )
  }
  if (indices.length !== REPLACED_ROWS.length) {
    throw new Error(
      `cordis-bash: ${at} declares the replaced shell rows ${indices.length} times; ` +
        `expected ${REPLACED_ROWS.length}`,
    )
  }
  const group = shellGroup(found.get('tool-bash'), engineDir)
  const dropped = new Set(indices)
  const kept = rows.filter((_row, index) => !dropped.has(index))
  const first = indices[0]
  return [...kept.slice(0, first), group, ...kept.slice(first)]
}

/**
 * Build the realm group that stands in for the shipped shell rows.
 *
 * The carried `tool-bash` row keeps its configuration but not its `disabled` condition: inside this
 * group the tool runs on the engine mounted beside it, so the shipped condition — which exists to
 * choose between bash and PowerShell on the host plane — no longer decides anything.
 *
 * `shell` and `terminals` are isolated, so the executor mounted here is the one the tool and the PTY
 * backend resolve, and no composition that already provides a shell is disturbed.
 *
 * @param shippedBashRow - the shipped `tool-bash` row.
 * @param engineDir - the installed engine package.
 * @returns the group row.
 * @throws when the engine package carries no entry file to name.
 */
export function shellGroup(shippedBashRow, engineDir) {
  if (!isRecord(shippedBashRow)) {
    throw new Error('cordis-bash: the shipped tool-bash row is missing, so the group has no tool to mount')
  }
  const { disabled: _platformCondition, ...carried } = shippedBashRow
  return {
    id: SHELL_GROUP_ID,
    name: 'cordis:group',
    group: true,
    isolate: { shell: true, terminals: true },
    config: [
      {
        id: 'bash-native',
        name: executorEntry(engineDir),
        config: { confine: true, requireEngineOnLoad: true },
      },
      { id: 'cordis-bash-terminal', name: '@deepseek-ai/dsh-terminal' },
      {
        id: 'cordis-bash-terminal-pty',
        name: '@deepseek-ai/dsh-terminal-bash',
        inject: ['shell'],
        config: {
          backendType: 'shell',
          shellDialect: 'bash',
          // Deferred, and read from the realm's own `shell` service: the backend must start the
          // engine this group mounted, not whichever executor the root plane carries.
          shellPath: { __jsExpr: "ctx.get('shell')?.enginePath ?? ''" },
          shellArgs: { __jsExpr: "ctx.get('shell')?.engineArgs ?? []" },
          timeoutMs: 300000,
        },
      },
      carried,
      {
        id: 'cordis-bash-persistent',
        name: '@deepseek-ai/dsh-tool-bash-persistent',
        disabled: true,
        config: { timeoutMs: 300000 },
      },
    ],
  }
}

/**
 * This plugin's executor row name: a URL, not a package name.
 *
 * No harness installation carries `dsh-bash-native`; a URL is resolved by URL rules instead of by a
 * `node_modules` lookup from the registry's base, so the row reaches the profile's copy.
 *
 * @param engineDir - the installed engine package.
 * @returns the entry URL.
 */
export function executorEntry(engineDir) {
  if (typeof engineDir !== 'string' || engineDir.trim() === '') {
    throw new Error('cordis-bash: the engine package directory is unknown, so the executor row cannot be named')
  }
  return pathToFileURL(join(engineDir, 'lib', 'index.js')).href
}
