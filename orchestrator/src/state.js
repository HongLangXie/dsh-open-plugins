// 编排插件的宿主服务访问层。
// 所有能力都从 ctx 上按名字取，拿不到就降级或抛一个带 code 的普通 Error；
// 本文件不 import 任何本地模块——服务句柄全靠注入，单测时塞个假 ctx 就能跑。

/** 统一的“服务缺失”错误：普通 Error，只多带一个 code。 */
function missingService(name) {
  const error = new Error(`宿主服务不可用：${name}`);
  error.code = 'no-service';
  return error;
}

/** 空的工作区快照（每次给新对象，别让调用方互相污染）。 */
function emptyWorkspaces() {
  return { items: [], archivedSessionIds: [] };
}

/**
 * 按名字取宿主服务。
 * ctx 没有 get、get 抛错、或返回空，一律给 null，由调用方决定怎么降级。
 */
export function getService(ctx, name) {
  if (typeof ctx?.get !== 'function') return null;
  try {
    return ctx.get(name) ?? null;
  } catch {
    return null;
  }
}

/** 值可能是 promise 也可能是普通值：统一用回调接住，同步/异步调用方都能用。 */
function continueWith(value, next) {
  if (value && typeof value.then === 'function') {
    return Promise.resolve(value).then(next);
  }
  return next(value);
}

/**
 * 宿主把 signal 当必需品用（内部会 signal.throwIfAborted()）：没传就补一个带超时的。
 * 兼容三种情况：已经是合法 signal 就原样返回；运行时有 AbortSignal.timeout 就用它；
 * 老运行时退回普通 controller 的 signal（永不超时，但至少形状合法）。
 */
export function ensureSignal(signal) {
  if (signal && typeof signal.throwIfAborted === 'function') return signal;
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(15000);
    }
  } catch {
    // 老运行时没有 timeout（或它抛错）：落到下面的普通 controller。
  }
  return new AbortController().signal;
}

/**
 * 读一次工作区列表。
 * workspaceController.follow 推的是“先全量、后增量”的流，
 * 拿到第一帧就够了，取完立刻退出（for await 会顺带关掉流）。
 */
export async function listWorkspaces(ctx, signal) {
  const controller = getService(ctx, 'workspaceController');
  if (!controller || typeof controller.follow !== 'function') {
    throw missingService('workspaceController');
  }

  const stop = ensureSignal(signal);
  const stream = await controller.follow(stop);
  if (!stream) return emptyWorkspaces();

  const iterable =
    typeof stream[Symbol.asyncIterator] === 'function' || typeof stream[Symbol.iterator] === 'function';
  if (!iterable) return emptyWorkspaces();

  for await (const frame of stream) {
    // 兼容两种帧形状：包一层的 { value } 与裸快照。
    const value = frame?.value ?? frame;
    return {
      items: Array.isArray(value?.items) ? value.items : [],
      archivedSessionIds: Array.isArray(value?.archivedSessionIds) ? value.archivedSessionIds : [],
    };
  }

  // 流是空的：按没有工作区处理。
  return emptyWorkspaces();
}

/** 读一次会话列表（只收窄形状，不做过滤）。 */
export async function listSessions(ctx, signal) {
  const controller = getService(ctx, 'sessionController');
  if (!controller || typeof controller.list !== 'function') {
    throw missingService('sessionController');
  }

  const listed = await controller.list({}, ensureSignal(signal));
  if (Array.isArray(listed)) return listed;
  if (Array.isArray(listed?.items)) return listed.items;
  return [];
}

/** 兜底从 agents 注册表里找：可能直接给 agent，也可能包一层 { agent }。 */
function agentFromRegistry(ctx, sessionId) {
  const agents = getService(ctx, 'agents');
  if (!agents || typeof agents.get !== 'function') return null;

  let raw = null;
  try {
    raw = agents.get(sessionId);
  } catch {
    return null;
  }

  return continueWith(raw, (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'object' && value.agent !== null && value.agent !== undefined) {
      return value.agent;
    }
    return value;
  });
}

/**
 * 找一个已经能收消息的 agent：先问 sessionController.resolveAgent，
 * 再查 agents 注册表。都没有给 null，不抛错。
 *
 * 这两步在宿主上可能是同步的、也可能返回 promise，所以用 continueWith
 * 兼容两种形态：同步场景直接返回结果，异步场景返回 promise。
 */
export function resolveAgent(ctx, sessionId) {
  const controller = getService(ctx, 'sessionController');

  let pending = null;
  if (controller && typeof controller.resolveAgent === 'function') {
    try {
      pending = controller.resolveAgent(sessionId);
    } catch {
      pending = null; // 解析失败不致命，继续走注册表兜底
    }
  }

  return continueWith(pending, (result) => {
    const agent = result?.agent ?? null;
    if (agent) return agent;
    return agentFromRegistry(ctx, sessionId);
  });
}

/** retries 归一成非负整数（0 表示不再轮询，直接试 resume）。 */
function attemptCount(retries) {
  const value = Number(retries);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/** 两次重试之间的等待：delayMs 归一成毫秒整数（负数/非法值当 0）。 */
function waitGap(delayMs) {
  const value = Number(delayMs);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/**
 * 确保会话有一个可投递的 agent：
 * 先按 retries 轮询（宿主可能正在起 agent），再做一次 resume（会话可能已停）。
 * 无论哪种情况都不抛错，拿不到就回 { agent: null, resumed: false }。
 */
export async function ensureAgent(ctx, sessionId, { retries = 5, delayMs = 200 } = {}) {
  const attempts = attemptCount(retries);
  const gap = waitGap(delayMs);

  for (let i = 0; i < attempts; i += 1) {
    const agent = await resolveAgent(ctx, sessionId);
    if (agent) return { agent, resumed: false };
    if (i < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, gap));
    }
  }

  // 轮询没等到：会话可能已经停了，请宿主恢复一次。
  // ⚠️ 这里的裸 `agents.resume({ resumeSessionId })` **不挂 agent preset**（2026-11-12 事故：
  //    这样恢复出的 agent 只剩 profile 级插件工具，read / edit / shell 整批消失且宿主不报错）。
  //    所以它只作最后一招：上面的 `resolveAgent` 已经优先走 `sessionController.resolveAgent()`
  //    （宿主界面同款，带 preset 组合与 model selection）并重试了 attempts 次。
  const agents = getService(ctx, 'agents');
  if (agents && typeof agents.resume === 'function') {
    try {
      const handle = await agents.resume({ resumeSessionId: sessionId });
      const agent = handle?.agent ?? null;
      if (agent) return { agent, resumed: true };
    } catch {
      // 恢复失败按“拿不到 agent”处理：调用方只需要知道结果，不需要异常。
    }
  }

  return { agent: null, resumed: false };
}

/**
 * 把消息投给 agent。
 * followup 可能返回 promise，但投递语义是“发出去就行”，所以不 await；
 * 异步失败在这里就地吞掉，避免变成进程级 unhandledRejection。
 */
export function sendToAgent(agent, message) {
  if (!agent || typeof agent.followup !== 'function') {
    const error = new Error('该 agent 不支持 followup，无法投递消息');
    error.code = 'no-followup';
    throw error;
  }

  const pending = agent.followup(message);
  if (pending && typeof pending.then === 'function') {
    Promise.resolve(pending).then(undefined, () => {});
  }
}
