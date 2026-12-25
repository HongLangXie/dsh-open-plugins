/**
 * Site and recipe storage: the only place that turns a tool call into a
 * read-modify-write of `<DSH_HOME>/webvault/settings.json`.
 *
 * Three invariants, and every function below exists to keep one of them:
 *
 *  1. **A password never enters this file.** `setSite` writes it straight to the
 *     credentials service; nothing here ever puts it into a settings object.
 *  2. **Every write is a full read-modify-write through one serialized queue.**
 *     Two tool calls landing together cannot lose each other's site.
 *  3. **A removal is a cascade**: site → its recipes → its password. Half of a
 *     removal is worse than none of it, so the password comes last and a failure
 *     there is reported as exactly what it is.
 */
import { stat } from 'node:fs/promises'

import { redact } from './redact.js'
import {
  MAX_EXPECT_LENGTH, MAX_NOTES_LENGTH, MAX_STEPS, countRecipes, findSecretFieldNames, hasCredentials,
  normalizeLoginHints, normalizeLoginUrl, normalizeRecipeSteps, normalizeSiteName,
  readSecret, readSettingsFile, settingsFile, writeSecret, clearSecret, writeSettingsFile,
} from './settings.js'

/** Hard ceilings: a personal vault, not a database. */
export const MAX_SITES = 50
export const MAX_RECIPES_PER_SITE = 50
export const MAX_ACTION_LENGTH = 60

export const ACTION_REQUIRED_MESSAGE =
  'webvault: 配方需要一个 action（这条操作叫什么，例如「查上周订单」），用于以后一句话唤起它'

/** Template placeholders a recipe may carry. */
const PLACEHOLDER = /\{\{(username|password|url|site)\}\}/gi

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function nowIso() {
  return new Date().toISOString()
}

/**
 * One promise chain for all writes. The host may call two write tools with
 * `isConcurrencySafe: false`, but a read-modify-write is also re-entered by
 * retries - serializing it is cheaper than reasoning about that.
 * @template T
 * @param {() => Promise<T>} task
 * @returns {Promise<T>}
 */
let writeQueue = Promise.resolve()
function serialize(task) {
  const run = writeQueue.then(task, task)
  writeQueue = run.then(() => undefined, () => undefined)
  return run
}

/**
 * Read → mutate → atomically write, with the whole cycle serialized.
 * `fn` receives the normalised settings and returns the object to persist.
 */
async function mutate(dshHome, fn) {
  return serialize(async () => {
    const current = await readSettingsFile(dshHome)
    const next = await fn(current)
    return writeSettingsFile(dshHome, next)
  })
}

function siteNamesOf(settings) {
  return Object.keys(settings.sites).sort()
}

function missingSiteMessage(name, settings) {
  const known = siteNamesOf(settings)
  const list = known.length ? known.join(', ') : '（还没有任何站点）'
  return `webvault: 没有这个站点「${name || '(空)'}」。已存的站点：${list}。先用 webvault_site_set 存一次`
}

function requireSiteName(value) {
  const name = normalizeSiteName(value)
  if (!name) {
    throw new Error(
      'webvault: site 必须是短名（英文小写/数字，可含 . _ -，1~40 字符，例如 oa / mail / jira），'
      + `实际收到「${asText(typeof value === 'string' ? value : '')}」`,
    )
  }
  return name
}

function requireAction(value) {
  const action = asText(typeof value === 'string' ? value : '')
  if (!action) throw new Error(ACTION_REQUIRED_MESSAGE)
  if (action.length > MAX_ACTION_LENGTH) {
    throw new Error(`webvault: action 太长（${action.length} 字符），请控制在 ${MAX_ACTION_LENGTH} 以内`)
  }
  return action
}

// ------------------------------------------------------------------- sites

/** Every site, with "has a password" as a boolean and a recipe count. */
export async function listSites(ctx, dshHome) {
  const settings = await readSettingsFile(dshHome)
  const rows = []
  for (const name of siteNamesOf(settings)) {
    const entry = settings.sites[name]
    const record = await readSecret(ctx, name)
    rows.push({
      site: name,
      url: entry.url,
      username: entry.username,
      configured: record.configured === true,
      recipeCount: Object.keys(settings.recipes[name] ?? {}).length,
      notes: entry.notes,
      loginHintCount: entry.loginHints.length,
      isDefault: settings.defaultSite === name,
    })
  }
  return {
    count: rows.length,
    defaultSite: settings.defaultSite,
    allowWritesInRecipes: settings.allowWritesInRecipes,
    credentialsAvailable: hasCredentials(ctx),
    sites: rows,
    note: '这里不回密码。要真去登录，用 webvault_site_get 并带 reveal: true。',
  }
}

/**
 * Everything needed to actually log in and act on one site.
 * The password is returned **only** when `reveal === true`.
 */
export async function getSite(ctx, dshHome, { site, reveal = false, timeoutMs } = {}) {
  const settings = await readSettingsFile(dshHome)
  const name = requireSiteName(site)
  const entry = settings.sites[name]
  if (!entry) throw new Error(missingSiteMessage(name, settings))
  const record = await readSecret(ctx, name)
  const revealed = reveal === true && record.configured === true
  const recipes = Object.values(settings.recipes[name] ?? {})
    .sort((a, b) => a.action.localeCompare(b.action))
    .map((recipe) => ({
      action: recipe.action,
      readOnly: recipe.readOnly,
      stepCount: recipe.steps.length,
      expect: recipe.expect,
    }))
  return {
    site: name,
    url: entry.url,
    username: entry.username,
    // '' rather than null: a tool output may not carry `undefined` and `null`
    // would have to be declared in the schema for every string field.
    password: revealed ? record.password : '',
    passwordConfigured: record.configured === true,
    reveal: reveal === true,
    credentialsAvailable: hasCredentials(ctx),
    notes: entry.notes,
    loginHints: [...entry.loginHints],
    recipes,
    recipeCount: recipes.length,
    timeoutMs: timeoutMs ?? settings.timeoutMs,
    updatedAt: entry.updatedAt,
    hint: siteHint({ name, revealed, record }),
  }
}

function siteHint({ name, revealed, record }) {
  if (record.unavailable) return '宿主没有 credentials 服务：密码存不进也读不出，只能当笔记用。'
  if (!record.configured) return `站点 ${name} 还没存密码：用 webvault_site_set 带上 password 存一次（只进凭据服务）。`
  if (!revealed) return '密码已存。要真去登录，再调用一次并带 reveal: true —— 密码会进入本次对话上下文。'
  return '密码已随本次返回（它会进入对话上下文）：登录后不要把它写进配方、笔记或日志。'
}

/**
 * Create or update one site. `password` (when given) goes to the credentials
 * service and nowhere else; every other field goes to settings.json.
 */
export async function setSite(ctx, dshHome, input = {}) {
  const name = requireSiteName(input.site)
  const url = normalizeLoginUrl(input.url)
  if (!url) {
    throw new Error(`webvault: 站点 ${name} 的 url 不是合法的登录页地址（要 http/https，例如 https://oa.example.com/login）`)
  }
  const username = asText(input.username)
  const notes = asText(input.notes).slice(0, MAX_NOTES_LENGTH)
  const loginHints = normalizeLoginHints(input.loginHints)
  const password = typeof input.password === 'string' ? input.password : ''

  const before = await readSettingsFile(dshHome)
  const existing = before.sites[name]
  // Capacity is checked before the password is written: a credential with no
  // site would be invisible in every listing and impossible to remove through
  // the tools.
  if (!existing && Object.keys(before.sites).length >= MAX_SITES) {
    throw new Error(`webvault: 站点数量到上限（${MAX_SITES}）了；先删掉不用的站点`)
  }

  // The credential is written first: if it fails, the file is untouched and the
  // user's next attempt starts from the same state.
  const passwordStored = password !== ''
  if (passwordStored) await writeSecret(ctx, name, password)

  const saved = await mutate(dshHome, (current) => {
    if (!current.sites[name] && Object.keys(current.sites).length >= MAX_SITES) {
      throw new Error(`webvault: 站点数量到上限（${MAX_SITES}）了；先删掉不用的站点`)
    }
    const entry = {
      site: name,
      url,
      username,
      notes,
      loginHints,
      updatedAt: nowIso(),
    }
    return {
      ...current,
      // First site becomes the default: `defaultSite` is only a convenience and
      // an empty one is useless.
      defaultSite: current.defaultSite || name,
      sites: { ...current.sites, [name]: entry },
    }
  })

  const record = await readSecret(ctx, name)
  return {
    site: name,
    created: !existing,
    url: saved.sites[name].url,
    username: saved.sites[name].username,
    notes: saved.sites[name].notes,
    loginHints: [...saved.sites[name].loginHints],
    passwordStored,
    passwordConfigured: record.configured === true,
    isDefault: saved.defaultSite === name,
    recipeCount: Object.keys(saved.recipes[name] ?? {}).length,
    hint: passwordStored ? '密码已存进凭据服务（设置文件里没有它）。' : '没传 password：已存的密码保持不变（要改就再调一次带上 password）。',
  }
}

/** Remove a site together with its recipes and its password. */
export async function removeSite(ctx, dshHome, site) {
  const name = requireSiteName(site)
  const before = await readSettingsFile(dshHome)
  const entry = before.sites[name]
  if (!entry) throw new Error(missingSiteMessage(name, before))
  const recipeCount = Object.keys(before.recipes[name] ?? {}).length
  const record = await readSecret(ctx, name)

  await mutate(dshHome, (current) => {
    const sites = { ...current.sites }
    const recipes = { ...current.recipes }
    delete sites[name]
    delete recipes[name]
    return {
      ...current,
      sites,
      recipes,
      // Never leave the default pointing at a site that no longer exists.
      defaultSite: current.defaultSite === name ? '' : current.defaultSite,
    }
  })

  // The file is already updated. A failure here means the password survived a
  // removal, which is exactly the kind of half-state that must be said out loud
  // rather than swallowed.
  try {
    await clearSecret(ctx, name)
  } catch (error) {
    throw new Error(
      `webvault: 站点 ${name} 已从设置里删掉（连带 ${recipeCount} 条配方），`
      + `但密码没能从凭据服务清除：${redact(error?.message ?? error)}。`
      + `重试一次 webvault_site_remove，或手动清掉凭据 ${`webvault/${name}`}`,
    )
  }

  return {
    site: name,
    removed: true,
    recipesRemoved: recipeCount,
    passwordConfiguredBefore: record.configured === true,
    passwordCleared: true,
    hint: '站点、配方与密码（凭据服务里的那一条）都已删除。',
  }
}

// ----------------------------------------------------------------- recipes

/** Every recipe, optionally narrowed to one site. */
export async function listRecipes(dshHome, { site } = {}) {
  const settings = await readSettingsFile(dshHome)
  const only = site === undefined || site === null || site === '' ? '' : requireSiteName(site)
  if (only && !settings.sites[only]) throw new Error(missingSiteMessage(only, settings))
  const rows = []
  for (const [siteName, bucket] of Object.entries(settings.recipes)) {
    if (only && siteName !== only) continue
    for (const recipe of Object.values(bucket)) {
      rows.push({
        site: siteName,
        action: recipe.action,
        readOnly: recipe.readOnly,
        stepCount: recipe.steps.length,
        expect: recipe.expect,
        updatedAt: recipe.updatedAt,
      })
    }
  }
  rows.sort((a, b) => a.site.localeCompare(b.site) || a.action.localeCompare(b.action))
  return {
    count: rows.length,
    site: only,
    allowWritesInRecipes: settings.allowWritesInRecipes,
    recipes: rows,
    note: '配方是给 agent 看的固定流程 + 判据，插件自己不执行 —— 由 agent 用 browser_* 工具一步步做。',
  }
}

/**
 * Save one "fixed action". `allowWritesInRecipes` gates the non-read-only case:
 * pressing 提交 inside a recipe is a bigger promise than reading a table.
 */
export async function setRecipe(dshHome, input = {}, { allowWritesInRecipes = false } = {}) {
  const name = requireSiteName(input.site)
  const action = requireAction(input.action)
  const settings = await readSettingsFile(dshHome)
  if (!settings.sites[name]) throw new Error(missingSiteMessage(name, settings))

  const steps = normalizeRecipeSteps(input.steps)
  if (!steps.length) {
    throw new Error(
      'webvault: 配方至少要 1 步。每步是一句可执行的话，例如「导航 https://oa.example.com/orders」'
      + '「点击 文本=订单」「填 e1={{username}}」「读取 表格#list」',
    )
  }
  if (steps.length > MAX_STEPS) throw new Error(`webvault: 配方最多 ${MAX_STEPS} 步`)

  const readOnly = input.readOnly !== false
  if (!readOnly && allowWritesInRecipes !== true) {
    throw new Error(
      'webvault: 这条配方不是只读的（readOnly=false，会提交/保存/删除），而 allowWritesInRecipes 还是关着的。'
      + '要记录写操作配方，先调 webvault_configure 把 allowWritesInRecipes 设为 true。',
    )
  }

  const expect = asText(input.expect).slice(0, MAX_EXPECT_LENGTH)
  const created = !settings.recipes[name]?.[action]

  const saved = await mutate(dshHome, (current) => {
    const bucket = { ...(current.recipes[name] ?? {}) }
    if (!bucket[action] && Object.keys(bucket).length >= MAX_RECIPES_PER_SITE) {
      throw new Error(`webvault: 站点 ${name} 的配方到上限（${MAX_RECIPES_PER_SITE}）了；先删掉不用的配方`)
    }
    bucket[action] = {
      site: name,
      action,
      steps,
      readOnly,
      expect,
      updatedAt: nowIso(),
    }
    return { ...current, recipes: { ...current.recipes, [name]: bucket } }
  })

  return {
    site: name,
    action,
    created,
    readOnly: saved.recipes[name][action].readOnly,
    stepCount: saved.recipes[name][action].steps.length,
    steps: [...steps],
    expect: saved.recipes[name][action].expect,
    recipeCount: Object.keys(saved.recipes[name]).length,
    hint: '配方已存。以后说「帮我跑 XX 配方」时用 webvault_recipe_get 取出来，再由 browser_* 一步步执行。',
  }
}

/**
 * One recipe, as the ordered steps an agent executes.
 *
 * Placeholders are filled from the stored site data: `{{username}}` / `{{url}}` /
 * `{{site}}` always, `{{password}}` unless `reveal` is explicitly false. A value
 * that is not stored is replaced with an empty string and reported in `missing`,
 * so a half-filled step is never mistaken for a complete one.
 */
export async function getRecipe(ctx, dshHome, { site, action, reveal = true, timeoutMs } = {}) {
  const settings = await readSettingsFile(dshHome)
  const name = requireSiteName(site)
  const entry = settings.sites[name]
  if (!entry) throw new Error(missingSiteMessage(name, settings))
  const wanted = requireAction(action)
  const recipe = settings.recipes[name]?.[wanted]
  if (!recipe) {
    const known = Object.keys(settings.recipes[name] ?? {})
    const list = known.length ? known.map((item) => `「${item}」`).join('、') : '（这个站点还没有配方）'
    throw new Error(`webvault: 站点 ${name} 没有叫「${wanted}」的配方。已有：${list}。用 webvault_recipe_set 存一次`)
  }

  const record = await readSecret(ctx, name)
  const includePassword = reveal !== false
  const values = {
    username: entry.username,
    url: entry.url,
    site: name,
    password: includePassword ? record.password : '',
  }
  const state = { substituted: [], missing: [], withheld: [] }
  const steps = recipe.steps.map((step, index) => ({
    index: index + 1,
    text: fillPlaceholders(step, values, state, includePassword),
  }))

  const warnings = recipeWarnings({ recipe, record, state, includePassword })
  return {
    site: name,
    action: recipe.action,
    readOnly: recipe.readOnly,
    expect: recipe.expect,
    stepCount: steps.length,
    steps,
    text: steps.map((step) => `${step.index}. ${step.text}`).join('\n'),
    url: entry.url,
    username: entry.username,
    notes: entry.notes,
    loginHints: [...entry.loginHints],
    passwordIncluded: includePassword && record.configured === true,
    passwordConfigured: record.configured === true,
    credentialsAvailable: hasCredentials(ctx),
    substituted: [...state.substituted],
    missing: [...state.missing],
    withheld: [...state.withheld],
    timeoutMs: timeoutMs ?? settings.timeoutMs,
    updatedAt: recipe.updatedAt,
    warnings,
  }
}

function fillPlaceholders(step, values, state, includePassword) {
  return step.replace(PLACEHOLDER, (matched, rawKey) => {
    const key = rawKey.toLowerCase()
    if (key === 'password' && !includePassword) {
      if (!state.withheld.includes(key)) state.withheld.push(key)
      // Left literal on purpose: a visible `{{password}}` is a clear "not filled
      // in", while an empty value would look like a broken step.
      return matched
    }
    const value = typeof values[key] === 'string' ? values[key] : ''
    if (value) {
      if (!state.substituted.includes(key)) state.substituted.push(key)
      return value
    }
    if (!state.missing.includes(key)) state.missing.push(key)
    return ''
  })
}

function recipeWarnings({ recipe, record, state, includePassword }) {
  const warnings = []
  if (!recipe.readOnly) {
    warnings.push('这条配方不是只读的（readOnly=false）：它会提交/保存/删除。执行前先确认动的是哪份数据。')
  }
  if (!recipe.expect) warnings.push('这条配方没有 expect（成功判据）：执行完要自己判断页面是不是对的那个。')
  if (state.missing.includes('password')) {
    warnings.push(record.unavailable
      ? '宿主没有 credentials 服务，{{password}} 无法填：请用户手动输入密码。'
      : '这个站点还没存密码，{{password}} 已留空：请用户给密码，或用 webvault_site_set 存一次。')
  }
  if (state.missing.includes('username') && !record.unavailable) {
    warnings.push('这个站点没存用户名，{{username}} 已留空。')
  }
  if (!includePassword && state.withheld.includes('password')) {
    warnings.push('这次是 reveal:false，{{password}} 保持原样；要真填表单再带 reveal: true 调一次。')
  }
  if (includePassword && record.configured && state.substituted.includes('password')) {
    warnings.push('密码已替换进步骤（会进入对话上下文）：填完就不要再把它写进笔记、配方或日志。')
  }
  return warnings
}

/** Remove one recipe. */
export async function removeRecipe(dshHome, { site, action } = {}) {
  const name = requireSiteName(site)
  const wanted = requireAction(action)
  const settings = await readSettingsFile(dshHome)
  if (!settings.sites[name]) throw new Error(missingSiteMessage(name, settings))
  if (!settings.recipes[name]?.[wanted]) {
    const known = Object.keys(settings.recipes[name] ?? {})
    const list = known.length ? known.map((item) => `「${item}」`).join('、') : '（这个站点还没有配方）'
    throw new Error(`webvault: 站点 ${name} 没有叫「${wanted}」的配方，没有删除任何东西。已有：${list}`)
  }
  const remaining = await mutate(dshHome, (current) => {
    const bucket = { ...(current.recipes[name] ?? {}) }
    delete bucket[wanted]
    const recipes = { ...current.recipes }
    if (Object.keys(bucket).length) recipes[name] = bucket
    else delete recipes[name]
    return { ...current, recipes }
  })
  return {
    site: name,
    action: wanted,
    removed: true,
    recipeCount: Object.keys(remaining.recipes[name] ?? {}).length,
  }
}

// ---------------------------------------------------------------- settings

/**
 * Change the non-secret settings and report the result with every password as a
 * boolean. `undefined` means "leave this field alone".
 */
export async function updateConfig(dshHome, patch = {}) {
  const next = {}
  if (patch.defaultSite !== undefined) {
    if (patch.defaultSite === '') next.defaultSite = ''
    else {
      const name = requireSiteName(patch.defaultSite)
      const settings = await readSettingsFile(dshHome)
      if (!settings.sites[name]) throw new Error(missingSiteMessage(name, settings))
      next.defaultSite = name
    }
  }
  if (patch.timeoutMs !== undefined) next.timeoutMs = patch.timeoutMs
  if (patch.allowWritesInRecipes !== undefined) next.allowWritesInRecipes = patch.allowWritesInRecipes
  if (!Object.keys(next).length) return readSettingsFile(dshHome)
  return mutate(dshHome, (current) => ({ ...current, ...next }))
}

/** Diagnosis: where the file is, what is in it, and whether secrets leaked in. */
export async function report(ctx, dshHome, settings) {
  const file = settingsFile(dshHome)
  let settingsExists = true
  try {
    await stat(file)
  } catch {
    settingsExists = false
  }
  // A settings file that grew a `password` field is a bug worth seeing: it means
  // something wrote around `writeSettingsFile`'s guard.
  const leaked = findSecretFieldNames(settings)
  return {
    dshHome,
    settingsFile: file,
    settingsExists,
    version: settings.version,
    defaultSite: settings.defaultSite,
    timeoutMs: settings.timeoutMs,
    allowWritesInRecipes: settings.allowWritesInRecipes,
    siteCount: Object.keys(settings.sites).length,
    recipeCount: countRecipes(settings),
    sites: siteNamesOf(settings),
    credentialsAvailable: hasCredentials(ctx),
    settingsHasSecretFields: leaked.length > 0,
    secretFields: leaked,
  }
}
