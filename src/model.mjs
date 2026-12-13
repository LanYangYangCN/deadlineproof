// 拓扑规范化：纯叶子模块（零内部 import）。
//
// 为什么字段名要严格白名单：`timeoutMS: 300`（大小写写错）如果被静默忽略，
// 这条链路就变成「无超时」，工具反而会打印一个漂亮的 PASS —— 这是最坏的
// 虚假绿灯。凡是未知字段一律报错退出 2，让拼写错误在 CI 里当场炸掉。

export const MODEL_VERSION = 1;

export const TOP_KEYS = ['version', 'entry', 'deadlineMs', 'nodes', 'name', 'description'];
export const NODE_KEYS = ['fanout', 'calls', 'description'];
export const CALL_KEYS = ['to', 'timeoutMs', 'propagatesDeadline', 'retry', 'idempotent', 'method', 'description'];
export const RETRY_KEYS = ['attempts', 'backoffMs', 'backoffMaxMs', 'jitter', 'retryOn'];

export const FANOUTS = ['sequential', 'parallel'];

/** RFC 9110 §9.2.2：这些方法可重复执行而不改变语义（幂等）。 */
export const IDEMPOTENT_METHODS = ['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS', 'TRACE'];
/** 这几个方法重复执行会产生副作用（POST 每次新建，PATCH 非幂等）。 */
export const UNSAFE_METHODS = ['POST', 'PATCH'];

/** 可安全重试的 4xx：408 请求超时、429 限流；其余 4xx 重试一万次也不会变。 */
export const RETRYABLE_4XX = [408, 429];

export const DEFAULT_RETRY_ON = ['timeout', '5xx'];

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPosInt = (v) => Number.isInteger(v) && v > 0;
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;

function unknownKeys(obj, allowed, path, errors) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) {
      errors.push({ path: `${path}.${k}`, message: `未知字段 ${k}（允许：${allowed.join(' / ')}）` });
    }
  }
}

/** 解析 retryOn 里的一项：'timeout' | 'connect' | '5xx' | '4xx' | 数字状态码。 */
function parseRetryOnValue(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (s === 'timeout' || s === 'connect' || s === '5xx' || s === '4xx') return s;
  if (/^[45]\d\d$/.test(s)) return Number(s);
  return null;
}

/**
 * 把用户 JSON 规范化成内部模型。
 * @returns {{ok: boolean, errors: Array<{path: string, message: string}>, topology: object|null}}
 */
export function normalize(raw) {
  const errors = [];
  const notes = [];

  if (!isObj(raw)) {
    return { ok: false, errors: [{ path: '$', message: '拓扑必须是 JSON 对象' }], topology: null, notes };
  }
  unknownKeys(raw, TOP_KEYS, '$', errors);
  if (raw.version !== undefined && raw.version !== MODEL_VERSION) {
    errors.push({ path: '$.version', message: `只支持 version=${MODEL_VERSION}` });
  }
  if (typeof raw.entry !== 'string' || raw.entry === '') {
    errors.push({ path: '$.entry', message: 'entry 必须是非空字符串' });
  }
  let deadlineMs = null;
  if (raw.deadlineMs !== undefined) {
    if (!isPosInt(raw.deadlineMs)) errors.push({ path: '$.deadlineMs', message: 'deadlineMs 必须是正整数（毫秒）' });
    else deadlineMs = raw.deadlineMs;
  }
  if (!isObj(raw.nodes) || Object.keys(raw.nodes).length === 0) {
    errors.push({ path: '$.nodes', message: 'nodes 必须是非空对象' });
    return { ok: false, errors, topology: null, notes };
  }

  const nodes = {};
  for (const [id, nodeRaw] of Object.entries(raw.nodes)) {
    const p = `$.nodes.${id}`;
    if (!isObj(nodeRaw)) {
      errors.push({ path: p, message: '节点必须是对象' });
      continue;
    }
    unknownKeys(nodeRaw, NODE_KEYS, p, errors);
    const fanout = nodeRaw.fanout === undefined ? 'sequential' : nodeRaw.fanout;
    if (!FANOUTS.includes(fanout)) {
      errors.push({ path: `${p}.fanout`, message: `fanout 只能是 ${FANOUTS.join(' / ')}` });
    }
    const callsRaw = nodeRaw.calls === undefined ? [] : nodeRaw.calls;
    if (!Array.isArray(callsRaw)) {
      errors.push({ path: `${p}.calls`, message: 'calls 必须是数组' });
      continue;
    }
    const calls = [];
    callsRaw.forEach((c, i) => {
      const cp = `${p}.calls[${i}]`;
      if (!isObj(c)) {
        errors.push({ path: cp, message: '调用必须是对象' });
        return;
      }
      unknownKeys(c, CALL_KEYS, cp, errors);
      if (typeof c.to !== 'string' || c.to === '') {
        errors.push({ path: `${cp}.to`, message: 'to 必须是被调用节点的 id' });
        return;
      }
      if (!Object.hasOwn(raw.nodes, c.to)) {
        errors.push({ path: `${cp}.to`, message: `指向不存在的节点 ${c.to}` });
        return;
      }
      let timeoutMs = null;
      if (c.timeoutMs !== undefined) {
        if (!isPosInt(c.timeoutMs)) errors.push({ path: `${cp}.timeoutMs`, message: 'timeoutMs 必须是正整数（毫秒）' });
        else timeoutMs = c.timeoutMs;
      }
      // 默认「不传播」：多数 HTTP 客户端没有截止时间头，只有 gRPC 这类框架会自动
      // 用父 context 的 deadline 截断。默认 true 会把 HTTP 栈的必然超时算成「可截断」，
      // 那是漏报（假 PASS），比多报一次更危险。
      const propagatesDeclared = c.propagatesDeadline !== undefined;
      const propagates = propagatesDeclared ? c.propagatesDeadline : false;
      if (typeof propagates !== 'boolean') {
        errors.push({ path: `${cp}.propagatesDeadline`, message: 'propagatesDeadline 必须是布尔值' });
      }

      const retryRaw = c.retry === undefined ? {} : c.retry;
      if (!isObj(retryRaw)) {
        errors.push({ path: `${cp}.retry`, message: 'retry 必须是对象' });
        return;
      }
      unknownKeys(retryRaw, RETRY_KEYS, `${cp}.retry`, errors);
      const attempts = retryRaw.attempts === undefined ? 1 : retryRaw.attempts;
      if (!isPosInt(attempts)) errors.push({ path: `${cp}.retry.attempts`, message: 'attempts 必须是正整数（含首次）' });
      const backoffMs = retryRaw.backoffMs === undefined ? 0 : retryRaw.backoffMs;
      if (!isNonNegInt(backoffMs)) errors.push({ path: `${cp}.retry.backoffMs`, message: 'backoffMs 必须是非负整数' });
      let backoffMaxMs = Infinity;
      if (retryRaw.backoffMaxMs !== undefined) {
        if (!isNonNegInt(retryRaw.backoffMaxMs)) {
          errors.push({ path: `${cp}.retry.backoffMaxMs`, message: 'backoffMaxMs 必须是非负整数' });
        } else if (retryRaw.backoffMaxMs < backoffMs) {
          errors.push({ path: `${cp}.retry.backoffMaxMs`, message: 'backoffMaxMs 不能小于 backoffMs' });
        } else {
          backoffMaxMs = retryRaw.backoffMaxMs;
        }
      }
      const jitter = retryRaw.jitter === undefined ? false : retryRaw.jitter;
      if (typeof jitter !== 'boolean') errors.push({ path: `${cp}.retry.jitter`, message: 'jitter 必须是布尔值' });

      let retryOn = DEFAULT_RETRY_ON;
      if (retryRaw.retryOn !== undefined) {
        if (!Array.isArray(retryRaw.retryOn) || retryRaw.retryOn.length === 0) {
          errors.push({ path: `${cp}.retry.retryOn`, message: 'retryOn 必须是非空数组' });
        } else {
          const parsed = [];
          retryRaw.retryOn.forEach((v, k) => {
            const one = parseRetryOnValue(v);
            if (one === null) errors.push({ path: `${cp}.retry.retryOn[${k}]`, message: `无法识别的重试条件 ${JSON.stringify(v)}` });
            else parsed.push(one);
          });
          retryOn = parsed;
        }
      }

      let idempotent = null;
      if (c.idempotent !== undefined) {
        if (typeof c.idempotent !== 'boolean') errors.push({ path: `${cp}.idempotent`, message: 'idempotent 必须是布尔值' });
        else idempotent = c.idempotent;
      }
      let method = null;
      if (c.method !== undefined) {
        if (typeof c.method !== 'string') errors.push({ path: `${cp}.method`, message: 'method 必须是字符串' });
        else method = c.method.toUpperCase();
      }
      if (idempotent === null && method !== null) {
        if (IDEMPOTENT_METHODS.includes(method)) idempotent = true;
        else if (UNSAFE_METHODS.includes(method)) idempotent = false;
      }

      const ambiguousRetry = retryOn.some((v) => v === 'timeout' || v === 'connect');

      calls.push({
        index: i,
        to: c.to,
        timeoutMs,
        propagates,
        propagatesDeclared,
        attempts,
        backoffMs,
        backoffMaxMs,
        jitter,
        retryOn,
        idempotent,
        method,
        ambiguousRetry,
        description: typeof c.description === 'string' ? c.description : null,
      });
    });
    nodes[id] = { id, fanout, calls, description: typeof nodeRaw.description === 'string' ? nodeRaw.description : null };
  }

  if (errors.length > 0) return { ok: false, errors, topology: null, notes };

  // 入口可达性：不可达节点不参与结论，但必须说出来（否则用户以为它被算过了）。
  const reachable = new Set([raw.entry]);
  const queue = [raw.entry];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const call of nodes[cur].calls) {
      if (!reachable.has(call.to)) {
        reachable.add(call.to);
        queue.push(call.to);
      }
    }
  }
  const unreachable = Object.keys(nodes).filter((id) => !reachable.has(id));
  if (unreachable.length > 0) {
    notes.push(`节点 ${unreachable.join(', ')} 从入口 ${raw.entry} 不可达，未参与任何结论`);
  }
  // 未声明幂等性：不据此判定，但必须列为假设，不能让读者以为查过了。
  const unknownIdem = [];
  for (const node of Object.values(nodes)) {
    for (const call of node.calls) {
      if (call.attempts > 1 && call.idempotent === null) unknownIdem.push(`${node.id} → ${call.to}`);
    }
  }
  if (unknownIdem.length > 0) {
    notes.push(`未声明幂等性且配置了重试：${unknownIdem.join('；')}（不据此判定，请补 idempotent 或 method）`);
  }
  // 默认值必须说出来：读者不能以为「没写就是查过了」。
  const defaultedPropagation = [];
  for (const node of Object.values(nodes)) {
    for (const call of node.calls) {
      if (!call.propagatesDeclared) defaultedPropagation.push(`${node.id} → ${call.to}`);
    }
  }
  if (defaultedPropagation.length > 0) {
    notes.push(`未声明 propagatesDeadline 的调用按「不传播」处理：${defaultedPropagation.join('；')}（gRPC 等会自动截断的栈请显式写 true）`);
  }

  return {
    ok: true,
    errors: [],
    notes,
    topology: {
      version: MODEL_VERSION,
      entry: raw.entry,
      deadlineMs,
      name: typeof raw.name === 'string' ? raw.name : null,
      nodes,
      unreachable,
    },
  };
}
