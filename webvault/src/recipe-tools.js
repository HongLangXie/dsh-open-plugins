/**
 * The recipe-facing tools.
 *
 * A recipe is **not a script engine**: it is a fixed, human-readable sequence of
 * steps plus a success criterion, stored so that "帮我跑 XX 配方" is one sentence
 * instead of a ten-message negotiation. The plugin never executes a step - it
 * hands the steps to the model, which then drives the `browser_*` tools.
 *
 * Everything here is plain file I/O; the only secret that can appear in a return
 * value is a `{{password}}` placeholder that was explicitly filled in.
 */
import { blocks, clip, assertConfirmed, fail } from './args.js'
import { mergeConfig, readRawSettings } from './settings.js'
import { getRecipe, listRecipes, removeRecipe, setRecipe } from './store.js'

/** Bounded like every other tool in this repo: local file I/O, not a request. */
export const TOOL_TIMEOUT_MS = 30_000

export const RECIPE_TOOL_NAMES = Object.freeze([
  'webvault_recipe_set',
  'webvault_recipe_get',
  'webvault_recipe_list',
  'webvault_recipe_remove',
])

const SITE_FIELD = { type: 'string', description: '站点短名（先用 webvault_site_set 存过）' }
const ACTION_FIELD = { type: 'string', description: '这条固定操作叫什么，例如「查上周订单」；同一站点内唯一' }

async function effectiveSettings(deps) {
  return mergeConfig(await readRawSettings(deps.dshHome), deps.config)
}

function registerRecipeSet(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_recipe_set',
    description: '存一条「固定操作」配方：site + action + 有序 steps（每步一句自然语言 + 可选选择器），'
      + '可选 readOnly（默认 true）与 expect（成功判据）。**配方不是脚本引擎**：插件自己不执行，'
      + '是存给 agent 用 browser_* 一步步做的流程与判据。写操作配方（readOnly=false）需要先在 '
      + 'webvault_configure 里打开 allowWritesInRecipes。**写操作**：需要 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        site: SITE_FIELD,
        action: ACTION_FIELD,
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: '有序步骤，每步形如「导航 https://...」「点击 文本=登录」「填 e1={{username}}」'
            + '「读取 表格#id」；可使用 {{username}} / {{password}} / {{url}} / {{site}} 占位符',
        },
        readOnly: { type: 'boolean', description: '默认 true（只读：看页面、读表格）；false 表示会提交/保存/删除' },
        expect: { type: 'string', description: '成功判据，例如「表格里出现『上周订单』字样」' },
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝' },
      },
      required: ['site', 'action', 'steps', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          site: { type: 'string' }, action: { type: 'string' }, created: { type: 'boolean' },
          readOnly: { type: 'boolean' }, stepCount: { type: 'number' },
          steps: { type: 'array', items: { type: 'string' } }, expect: { type: 'string' },
          recipeCount: { type: 'number' }, hint: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [
          `${value?.created ? '已新建' : '已更新'}配方：${value?.site} / ${value?.action}`
            + `${value?.readOnly ? '（只读）' : '（写操作）'}`,
          `步骤 ${value?.stepCount ?? 0} 步：`,
        ]
        for (const [index, step] of (value?.steps ?? []).entries()) lines.push(`  ${index + 1}. ${clip(step, 200)}`)
        if (value?.expect) lines.push(`判据：${value.expect}`)
        lines.push(`该站点配方数：${value?.recipeCount ?? 0}`, value?.hint ?? '')
        return blocks(lines)
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        assertConfirmed(args, '保存配方')
        const settings = await effectiveSettings(deps)
        return await setRecipe(deps.dshHome, {
          site: args?.site,
          action: args?.action,
          steps: args?.steps,
          readOnly: args?.readOnly,
          expect: args?.expect,
        }, { allowWritesInRecipes: settings.allowWritesInRecipes })
      } catch (error) {
        throw fail(error, '保存配方')
      }
    },
  })
}

function registerRecipeGet(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_recipe_get',
    description: '取某站点某操作的**分步配方**（含成功判据），并把这几个占位符替换成已存的值：'
      + '{{username}} / {{url}} / {{site}} 总是替换，{{password}} 默认也替换（**这是唯一把密码填进步骤的地方**，'
      + '会进入本次对话上下文）；带 reveal:false 则保留 {{password}} 原样。拿到后由你用 browser_navigate / '
      + 'browser_snapshot / browser_click / browser_type / browser_read 一步步执行 —— 插件自己不会点任何东西。',
    parameters: {
      type: 'object',
      properties: {
        site: SITE_FIELD,
        action: ACTION_FIELD,
        reveal: { type: 'boolean', description: '默认 true（真填密码）；false 时 {{password}} 保持原样，只拿流程' },
      },
      required: ['site', 'action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          site: { type: 'string' }, action: { type: 'string' }, readOnly: { type: 'boolean' },
          expect: { type: 'string' }, stepCount: { type: 'number' },
          steps: { type: 'array', items: { type: 'object' } }, text: { type: 'string' },
          url: { type: 'string' }, username: { type: 'string' }, notes: { type: 'string' },
          loginHints: { type: 'array', items: { type: 'string' } },
          passwordIncluded: { type: 'boolean' }, passwordConfigured: { type: 'boolean' },
          credentialsAvailable: { type: 'boolean' },
          substituted: { type: 'array', items: { type: 'string' } },
          missing: { type: 'array', items: { type: 'string' } },
          withheld: { type: 'array', items: { type: 'string' } },
          timeoutMs: { type: 'number' }, updatedAt: { type: 'string' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [
          `配方：${value?.site} / ${value?.action}${value?.readOnly ? '（只读）' : '（**写操作**）'}`,
          `登录页：${value?.url || '（空）'}`,
          '',
          value?.text ?? '',
        ]
        if (value?.expect) lines.push('', `判据：${value.expect}`)
        for (const warning of value?.warnings ?? []) lines.push(`! ${warning}`)
        lines.push('', `（插件不执行配方：请用 browser_* 工具按上面的顺序做；建议每步等待上限 ${value?.timeoutMs ?? 0} ms）`)
        return blocks(lines)
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        return await getRecipe(ctx, deps.dshHome, {
          site: args?.site,
          action: args?.action,
          reveal: args?.reveal !== false,
        })
      } catch (error) {
        throw fail(error, '读取配方')
      }
    },
  })
}

function registerRecipeList(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_recipe_list',
    description: '列出配方：site / action / readOnly / 步骤数 / 判据。可传 site 只看一个站点。'
      + '只读、不联网，**不回任何密码**。',
    parameters: {
      type: 'object',
      properties: { site: { type: 'string', description: '可选：只看这个站点' } },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          count: { type: 'number' }, site: { type: 'string' }, allowWritesInRecipes: { type: 'boolean' },
          recipes: { type: 'array', items: { type: 'object' } }, note: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [`配方 ${value?.count ?? 0} 条${value?.site ? `（站点 ${value.site}）` : ''}`]
        for (const recipe of value?.recipes ?? []) {
          lines.push(`${recipe.site} / ${recipe.action}  ${recipe.readOnly ? '只读' : '写操作'}  ${recipe.stepCount} 步`
            + `${recipe.expect ? `  判据：${clip(recipe.expect, 60)}` : ''}`)
        }
        if (!value?.recipes?.length) lines.push('（还没有配方：用 webvault_recipe_set 存一条）')
        lines.push('', value?.note ?? '')
        return blocks(lines)
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      try {
        return await listRecipes(deps.dshHome, { site: args?.site })
      } catch (error) {
        throw fail(error, '列出配方')
      }
    },
  })
}

function registerRecipeRemove(ctx, deps) {
  return ctx.tools.register({
    name: 'webvault_recipe_remove',
    description: '删掉某站点的一条配方（不碰站点本身，也不碰密码）。**写操作**：需要 confirm=true。',
    parameters: {
      type: 'object',
      properties: {
        site: SITE_FIELD,
        action: ACTION_FIELD,
        confirm: { type: 'boolean', description: '必须为 true，否则直接拒绝' },
      },
      required: ['site', 'action', 'confirm'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          site: { type: 'string' }, action: { type: 'string' }, removed: { type: 'boolean' },
          recipeCount: { type: 'number' },
        },
      },
      render(args, value) {
        return blocks([
          `已删除配方：${value?.site} / ${value?.action}`,
          `该站点还剩 ${value?.recipeCount ?? 0} 条配方`,
        ])
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      try {
        assertConfirmed(args, '删除配方')
        return await removeRecipe(deps.dshHome, { site: args?.site, action: args?.action })
      } catch (error) {
        throw fail(error, '删除配方')
      }
    },
  })
}

/**
 * Register the four recipe tools.
 * @param {object} ctx cordis host context
 * @param {{ dshHome: string, config?: object }} deps
 * @returns {Array<() => void>} one disposer per successful registration
 */
export function registerRecipeTools(ctx, deps) {
  const disposers = []
  for (const register of [registerRecipeSet, registerRecipeGet, registerRecipeList, registerRecipeRemove]) {
    const dispose = register(ctx, deps)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  return disposers
}
