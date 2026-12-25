/**
 * The index document, organised **by real structure** rather than by my own taste.
 *
 * What the reference said about code applies here too, because a notebook tree is a directory
 * tree: an index **only describes its own level** — what sub-notebooks exist here and what notes
 * live here — and you descend level by level. So this document has:
 *
 *   1. 约定（这层只描述自己）
 *   2. 目录结构（与飞书一致的真实层级，带每层篇数）
 *   3. 各层明细（每个笔记本一节：子笔记本 + 本层笔记）
 *   4. 最近变动 / 5. 主题 / 6. 需要留意   ← 文档特有的查找维度
 */
import { qualityIssues, topicIndex, updatedMsOf } from './index-query.js'

/** Local `YYYY-MM-DD HH:mm` — this document is read by a human in this time zone. */
export function localStamp(ms) {
  const date = new Date(ms)
  const pad = (value) => (value < 10 ? '0' : '') + value
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
    + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

function stampOf(note) {
  const at = updatedMsOf(note)
  return at === null ? '—' : localStamp(at)
}

function byTitle(left, right) {
  return String(left.title ?? '').localeCompare(String(right.title ?? ''))
}

/**
 * Build the parent→children map from the notebooks' `parentToken`, tolerant of a missing parent
 * (an orphan is shown at the root instead of disappearing from the index).
 */
export function notebookTree(index) {
  const notebooks = Array.isArray(index?.notebooks) ? index.notebooks : []
  const notes = Array.isArray(index?.notes) ? index.notes : []
  const known = new Set(notebooks.map((item) => item.token))
  const children = new Map()
  const notesOf = new Map()
  for (const item of notebooks) {
    const parent = item.parentToken && known.has(item.parentToken) ? item.parentToken : ''
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(item)
  }
  for (const note of notes) {
    const parent = known.has(note.notebookToken) ? note.notebookToken : ''
    if (!notesOf.has(parent)) notesOf.set(parent, [])
    notesOf.get(parent).push(note)
  }
  for (const list of children.values()) list.sort((left, right) => String(left.name).localeCompare(String(right.name)))
  for (const list of notesOf.values()) list.sort(byTitle)
  return { children, notesOf, notebooks, notes }
}

/** Total notes under a notebook, including its descendants. */
function countUnder(tree, token) {
  let total = (tree.notesOf.get(token) ?? []).length
  for (const child of tree.children.get(token) ?? []) total += countUnder(tree, child.token)
  return total
}

/**
 * @param {{ generatedAt?: number, dirty?: boolean, notebooks?: object[], notes?: object[] }} index
 */
export function renderIndexDoc(index) {
  const tree = notebookTree(index)
  const { notebooks, notes } = tree
  const known = notes.map((note) => Number(note.chars) || 0).filter((value) => value > 0)
  const totalChars = known.reduce((sum, value) => sum + value, 0)
  const stamp = index?.generatedAt ? localStamp(index.generatedAt) : '（从未重建）'

  // 二、目录结构：真实层级，每层标"本级篇数 / 含子级合计"
  const treeLines = ['飞书（我的空间）']
  const walk = function (token, prefix) {
    const folders = tree.children.get(token) ?? []
    const rows = folders.map((folder) => ({ kind: 'folder', folder }))
    for (const note of tree.notesOf.get(token) ?? []) rows.push({ kind: 'note', note })
    rows.forEach((row, position) => {
      const lastRow = position === rows.length - 1
      if (row.kind === 'note') {
        treeLines.push(`${prefix}${lastRow ? '└── ' : '├── '}${row.note.title || '（无标题）'}`)
        return
      }
      const own = (tree.notesOf.get(row.folder.token) ?? []).length
      const all = countUnder(tree, row.folder.token)
      const badge = own === all ? `${all} 篇` : `本级 ${own} 篇 / 含子级 ${all} 篇`
      treeLines.push(`${prefix}${lastRow ? '└── ' : '├── '}${row.folder.name}/  (${badge})`)
      walk(row.folder.token, prefix + (lastRow ? '    ' : '│   '))
    })
  }
  walk('', '')
  if (treeLines.length === 1) treeLines.push('└── （还没有笔记本）')

  // 三、各层明细：一个笔记本一节，只写"本级有什么"
  const detailLines = []
  const detail = function (token, pathText) {
    for (const folder of tree.children.get(token) ?? []) {
      const own = tree.notesOf.get(folder.token) ?? []
      const subs = tree.children.get(folder.token) ?? []
      const where = pathText ? `${pathText} / ${folder.name}` : folder.name
      const head = `### ${where}/（本级 ${own.length} 篇${subs.length ? ` · 子笔记本 ${subs.length} 个` : ''}）`
      const body = []
      if (subs.length) body.push(`- 子笔记本：${subs.map((item) => item.name).join('、')}`)
      for (const note of own) {
        body.push(`- ${note.title || '（无标题）'} · ${stampOf(note)} · \`${note.id}\``)
      }
      if (!body.length) body.push('- （空：本级没有笔记，也没有子笔记本）')
      detailLines.push(`${head}\n\n${body.join('\n')}`)
      detail(folder.token, where)
    }
  }
  detail('', '')
  if (!detailLines.length) detailLines.push('（还没有笔记本）')

  // 四、最近变动
  const recent = [...notes]
    .sort((left, right) => (updatedMsOf(right) ?? 0) - (updatedMsOf(left) ?? 0))
    .slice(0, 15)
    .map((note) => `| ${stampOf(note)} | ${note.title || '（无标题）'} | ${note.notebookPath || '根目录'} | \`${note.id}\` |`)

  // 五、主题
  const topicRows = topicIndex(index, { limit: 20, minNotes: 2 })
    .map((entry) => `| ${entry.word} | ${entry.count} | ${entry.samples.slice(0, 2).join('、')} |`)

  // 六、需要留意
  const issues = qualityIssues(index)
  const warnings = []
  for (const item of issues.duplicates) {
    warnings.push(`- **同名 ${item.count} 篇**：${item.title} → ${item.ids.map((id) => `\`${id}\``).join(' / ')}（考虑 \`feishu_merge_docs\`）`)
  }
  if (issues.untitled.length) warnings.push(`- **无标题**：${issues.untitled.length} 篇，先补标题再谈索引`)
  for (const item of issues.huge) warnings.push(`- **超长**：${item.title}（${item.chars} 字），考虑拆成多篇`)

  return [
    '# 飞书笔记索引',
    '',
    `> 生成时间 ${stamp} · 笔记本 ${notebooks.length} 个 · 笔记 ${notes.length} 篇`
      + `${known.length ? ` · 已知篇幅合计 ${totalChars} 字（${known.length} 篇有记录）` : ''}`
      + `${index?.dirty ? ' · **已过期（请 feishu_reindex）**' : ''}`,
    '> 笔记本就是目录：索引**只描述每一级自己有什么**，找东西就逐级下行。',
    '> 本文件只描述飞书里**有什么**：不抄正文、不改笔记；增删改之后重建一次即可。',
    '',
    '## 一、索引约定（与飞书层级一致）',
    '',
    '1. **只描述本级**：每个笔记本一节，写它下面有哪些**子笔记本**、哪些**笔记**；不把子级的内容抄上来。',
    '2. **逐级下行**：先看第二节的层级树定位笔记本，再看第三节该笔记本那一节。',
    '3. **索引到笔记本为止**：一篇笔记只在它所在笔记本那一节出现一次。',
    '4. **层级由笔记本表达**：类别多了就建子笔记本（如 `工作 / 项目问题`），不要靠标题前缀硬凑。',
    '5. **维护时机**：建/删/移/改标题后调 `feishu_reindex`；写入类操作会自动标脏，`feishu_locate` 也会重建。',
    '6. **只描述、不改写**：索引不复制正文，也不因为索引去改笔记。',
    '7. **细化按热度**：本层笔记多时列到"更新时间 + token"，少时只列标题与 token。',
    '8. **不自动处理问题**：同名、无标题、超长只列在第六节，由 agent 判断怎么处理。',
    '',
    '## 二、目录结构',
    '',
    '```text',
    ...treeLines,
    '```',
    '',
    '## 三、各层明细',
    '',
    detailLines.join('\n\n'),
    '',
    '## 四、最近变动（最多 15 篇）',
    '',
    '| 更新 | 标题 | 笔记本 | token |',
    '| :--- | :--- | :--- | :--- |',
    ...(recent.length ? recent : ['| — | （还没有笔记） | — | — |']),
    '',
    '## 五、主题（标题关键词 → 篇数）',
    '',
    ...(topicRows.length ? ['| 关键词 | 篇数 | 例 |', '| :--- | ---: | :--- |', ...topicRows] : ['（还没有足够重复的主题词）']),
    '',
    '## 六、需要留意',
    '',
    ...(warnings.length ? warnings : ['- 没有发现同名/无标题/超长，索引干净。']),
    '',
    '---',
    '',
    '> 这份索引是**派生数据**：飞书是唯一真相，索引丢失或过期只要重建一次，不会丢内容（原始 JSON 见同目录 `feishu-index.json`）。',
    '',
  ].join('\n')
}

/** The constraints the agent follows when it writes into Feishu. */
export function renderRulesDoc() {
  return [
    '# 飞书笔记的写作与整理规则（agent 自查）',
    '',
    '## 一、命名与层级',
    '',
    '| 对象 | 命名 | 例子 |',
    '| :--- | :--- | :--- |',
    '| 顶层笔记本 | 领域 | `工作` / `技术` / `学习` |',
    '| 子笔记本 | 类别或事项 | `工作 / 项目问题`、`技术 / 嵌入式 MCU` |',
    '| 笔记标题 | 一件事 + 时间/类别 | `2026 蓝牙配对异常排查` |',
    '',
    '1. **层级由笔记本表达**：类别多了就建子笔记本，不用标题前缀硬凑；',
    '2. 一篇笔记只讲一件事，标题就是这件事的名字；',
    '3. 迁移/整理的笔记保留 `原分类`，它通常就是对的位置。',
    '',
    '## 二、结构约定',
    '',
    '1. 顶层只放领域笔记本，笔记不要散在根目录；',
    '2. 新类别先 `feishu_create_folder` 建子笔记本，再用 `feishu_move_doc` 归位；',
    '3. 同名笔记**合并**：`feishu_merge_docs`（先写入成功再删源）；',
    '4. 跨笔记引用写 `见《标题》`，不复制整段。',
    '',
    '## 三、写入约定',
    '',
    '| 要做的事 | 用哪个 |',
    '| :--- | :--- |',
    '| 让文档变成眼前这一份（覆盖） | `feishu_replace_doc`（面板「保存」同语义，覆盖前留旧版快照） |',
    '| 追加留痕 | `feishu_append_text` |',
    '| 移动 / 归类 | `feishu_move_doc` |',
    '| 建笔记本（子笔记本同理） | `feishu_create_folder` |',
    '| 找笔记 | 先 `feishu_locate`（可带 notebook / sinceDays），没命中再 `feishu_search` |',
    '',
    '## 四、安全约定',
    '',
    '1. **账号密码不写进笔记**：只留在本机 `<DSH_HOME>/feishu/youdao-secrets-*.md`；',
    '2. 删除进回收站但不可撤销——批量删除前先 `feishu_locate` 核对清单；',
    '3. 覆盖会丢历史，靠「旧版快照」兜底（默认 3 份 / 7 天，设置页可改）。',
    '',
  ].join('\n')
}
