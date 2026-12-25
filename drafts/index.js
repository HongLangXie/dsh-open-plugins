/**
 * drafts — 宿主半边入口。
 *
 * 这个插件没有宿主行为：草稿本来就在浏览器的 `localStorage` 里，会话列表也在
 * 客户端 store 里，所以全部逻辑都在 `client.js`（`conversation.composer.dock` 那一行横条）。
 * 宿主半边只为留一个稳定的 bundle 入口（`cordis.patch.yml` 的 insert 指向本包）。
 */

export function apply() {}
