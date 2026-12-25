#!/usr/bin/env node
/**
 * 往「通知」插件（dsh-plugin-notify）投递一条通知。
 *
 * 用法：
 *   node tools/notify.mjs --title "标题" [--text "正文"] [--source "定时任务"]
 *        [--session <会话id>] [--workspace <工作区路径>] [--id <id>]
 *   node tools/notify.mjs --json '{"title":"...","text":"..."}'
 *
 * 落盘位置：<DSH_HOME>/notify/inbox.jsonl（默认 DSH_HOME=~/.dsh）。
 * 只追加一行 JSON；插件监听到文件变化后入库，界面实时出现红点/弹窗/闪烁/提示音。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

function usage() {
  console.log('用法：node tools/notify.mjs --title "标题" [--text "正文"] [--source "定时任务"] [--session <会话id>] [--workspace <工作区路径>] [--id <id>]')
  console.log('      node tools/notify.mjs --json \'{"title":"...","text":"..."}\'')
  console.log('  --source <name>     来源名称（默认「定时任务」）')
  console.log('  --session <id>      来源会话 id（可选；界面会显示「跳转到会话」）')
  console.log('  --workspace <path>  来源工作区路径（可选；「新建会话处理」会建在这个工作区）')
  console.log('  --json <json>       直接给一条完整记录（其余参数覆盖它）')
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { out.help = true; continue }
    if (!arg.startsWith('--')) throw new Error(`不认识的参数：${arg}`)
    const eq = arg.indexOf('=')
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2)
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i]
    if (value === undefined) throw new Error(`--${key} 缺少值`)
    if (!['json', 'title', 'text', 'source', 'session', 'workspace', 'id'].includes(key)) throw new Error(`不认识的参数：--${key}`)
    out[key] = value
  }
  return out
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { usage(); return }

  let record = {}
  if (args.json !== undefined) {
    let parsed
    try { parsed = JSON.parse(args.json) } catch { throw new Error('--json 不是合法 JSON') }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('--json 必须是一个对象')
    record = { ...parsed }
  }

  const fields = ['title', 'text', 'source', 'sessionId', 'workspacePath', 'id']
  for (const field of fields) {
    if (args[field] !== undefined) record[field] = args[field]
  }
  if (args.session !== undefined) record.sessionId = args.session
  if (args.workspace !== undefined) record.workspacePath = args.workspace
  if (record.title === undefined && record.text === undefined) throw new Error('至少给 --title 或 --text 之一')
  if (record.source === undefined) record.source = '定时任务'

  record.id = record.id ?? `n-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
  record.time = record.time ?? new Date().toISOString()
  if (typeof record.id !== 'string' || record.id === '') throw new Error('id 必须是非空字符串')

  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dir = path.join(home, 'notify')
  mkdirSync(dir, { recursive: true })
  appendFileSync(path.join(dir, 'inbox.jsonl'), `${JSON.stringify(record)}\n`, 'utf8')
  console.log(JSON.stringify(record))
}

try {
  main()
} catch (error) {
  console.error(`notify: ${error.message}`)
  process.exit(1)
}
