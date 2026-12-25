/**
 * The site-facing tools: store and read back "who am I on this site", plus the
 * non-secret settings and one diagnosis tool.
 *
 * Read discipline: the password leaves this file through exactly one argument
 * (`webvault_site_get` with `reveal: true`) and nowhere else. Every other return
 * value reports `passwordConfigured` as a boolean.
 *
 * Output discipline (plugin spec 6): optional fields are `''` / `false` / `[]`,
 * never `undefined` - one `undefined` property makes the host reject the whole
 * result as "not lossless JSON".
 */
import { blocks, clip, assertConfirmed, fail } from './args.js'
import { redact } from './redact.js'
import { TOOL_TIMEOUT_MS, RECIPE_TOOL_NAMES, registerRecipeTools } from './recipe-tools.js'
import { mergeConfig, readRawSettings, redactedView } from './settings.js'
import { getSite, listSites, removeSite, report, setSite, updateConfig } from './store.js'

export { assertConfirmed }

export const SITE_TOOL_NAMES = Object.freeze([
  'webvault_site_set',
  'webvault_site_get',
  'webvault_site_list',
  'webvault_site_remove',
  'webvault_configure',
  'webvault_status',
])

export const TOOL_NAMES = Object.freeze([...SITE_TOOL_NAMES, ...RECIPE_TOOL_NAMES])

const SITE_FIELD = { type: 'string', description: '站点短名（英文小写/数字，可含 . _ -），例如 oa / mail / jira' }

/**
 * The effective settings: the file wins, the profile config fills the gaps.
 * mergeConfig needs the **raw** file object - a normalised one always reports
 * every field as "set", which would silently disable the profile layer.
 */
async function effectiveSettings(deps) {
  return mergeConfig(await readRawSettings(deps.dshHome), deps.config)
}

// --------------------------------------------------------------- site tools

function registerSiteSet(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_site_set',
    description: '存/改一个站点：短名 site、登录页 url、username、可选 password（**只进 DSH 凭据服务，'
      + '绝不进设置文件**）、可选 notes（登录方式提示：验证码/扫码/二次验证）、可选 loginHints（定位输入框的提示）。'
      + '同一个 site 再调一次就是更新；不传 password 时已存的密码保持不变。**写操作**：需要 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        site: SITE_FIELD,
        url: { type: 'string', description: '登录页地址，例如 https://oa.example.com/login（缺 scheme 会补 https://）' },
        username: { type: 'string', description: '账号名（不是秘密，会存在 settings.json 里）' },
        password: { type: 'string', description: '密码/口令：写进 DSH 凭据服务（键名 webvault/<site>），设置文件里没有它' },
        notes: { type: 'string', description: '登录方式提示，例如「有图形验证码」「要先扫码」「二次验证走手机」' },
        loginHints: {
          type: 'array',
          items: { type: 'string' },
          description: '定位提示数组，例如 ["用户名框：input[name=username]", "登录按钮：文本=登录"]',
        },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝（不发出任何写操作）' },
      },
      required: ['site', 'url', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          site: { type: 'string' }, created: { type: 'boolean' }, url: { type: 'string' },
          username: { type: 'string' }, notes: { type: 'string' },
          loginHints: { type: 'array', items: { type: 'string' } },
          passwordStored: { type: 'boolean' }, passwordConfigured: { type: 'boolean' },
          isDefault: { type: 'boolean' }, recipeCount: { type: 'number' }, hint: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [
          `${value?.created ? '已新建' : '已更新'}站点 ${value?.site}${value?.isDefault ? '（默认站点）' : ''}`,
          `登录页：${value?.url || '（空）'}`,
          `账号：${value?.username || '（未填）'} ｜ 密码：${value?.passwordConfigured ? '已存（凭据服务）' : '未存'}`,
        ]
        if (value?.notes) lines.push(`登录提示：${value.notes}`)
        if (value?.loginHints?.length) lines.push(`定位提示：${value.loginHints.join('；')}`)
        lines.push(`配方：${value?.recipeCount ?? 0} 条`, value?.hint ?? '')
        return blocks(lines)
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        assertConfirmed(args, '保存站点')
        return await setSite(ctx, deps.dshHome, {
          site: args?.site,
          url: args?.url,
          username: args?.username,
          password: args?.password,
          notes: args?.notes,
          loginHints: args?.loginHints,
        })
      } catch (error) {
        // The password may be in `args`: mask it by value, not just by pattern.
        throw fail(error, '保存站点', [typeof args?.password === 'string' ? args.password : ''])
      }
    },
  })
}

function registerSiteGet(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_site_get',
    description: '取一个站点的**可执行登录信息**：登录页 url / username / 密码（需 reveal:true）/ notes / '
      + 'loginHints / 该站点的配方清单 —— 这就是「我给了账号密码，你去操作」的入口。'
      + '**默认不回密码**，只回 passwordConfigured；要真去登录，再带 reveal: true（密码会进入本次对话上下文）。',
    parameters: {
      type: 'object',
      properties: {
        site: SITE_FIELD,
        reveal: { type: 'boolean', description: 'true 才返回密码；默认 false（只报「已存/未存」）' },
      },
      required: ['site'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          site: { type: 'string' }, url: { type: 'string' }, username: { type: 'string' },
          password: { type: 'string' }, passwordConfigured: { type: 'boolean' }, reveal: { type: 'boolean' },
          credentialsAvailable: { type: 'boolean' }, notes: { type: 'string' },
          loginHints: { type: 'array', items: { type: 'string' } },
          recipes: { type: 'array', items: { type: 'object' } },
          recipeCount: { type: 'number' }, timeoutMs: { type: 'number' },
          updatedAt: { type: 'string' }, hint: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [
          `站点 ${value?.site}`,
          `登录页：${value?.url || '（空）'}`,
          `账号：${value?.username || '（未填）'}`,
          `密码：${value?.reveal && value?.password ? value.password : (value?.passwordConfigured ? '已存（未解码）' : '未存')}`,
        ]
        if (value?.notes) lines.push(`登录提示：${value.notes}`)
        if (value?.loginHints?.length) lines.push(`定位提示：${value.loginHints.join('；')}`)
        const recipes = value?.recipes ?? []
        lines.push(`配方（${recipes.length}）：${recipes.length ? recipes.map((r) => `${r.action}${r.readOnly ? '' : '（写）'}`).join('、') : '（还没有）'}`)
        lines.push(`建议等待上限：${value?.timeoutMs ?? 0} ms`, value?.hint ?? '')
        return blocks(lines)
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        return await getSite(ctx, deps.dshHome, { site: args?.site, reveal: args?.reveal === true })
      } catch (error) {
        throw fail(error, '读取站点')
      }
    },
  })
}

function registerSiteList(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_site_list',
    description: '列出存过的站点：site / url / username / 有没有密码（configured）/ 配方数 / 是否默认站点。'
      + '**绝不返回密码。** 只读、不联网。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          count: { type: 'number' }, defaultSite: { type: 'string' },
          allowWritesInRecipes: { type: 'boolean' }, credentialsAvailable: { type: 'boolean' },
          sites: { type: 'array', items: { type: 'object' } }, note: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [`站点 ${value?.count ?? 0} 个${value?.defaultSite ? `（默认：${value.defaultSite}）` : ''}`]
        for (const site of value?.sites ?? []) {
          const mark = site.isDefault ? '★' : ' '
          lines.push(`${mark} ${site.site}  ${site.url || '（无 url）'}  ${site.username || '（无账号）'}`
            + `  密码：${site.configured ? '已存' : '未存'}  配方：${site.recipeCount}`)
          if (site.notes) lines.push(`    ${clip(site.notes)}`)
        }
        if (!value?.sites?.length) lines.push('（还没有任何站点：用 webvault_site_set 存一个）')
        lines.push('', value?.note ?? '')
        return blocks(lines)
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute() {
      try {
        return await listSites(ctx, deps.dshHome)
      } catch (error) {
        throw fail(error, '列出站点')
      }
    },
  })
}

function registerSiteRemove(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_site_remove',
    description: '删掉一个站点，**连带它的所有配方和凭据服务里的密码**。**写操作**：需要 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        site: SITE_FIELD,
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝' },
      },
      required: ['site', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          site: { type: 'string' }, removed: { type: 'boolean' },
          recipesRemoved: { type: 'number' }, passwordConfiguredBefore: { type: 'boolean' },
          passwordCleared: { type: 'boolean' }, hint: { type: 'string' },
        },
      },
      render(args, value) {
        return blocks([
          `已删除站点 ${value?.site}`,
          `连带删除配方：${value?.recipesRemoved ?? 0} 条 ｜ 密码：${value?.passwordCleared ? '已从凭据服务清除' : '未清除'}`,
          value?.hint ?? '',
        ])
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        assertConfirmed(args, '删除站点')
        return await removeSite(ctx, deps.dshHome, args?.site)
      } catch (error) {
        throw fail(error, '删除站点')
      }
    },
  })
}

// --------------------------------------------------------- settings & status

function registerConfigure(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_configure',
    description: '改非秘密设置：defaultSite（默认站点）、timeoutMs（建议给浏览器的等待上限）、'
      + 'allowWritesInRecipes（默认 false：为 false 时拒绝保存会提交/保存/删除的配方）。'
      + '返回当前设置，**密码只以 configured 布尔出现**。',
    parameters: {
      type: 'object',
      properties: {
        defaultSite: { type: 'string', description: '默认站点短名；传空字符串清空' },
        timeoutMs: { type: 'number', description: '1000~120000 毫秒；这是给 agent 的等待建议，插件自己不发请求' },
        allowWritesInRecipes: { type: 'boolean', description: 'true 才允许保存 readOnly=false 的配方（默认 false）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          defaultSite: { type: 'string' }, timeoutMs: { type: 'number' },
          allowWritesInRecipes: { type: 'boolean' }, siteCount: { type: 'number' },
          recipeCount: { type: 'number' }, credentialsAvailable: { type: 'boolean' },
          configured: { type: 'object' }, changed: { type: 'array', items: { type: 'string' } },
          hint: { type: 'string' },
        },
      },
      render(args, value) {
        const configured = value?.configured ?? {}
        const sites = Object.keys(configured).map((site) => `${site}:${configured[site] ? '有密码' : '无密码'}`)
        return blocks([
          `设置已保存${value?.changed?.length ? `（改了：${value.changed.join('、')}）` : '（没有改动）'}`,
          `默认站点：${value?.defaultSite || '（未设）'} ｜ 等待建议：${value?.timeoutMs ?? 0} ms`,
          `允许写操作配方：${value?.allowWritesInRecipes ? '开' : '关'}`,
          `站点 ${value?.siteCount ?? 0} 个 / 配方 ${value?.recipeCount ?? 0} 条 ｜ 凭据服务：${value?.credentialsAvailable ? '可用' : '不可用'}`,
          sites.length ? `密码状态：${sites.join('，')}` : '密码状态：（还没有站点）',
          value?.hint ?? '',
        ])
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        const patch = {}
        if (args?.defaultSite !== undefined) patch.defaultSite = args.defaultSite
        if (args?.timeoutMs !== undefined) patch.timeoutMs = args.timeoutMs
        if (args?.allowWritesInRecipes !== undefined) patch.allowWritesInRecipes = args.allowWritesInRecipes
        const changed = Object.keys(patch)
        const saved = await updateConfig(deps.dshHome, patch)
        return {
          ...(await redactedView(ctx, saved)),
          changed,
          hint: '设置文件是 <DSH_HOME>/webvault/settings.json；密码不在里面。',
        }
      } catch (error) {
        throw fail(error, '保存设置')
      }
    },
  })
}

function registerStatus(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_status',
    description: '排障用：DSH_HOME、设置文件路径、站点数、配方数、凭据服务是否可用、默认站点。'
      + '只读、不联网，**不回任何密码**。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          dshHome: { type: 'string' }, settingsFile: { type: 'string' }, settingsExists: { type: 'boolean' },
          version: { type: 'number' }, defaultSite: { type: 'string' }, timeoutMs: { type: 'number' },
          allowWritesInRecipes: { type: 'boolean' }, siteCount: { type: 'number' },
          recipeCount: { type: 'number' }, sites: { type: 'array', items: { type: 'string' } },
          credentialsAvailable: { type: 'boolean' }, settingsHasSecretFields: { type: 'boolean' },
          secretFields: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [
          `DSH_HOME：${value?.dshHome ?? '?'}`,
          `设置文件：${value?.settingsFile ?? '?'}${value?.settingsExists ? '' : '（还没有这个文件）'}`,
          `站点 ${value?.siteCount ?? 0} 个 ｜ 配方 ${value?.recipeCount ?? 0} 条 ｜ 默认站点：${value?.defaultSite || '（未设）'}`,
          `凭据服务：${value?.credentialsAvailable ? '可用' : '不可用（密码存不进也读不出）'}`,
          `设置里混进秘密字段：${value?.settingsHasSecretFields ? `是（${(value.secretFields ?? []).join('、')}）` : '没有'}`,
        ]
        if (value?.sites?.length) lines.push(`站点：${value.sites.join('、')}`)
        lines.push(`等待建议：${value?.timeoutMs ?? 0} ms ｜ 允许写操作配方：${value?.allowWritesInRecipes ? '开' : '关'}`)
        return blocks(lines)
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute() {
      try {
        const settings = await effectiveSettings(deps)
        return await report(ctx, deps.dshHome, settings)
      } catch (error) {
        throw fail(error, '读取状态')
      }
    },
  })
}

/**
 * Register every tool. The returned disposer unregisters them, so
 * disable/enable behaves exactly like a host restart (plugin spec 5).
 * @param {object} ctx cordis host context
 * @param {{ dshHome: string, config?: object }} options
 */
export function registerTools(ctx, { dshHome, config = {} } = {}) {
  const deps = { dshHome, config }
  const disposers = []
  for (const register of [
    registerSiteSet, registerSiteGet, registerSiteList, registerSiteRemove, registerConfigure, registerStatus,
  ]) {
    const dispose = register(ctx, deps)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  for (const dispose of registerRecipeTools(ctx, deps)) {
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Unregistering must not throw during unload; the host is going away.
      }
    }
  }
}

/** Redaction helper re-exported for the tests: nothing here may keep a secret. */
export { redact }
