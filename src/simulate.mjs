// 独立的第二条实现：事件驱动的离散模拟。
//
// 为什么要有它：bound.mjs 用的是递归闭式，公式写错一个括号也会给出「看起来
// 合理」的数字，而测试断言的是同一个公式，等于自证。这里换一套控制结构
// （绝对时间 + 事件队列 + 回调续延），跑同一个最坏调度，两边必须相等。
// 不相等就是有一边错了 —— 这正是 simulate 子命令存在的意义。
//
// 只模拟「最坏调度」：每次尝试都恰好用满超时，且不模拟客户端取消
// （取消/截断的影响由 bound 的 truncatedByDeadline 与 DL009 表达）。

export const SIM_ATTEMPT_LIMIT = 200000;

class MinHeap {
  constructor() { this.a = []; }
  static cmp(x, y) { return x.t === y.t ? x.seq - y.seq : x.t - y.t; }
  push(x) {
    const a = this.a;
    a.push(x);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (MinHeap.cmp(a[p], a[i]) <= 0) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && MinHeap.cmp(a[l], a[m]) < 0) m = l;
        if (r < a.length && MinHeap.cmp(a[r], a[m]) < 0) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
  get size() { return this.a.length; }
}

class Aborted extends Error {}

/**
 * @param {object} topology normalize() 产物
 * @param {{deadlineMs?: number|null, attemptLimit?: number}} [opts]
 */
export function simulate(topology, opts = {}) {
  const deadlineMs = opts.deadlineMs === undefined ? topology.deadlineMs : opts.deadlineMs;
  const limit = opts.attemptLimit || SIM_ATTEMPT_LIMIT;
  const { nodes, entry } = topology;

  for (const node of Object.values(nodes)) {
    for (const call of node.calls) {
      if (call.timeoutMs === null) {
        return {
          ok: false,
          reason: `${node.id} → ${call.to} 没有 timeoutMs，无法模拟`,
          observedLatencyMs: null,
          totalAttempts: 0,
          leafAttempts: null,
          wastedAttempts: null,
          attemptsByNode: {},
          events: 0,
        };
      }
    }
  }

  const queue = new MinHeap();
  let seq = 0;
  let events = 0;
  let totalAttempts = 0;
  let wasted = 0;
  let rootEnd = null;
  const attemptsByNode = new Map();

  const schedule = (t, fn) => {
    events += 1;
    queue.push({ t, seq: seq++, fn });
  };

  // 节点执行：串行按顺序启动下一个调用，并行等所有子调用结束再取最大时刻。
  // 子节点的完成时刻就是这次「尝试」的结束时刻（调用在子节点返回时立刻返回）。
  function startNode(nodeId, at, onFinish) {
    const node = nodes[nodeId];
    if (node.calls.length === 0) {
      // 叶子没有内部上界：它「完成」的时刻是无穷远，只能被调用方的超时截断。
      // 这里返回 Infinity 而不是 at，否则每次调用都会变成 0 耗时（早期版本的真 bug）。
      onFinish(Infinity);
      return;
    }
    const exec = { nodeId, onFinish, pending: 0, endAt: at };
    if (node.fanout === 'parallel') {
      exec.pending = node.calls.length;
      for (let i = 0; i < node.calls.length; i += 1) startCall(exec, i, at);
    } else {
      startCall(exec, 0, at);
    }
  }

  function startCall(exec, i, at) {
    attempt(exec, i, 1, at);
  }

  function attempt(exec, i, k, at) {
    const call = nodes[exec.nodeId].calls[i];
    totalAttempts += 1;
    if (totalAttempts > limit) throw new Aborted(`尝试次数超过模拟上限 ${limit}，请改用 bound`);
    attemptsByNode.set(call.to, (attemptsByNode.get(call.to) || 0) + 1);
    if (deadlineMs !== null && at >= deadlineMs) wasted += 1;

    startNode(call.to, at, (childEnd) => {
      // 调用在「子节点返回」或「自己的超时」两者中先到的那个时刻结束。
      const endAt = Math.min(at + call.timeoutMs, childEnd);
      if (k < call.attempts) {
        const backoff = Math.min(call.backoffMs * 2 ** (k - 1), call.backoffMaxMs);
        const nextAt = endAt + backoff;
        schedule(nextAt, () => attempt(exec, i, k + 1, nextAt));
      } else {
        callDone(exec, i, endAt);
      }
    });
  }

  function callDone(exec, i, at) {
    const node = nodes[exec.nodeId];
    if (node.fanout === 'parallel') {
      exec.endAt = Math.max(exec.endAt, at);
      exec.pending -= 1;
      if (exec.pending === 0) exec.onFinish(exec.endAt);
      return;
    }
    if (i + 1 < node.calls.length) startCall(exec, i + 1, at);
    else exec.onFinish(at);
  }

  try {
    startNode(entry, 0, (end) => { rootEnd = end === Infinity ? 0 : end; });
    while (queue.size > 0) {
      const ev = queue.pop();
      ev.fn();
    }
  } catch (err) {
    if (err instanceof Aborted) {
      return { ok: false, reason: err.message, observedLatencyMs: null, totalAttempts, leafAttempts: null, wastedAttempts: null, attemptsByNode: {}, events };
    }
    throw err;
  }

  let leafAttempts = 0;
  let leafId = entry;
  for (const [id, n] of attemptsByNode.entries()) {
    if (nodes[id].calls.length === 0 && n > leafAttempts) {
      leafAttempts = n;
      leafId = id;
    }
  }

  return {
    ok: true,
    reason: null,
    observedLatencyMs: rootEnd === null ? 0 : rootEnd,
    totalAttempts,
    leafAttempts: Math.max(leafAttempts, 1),
    leafId,
    wastedAttempts: wasted,
    attemptsByNode: Object.fromEntries([...attemptsByNode.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
    events,
  };
}
