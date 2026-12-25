/**
 * One panel service per `dshHome`, shared by the tab and the `feishu_auth` tool.
 *
 * The OAuth callback listener and the in-flight `attempt` live on the service
 * instance. When the tool created its own instance, the tab's `authPoll()` could
 * not see the attempt and the two listeners fought over the same loopback port.
 * Sharing the instance lets a tool-started authorization finish in the tab too.
 */
import { createPanelService } from './panel-service.js'
import { resolveDshHome } from './settings.js'

const sharedServices = new Map()

export function sharedPanelService(options = {}) {
  const key = options.dshHome || resolveDshHome()
  let service = sharedServices.get(key)
  if (!service) {
    service = createPanelService(options)
    sharedServices.set(key, service)
  }
  return service
}
