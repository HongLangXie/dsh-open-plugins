/**
 * notify — 宿主半边入口（HMR 触达）。
 *
 * 「通知」：站内消息收件箱 + 未读红点 + 弹窗/任务栏闪烁/提示音 + 会话跳转/新建会话处理。
 * 数据在 <DSH_HOME>/notify/：notifications.json（历史）、settings.json（保留期/提示音等）、
 * inbox.jsonl（外部投递队列，定时任务/脚本追加一行 JSON 即可）。
 *
 * 工具：notify_send（agent 发通知，自动带调用方会话与工作区）。
 * 路由：/api/notify/*（state / events SSE / read / clear / settings / dismiss / send / sound）。
 */
import { homedir } from 'node:os'
import path from 'node:path'
import { createStore } from './src/store.js'
import { createEvents, createRoutes } from './src/routes.js'
import { createFlasher } from './src/flash.js'
import { createInboxWatcher } from './src/inbox.js'
import { registerNotifyTool } from './src/tool.js'

export const name = 'notify'

/** 工具是硬依赖；connection 是软依赖（没有 Web 界面的宿主里工具与存储照常工作）。 */
export const inject = ['tools']

export const VERSION = '0.1.0'

export function apply(ctx, config = {}) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('notify') : { info() {}, warn() {} }
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const dir = path.join(home, 'notify')
  const store = createStore({ dir, logger })
  store.load()

  const events = createEvents()
  const flash = createFlasher({ logger })

  const notify = (record) => {
    const { item, added } = store.add(record)
    if (added && item !== null) {
      events.emit({ type: 'new', item })
      if (store.getSettings().flashEnabled) flash.start()
    }
    return { item, added }
  }

  const connection = ctx.get('connection')
  if (connection?.fetch?.register) {
    for (const route of createRoutes({ store, events, flash, notify, logger })) {
      ctx.effect(() => connection.fetch.register(route), `notify: route ${route.path}`)
    }
  } else {
    logger.warn?.('宿主没有 connection.fetch，通知界面不可用（工具与存储仍可用）')
  }

  ctx.effect(() => registerNotifyTool(ctx, { store, notify, logger }), 'notify: tool')

  const watcher = createInboxWatcher({ inboxPath: store.inboxPath, onRecord: (record) => notify(record), logger })
  ctx.effect(() => {
    watcher.start()
    return () => watcher.stop()
  }, 'notify: inbox')

  ctx.effect(() => {
    const timer = setInterval(() => {
      try { store.pruneNow() } catch (error) { logger.warn?.(`notify: 清理过期通知失败：${error.message}`) }
    }, 3_600_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'notify: prune')

  ctx.effect(() => () => flash.dispose(), 'notify: flash')

  logger.info?.(`notify: 已就绪（${dir}）`)
}
