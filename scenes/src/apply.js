/**
 * 把一份场景配置"落到实处"：按目标场景启用/停用 bundle。
 *
 * 走的全是宿主现成的 `pluginManager.setBundleEnabled`（与插件管理器、启动加载开关同一条路）：
 *   - 启用 = 放进 profile 的 `dsh.profile.bundles` 并当场挂载；
 *   - 停用 = 移出清单并当场卸载（工具注销、定时器随 disposer 停掉）。
 * 本函数不写 config；调用方负责把 active 落盘。
 */
import { desiredFor } from './store.js'

export async function applyScene(manager, rows, config, sceneId) {
  const desired = desiredFor(sceneId, config)
  if (!desired) throw new Error(`场景不存在：${sceneId}`)
  const result = { active: sceneId, enabled: [], disabled: [], warnings: [], failed: [] }
  if (!manager?.setBundleEnabled) throw new Error('pluginManager 不可用')

  // 先开要用的、再关不用的：避免先关掉某个被依赖的插件再开依赖者。
  const steps = [
    ...desired.enable.map((name) => ({ name, on: true })),
    ...desired.disable.map((name) => ({ name, on: false })),
  ]
  for (const { name, on } of steps) {
    const row = rows.find((item) => item?.name === name)
    if (!row) continue // 没装这个插件：跳过
    if (row.enabled === true === on) continue
    let change
    try {
      change = await manager.setBundleEnabled(name, on)
    } catch (error) {
      result.failed.push({ name, action: on ? 'enable' : 'disable', error: String(error?.message ?? error) })
      continue
    }
    if (change?.error) {
      result.failed.push({ name, action: on ? 'enable' : 'disable', error: change.error.message ?? String(change.error) })
      continue
    }
    if (change?.changed === false) continue
    result[on ? 'enabled' : 'disabled'].push(name)
    const application = change?.application ?? null
    if (application && application !== 'applied') {
      if (application === 'failed') result.failed.push({ name, action: on ? 'enable' : 'disable', error: '宿主应用失败' })
      else result.warnings.push(`${name}：${application}`)
    }
  }
  result.ok = result.failed.length === 0
  return result
}
