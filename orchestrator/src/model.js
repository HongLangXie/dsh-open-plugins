// 编排插件（orchestrator）的纯函数层。
// 这里只做入参到出参的换算：不碰宿主服务、不做 IO，
// tools.js 与命令层都复用这些函数，直接单测即可。
import { randomUUID } from 'node:crypto';

/** 展示用短 id：超过 14 个字符就截断。 */
const SHORT_ID_MAX = 14;
/** 截断后保留的字符数（末尾补一个省略号）。 */
const SHORT_ID_HEAD = 10;
/** 候选列表最多给几条，免得把命令回显撑爆。 */
const MAX_CANDIDATES = 5;

/**
 * 把一段用户输入包装成标准用户消息。
 * 去空白后为空说明根本没有内容，直接抛错，而不是发一条空消息出去。
 */
export function buildUserMessage(text) {
  const value = String(text ?? '').trim();
  if (!value) {
    throw new Error('消息文本不能为空');
  }
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: value }],
    source: { kind: 'user' },
  };
}

/** 会话 id 太长不好看，这里给出简短展示形式（只保证好读，不保证唯一）。 */
export function shortId(id) {
  const value = String(id ?? '');
  if (value.length > SHORT_ID_MAX) {
    return `${value.slice(0, SHORT_ID_HEAD)}…`;
  }
  return value;
}

/**
 * 把路径整理成统一的可比较形式：
 * 去首尾空白 → 反斜杠统一成 / → 去掉尾部 / → 转小写。
 */
export function normalizePath(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return text
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** 字符串字段取值：缺省一律给 null，绝不把 undefined 漏给下游。 */
function readText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return null;
  return String(value);
}

/** 把宿主给出的会话行压成工具层关心的五个字段。 */
export function normalizeSessionRow(row) {
  return {
    sessionId: readText(row?.sessionId),
    title: readText(row?.projections?.values?.title),
    workspacePath: readText(row?.cwd),
    running: row?.running === true,
    origin: readText(row?.origin),
  };
}

/** 候选摘要：只暴露三个标识字段，缺省 null。 */
function toCandidate(workspace) {
  return {
    workspaceId: workspace?.workspaceId ?? null,
    title: workspace?.title ?? null,
    path: workspace?.path ?? null,
  };
}

/** 候选最多 5 条。 */
function takeCandidates(list) {
  return list.slice(0, MAX_CANDIDATES).map(toCandidate);
}

/**
 * 在全部工作区里找用户指定的那一个。
 *
 * 匹配从强到弱依次尝试，命中恰好一条就返回原对象；规则 3（路径后缀）与
 * 规则 5（标题包含）天然容易撞多条，所以命中多值时返回 ambiguous，
 * 让上层把候选项摆给用户选，而不是替用户猜。
 */
export function matchWorkspace(items, query) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query ?? '').trim();
  if (!q) {
    return { ok: false, reason: 'not-found', candidates: [] };
  }

  const qPath = normalizePath(q);

  const stages = [
    // 1. workspaceId 全等
    (workspace) => String(workspace?.workspaceId) === q,
    // 2. 路径规范化后全等
    (workspace) => qPath !== '' && normalizePath(workspace?.path) === qPath,
    // 3. 路径后缀匹配（查询太短时不参与，避免几个字母命中一堆）
    (workspace) => qPath.length >= 3 && normalizePath(workspace?.path).endsWith(qPath),
    // 4. 标题全等
    (workspace) => String(workspace?.title ?? '').trim() === q,
    // 5. 标题包含
    (workspace) => String(workspace?.title ?? '').includes(q),
  ];

  for (const match of stages) {
    const hit = list.filter(match);
    if (hit.length === 1) {
      return { ok: true, workspace: hit[0] };
    }
    if (hit.length > 1) {
      // 1/2/4 理论上不会撞车；真撞了也按“有歧义”处理，绝不替用户挑。
      return { ok: false, reason: 'ambiguous', candidates: takeCandidates(hit) };
    }
  }

  return { ok: false, reason: 'not-found', candidates: takeCandidates(list) };
}

/** 判断一份会话是不是子智能体：子会话不该出现在“可投递”列表里。 */
export function isSubagentSession(session) {
  if (!session) return false;
  const header = session.header;
  if (header?.origin === 'subagent') return true;
  return typeof header?.delegationDepth === 'number' && header.delegationDepth > 0;
}

/** 投递前的准入判定：目标正在跑且没要求排队，就不让再往里塞消息。 */
export function sendMode({ running, queue } = {}) {
  if (running === true && queue !== true) {
    return { allowed: false, code: 'target-running' };
  }
  return { allowed: true };
}
