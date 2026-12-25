/**
 * Local, self-contained viewer for the note index.
 *
 * The requirement was "see it locally": so this page is a **two-pane viewer** — the tree on the
 * left, the note's text on the right, read from data embedded in the file. Nothing has to be
 * fetched, nothing jumps to Feishu. A note still offers two optional jumps: the local `.md` copy
 * (editable in any editor) and the Feishu original (the source of truth).
 *
 * Constraints: single file, no external assets, light/dark via `prefers-color-scheme`, and every
 * title escaped (the text can contain `<`, `>` and quotes).
 */
import { notebookTree } from './index-docs.js'
import { updatedMsOf } from './index-query.js'
import { relativeNotePath } from './local-notes.js'

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch])
}

function pad(value) {
  return (value < 10 ? '0' : '') + value
}

function stampText(ms) {
  if (!ms) return '—'
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Feishu doc URL for a token; empty when the tenant domain is unknown. */
export function docUrl(domain, token) {
  const host = String(domain ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  if (!host || !token) return ''
  return `https://${host}/docx/${encodeURIComponent(token)}`
}

function countUnder(tree, token) {
  let total = (tree.notesOf.get(token) ?? []).length
  for (const child of tree.children.get(token) ?? []) total += countUnder(tree, child.token)
  return total
}

/**
 * @param {{
 *   generatedAt?: number, domain?: string, dirty?: boolean, notebooks?: object[], notes?: object[],
 *   bodies?: Map<string, string>,
 * }} index  `bodies` keys are `领域 / 分类 / 标题`; when present the page embeds note text.
 */
export function renderIndexHtml(index) {
  const tree = notebookTree(index)
  const notes = tree.notes
  const notebooks = tree.notebooks
  const domain = String(index?.domain ?? '')
  const bodies = index?.bodies instanceof Map ? index.bodies : new Map()
  const stamp = stampText(Number(index?.generatedAt) || 0)

  // 每篇笔记的展示数据：路径、时间、本地文件、云端链接、（可选）正文
  const payload = notes.map((note, at) => {
    const segments = String(note.notebookPath ?? '').split(' / ').filter(Boolean)
    const key = [...segments, note.title].join(' / ')
    const rel = relativeNotePath(segments, note.title || '无标题')
    const body = bodies.get(rel) ?? ''
    return {
      i: at,
      t: note.title || '（无标题）',
      p: note.notebookPath || '',
      u: stampText(updatedMsOf(note)),
      id: note.id,
      f: rel,
      b: body,
    }
  })

  const linkFor = (note) => {
    const segments = String(note.notebookPath ?? '').split(' / ').filter(Boolean)
    return relativeNotePath(segments, note.title || '无标题')
  }
  const titleId = new Map(notes.map((note, at) => [note, at]))

  const renderLevel = (token, pathText) => {
    const parts = []
    for (const folder of tree.children.get(token) ?? []) {
      const own = (tree.notesOf.get(folder.token) ?? []).length
      const all = countUnder(tree, folder.token)
      const where = pathText ? `${pathText} / ${folder.name}` : folder.name
      const badge = own === all ? `${all}` : `本级 ${own} · 共 ${all}`
      parts.push(`<li class="folder" data-text="${esc(where)}">
<details open>
<summary><span class="name">${esc(folder.name)}</span><span class="count">${esc(badge)}</span></summary>
<ul>${renderLevel(folder.token, where)}</ul>
</details></li>`)
    }
    for (const note of tree.notesOf.get(token) ?? []) {
      const at = titleId.get(note)
      const file = esc('../notes/' + linkFor(note))
      parts.push(`<li class="note" data-i="${at}" data-text="${esc((note.title || '') + ' ' + (note.notebookPath || ''))}">
<button type="button" class="pick" data-i="${at}">${esc(note.title || '（无标题）')}</button>
<a class="mini" href="${file}" title="打开本地 .md">md</a></li>`)
    }
    return parts.join('\n')
  }

  const recent = [...notes]
    .sort((left, right) => (updatedMsOf(right) ?? 0) - (updatedMsOf(left) ?? 0))
    .slice(0, 12)
    .map((note) => `<tr><td class="mono">${esc(stampText(updatedMsOf(note)))}</td>`
      + `<td><button type="button" class="pick link" data-i="${titleId.get(note)}">${esc(note.title || '（无标题）')}</button></td>`
      + `<td class="dim">${esc(note.notebookPath || '根目录')}</td></tr>`)

  const embedded = JSON.stringify(payload).replace(/</g, '\\u003c')

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>飞书笔记索引</title>
<style>
:root { color-scheme: light dark; --bg:#fbfbfd; --fg:#1c1c1e; --dim:#6b6b72; --line:#e3e3e8; --card:#fff; --acc:#4d6bfe; --hover:#eef1ff; --code:#f4f4f7; }
@media (prefers-color-scheme: dark) { :root { --bg:#16161a; --fg:#e8e8ea; --dim:#9a9aa3; --line:#2c2c33; --card:#1d1d22; --acc:#8ea2ff; --hover:#24242c; --code:#22222a; } }
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { display: flex; background: var(--bg); color: var(--fg); font: 14px/1.65 -apple-system, "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
aside { width: 380px; min-width: 260px; max-width: 46vw; display: flex; flex-direction: column; border-right: 1px solid var(--line); overflow: hidden; }
.head { padding: 14px 14px 8px; }
h1 { font-size: 15px; margin: 0 0 3px; }
.sub { color: var(--dim); font-size: 11.5px; }
input[type=search] { width: 100%; padding: 7px 10px; border-radius: 8px; font-size: 13px; margin: 8px 0 6px;
  border: 1px solid var(--line); background: var(--card); color: inherit; outline: none; }
input[type=search]:focus { border-color: var(--acc); }
.tree { flex: 1; overflow: auto; padding: 0 8px 20px; }
ul { list-style: none; margin: 0; padding-left: 12px; }
li { margin: 1px 0; }
details > summary { cursor: pointer; padding: 2px 4px; border-radius: 6px; display: flex; gap: 8px; align-items: baseline; }
details > summary:hover { background: var(--hover); }
.name { font-weight: 600; }
.count { color: var(--dim); font-size: 11px; }
.note { display: flex; gap: 6px; align-items: baseline; padding: 1px 4px; border-radius: 6px; }
.note:hover { background: var(--hover); }
.note.active { background: var(--hover); }
.pick { flex: 1; text-align: left; background: none; border: 0; padding: 0; font: inherit; color: inherit; cursor: pointer; }
.pick.link { color: var(--acc); }
.mini { color: var(--dim); font-size: 10.5px; text-decoration: none; border: 1px solid var(--line); border-radius: 5px; padding: 0 4px; }
.mini:hover { color: var(--acc); border-color: var(--acc); }
main { flex: 1; overflow: auto; padding: 18px 26px 60px; }
.empty { color: var(--dim); }
.doc h2 { font-size: 18px; margin: 0 0 6px; }
.doc .meta { color: var(--dim); font-size: 12px; margin-bottom: 14px; display: flex; gap: 12px; flex-wrap: wrap; align-items: center; }
.doc a { color: var(--acc); }
.md h1, .md h2, .md h3, .md h4 { margin: 18px 0 6px; line-height: 1.35; }
.md h1 { font-size: 20px; } .md h2 { font-size: 17px; } .md h3 { font-size: 15px; } .md h4 { font-size: 14px; }
.md p { margin: 6px 0; } .md ul, .md ol { padding-left: 22px; margin: 6px 0; }
.md li { list-style: disc; margin: 2px 0; } .md ol li { list-style: decimal; }
.md blockquote { margin: 8px 0; padding: 4px 12px; border-left: 3px solid var(--line); color: var(--dim); }
.md code { background: var(--code); padding: 1px 5px; border-radius: 4px; font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; }
.md pre { background: var(--code); padding: 10px 12px; border-radius: 8px; overflow: auto; }
.md pre code { background: none; padding: 0; }
.md hr { border: 0; border-top: 1px solid var(--line); margin: 16px 0; }
.md table { border-collapse: collapse; margin: 8px 0; } .md td, .md th { border: 1px solid var(--line); padding: 3px 8px; }
table.list { border-collapse: collapse; width: 100%; font-size: 13px; }
table.list th, table.list td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--line); }
table.list th { color: var(--dim); font-weight: 600; font-size: 12px; }
.mono { font-variant-numeric: tabular-nums; color: var(--dim); white-space: nowrap; }
.dim { color: var(--dim); }
.hidden { display: none !important; }
</style>
</head>
<body>
<aside>
  <div class="head">
    <h1>飞书笔记</h1>
    <div class="sub">${esc(stamp)} · ${notebooks.length} 个笔记本 · ${notes.length} 篇${index?.dirty ? ' · <b>已过期</b>' : ''}</div>
    <input id="q" type="search" placeholder="搜索标题 / 笔记本（按 / 聚焦）" autofocus>
    <div class="sub" id="stat"></div>
  </div>
  <div class="tree"><ul id="tree">
${renderLevel('', '') || '<li class="dim">（还没有笔记本）</li>'}
  </ul></div>
</aside>
<main id="pane"><div class="empty">左边选一篇笔记，内容会显示在这里（本地，不联网）。</div></main>
<script id="data" type="application/json">${embedded}</script>
<script>
(function () {
  var NOTES = JSON.parse(document.getElementById('data').textContent)
  var pane = document.getElementById('pane')
  var input = document.getElementById('q')
  var stat = document.getElementById('stat')
  var tree = document.getElementById('tree')
  var items = [].slice.call(tree.querySelectorAll('li.note'))

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]
    })
  }
  // 极简 Markdown：标题/列表/引用/代码块/行内代码/粗体/链接，够看笔记正文，不外链任何库
  function miniMarkdown(text, base) {
    var lines = String(text || '').replace(/\\r\\n/g, '\\n').split('\\n')
    var out = []
    var inCode = false
    var listOpen = false
    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i]
      if (/^\`\`\`/.test(line)) {
        if (listOpen) { out.push('</ul>'); listOpen = false }
        out.push(inCode ? '</code></pre>' : '<pre><code>')
        inCode = !inCode
        continue
      }
      if (inCode) { out.push(escapeHtml(line)); continue }
      var inline = escapeHtml(line)
        .replace(/\`([^\`]+)\`/g, '<code>$1</code>')
        .replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>')
        .replace(/\\[([^\\]]+)\\]\\((https?:[^)]+)\\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
      var heading = /^(#{1,4})\\s+(.*)$/.exec(line)
      if (heading) {
        if (listOpen) { out.push('</ul>'); listOpen = false }
        var level = heading[1].length
        out.push('<h' + level + '>' + escapeHtml(heading[2]) + '</h' + level + '>')
        continue
      }
      var image = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(String(line).trim())
      if (image) {
        if (listOpen) { out.push('</ul>'); listOpen = false }
        var src = String(image[2]).indexOf('http') === 0 ? image[2] : String(base || '') + '/' + String(image[2]).replace(/^\.\//, '')
        out.push('<p><img alt="' + escapeHtml(image[1]) + '" src="' + escapeHtml(src) + '" loading="lazy" style="max-width:100%;border-radius:8px;background:#fff"></p>')
        continue
      }
      if (/^\\s*[-*+]\\s+/.test(line)) {
        if (!listOpen) { out.push('<ul>'); listOpen = true }
        out.push('<li>' + inline.replace(/^\\s*[-*+]\\s+/, '') + '</li>')
        continue
      }
      if (listOpen) { out.push('</ul>'); listOpen = false }
      if (/^\\s*>/.test(line)) { out.push('<blockquote>' + inline.replace(/^\\s*>\\s?/, '') + '</blockquote>'); continue }
      if (/^\\s*(---|\\*\\*\\*)\\s*$/.test(line)) { out.push('<hr>'); continue }
      if (!line.trim()) continue
      out.push('<p>' + inline + '</p>')
    }
    if (listOpen) out.push('</ul>')
    if (inCode) out.push('</code></pre>')
    return out.join('\\n')
  }

  function show(index) {
    var note = NOTES[index]
    if (!note) return
    items.forEach(function (item) { item.classList.toggle('active', Number(item.getAttribute('data-i')) === index) })
    var cloud = note.id ? 'https://' + '${esc(domain)}' + '/docx/' + encodeURIComponent(note.id) : ''
    var links = ['<a href="../notes/' + note.f + '" target="_blank">打开本地 .md</a>']
    if ('${esc(domain)}' && cloud) links.push('<a href="' + cloud + '" target="_blank" rel="noreferrer">在飞书打开</a>')
    pane.innerHTML = '<div class="doc"><h2>' + escapeHtml(note.t) + '</h2>'
      + '<div class="meta"><span>' + escapeHtml(note.p || '根目录') + '</span><span>' + escapeHtml(note.u) + '</span>'
      + '<span>' + (note.b ? note.b.length + ' 字' : '（本地没有正文）') + '</span>' + links.join(' · ') + '</div>'
      + '<div class="md">' + (note.b ? miniMarkdown(note.b, '../notes/' + String(note.f || '').replace(/[^/]*$/, '')) : '<div class="empty">这篇只有云端正文；点「在飞书打开」查看。</div>') + '</div></div>'
    pane.scrollTop = 0
    location.hash = 'n' + index
  }

  function apply() {
    var needle = input.value.trim().toLowerCase()
    var shown = 0
    items.forEach(function (item) {
      var hit = !needle || (item.getAttribute('data-text') || '').toLowerCase().indexOf(needle) >= 0
      item.classList.toggle('hidden', !hit)
      if (hit) shown += 1
    })
    items.forEach(function (item) {
      if (item.classList.contains('hidden')) return
      var node = item.parentNode
      while (node && node !== tree) {
        if (node.tagName === 'DETAILS') node.open = true
        node = node.parentNode
      }
    })
    stat.textContent = needle ? ('命中 ' + shown + ' / ' + items.length + ' 篇') : ('共 ' + items.length + ' 篇')
  }

  tree.addEventListener('click', function (event) {
    var button = event.target.closest('.pick')
    if (!button) return
    show(Number(button.getAttribute('data-i')))
  })
  input.addEventListener('input', apply)
  document.addEventListener('keydown', function (event) {
    if (event.key === '/' && document.activeElement !== input) { event.preventDefault(); input.focus() }
  })

  apply()
  var initial = Number((location.hash || '').replace('#n', ''))
  if (!isNaN(initial) && NOTES[initial]) show(initial)
  else if (NOTES.length) show(0)
})()
</script>
</body>
</html>
`
}
