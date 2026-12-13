// 预算计算：在 DAG 上做三次动态规划，得到「最坏调度」下的数字。
//
// 核心公式（一次调用的最坏耗时）：
//   duration = attempts × min(timeoutMs, 子节点耗时) + 退避总和
//
// 为什么是 min 而不是直接用 timeoutMs：调用会在**子节点先返回**时立刻返回。
// 用 timeoutMs 会重复计算子链路耗时（1050ms 的父调用 + 690ms 的子调用 = 1740ms，
// 实际只有 1050ms）。叶子节点没有内部上界，所以它的耗时记为 Infinity，
// min 退化成 timeoutMs —— 这正是「叶子只能靠调用方的超时兜底」的准确表达。
//
// 三个 DP：
//   lat[id]   最坏情况延迟（sequential 求和 / parallel 取最大），同时记下见证跳
//   amp[id]   到该节点的最大放大倍数（路径上 attempts 的乘积）
//   start[id] 最早可能开始时刻（用于判断「注定白做的尝试」）

import { backoffSum, satAdd, satMul, wastedAttempts } from './backoff.mjs';

/** 叶子没有内部上界：调用方只能靠自己的超时兜底。 */
export const UNBOUNDED = Infinity;

/** 单次尝试的耗时上限：自己的超时与子节点耗时取小。 */
export function perAttemptMs(call, childLatency) {
  return Math.min(call.timeoutMs, childLatency);
}

/** 一次调用的最坏耗时（含所有重试与退避）。 */
export function callDuration(call, childLatency) {
  const per = perAttemptMs(call, childLatency);
  return satAdd(satMul(call.attempts, per), backoffSum(call.attempts, call.backoffMs, call.backoffMaxMs));
}

/**
 * @param {object} topology normalize() 的产物
 * @param {string[]} order 拓扑序
 * @param {{deadlineMs?: number|null}} [opts]
 */
export function computeBound(topology, order, opts = {}) {
  const { nodes, entry } = topology;
  const deadlineMs = opts.deadlineMs === undefined ? topology.deadlineMs : opts.deadlineMs;
  const lat = new Map();
  const witness = new Map(); // id -> [{from,to,hopLatencyMs,propagates}]
  let saturated = false;

  // 缺超时的链路：数字没有意义，直接弃权，不产出任何「看起来精确」的值。
  const missingTimeout = [];
  for (const id of order) {
    for (const call of nodes[id].calls) {
      if (call.timeoutMs === null) missingTimeout.push({ from: id, to: call.to });
    }
  }
  if (missingTimeout.length > 0) {
    return {
      deadlineMs,
      unprovable: true,
      missingTimeout,
      worstCaseLatencyMs: null,
      headroomMs: null,
      latencyWitness: [],
      maxAmplification: 1,
      amplificationPath: [entry],
      leafId: entry,
      wastedAttempts: 0,
      calls: [],
      leaves: { chains: [], truncated: false },
      saturated: false,
      truncatedByDeadline: false,
    };
  }

  // ---- 延迟：逆拓扑序（子节点先算）----
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const id = order[i];
    const node = nodes[id];
    if (node.calls.length === 0) {
      // 叶子对父节点是「无上界」；但如果入口自己就是叶子，请求瞬间完成。
      lat.set(id, id === entry ? 0 : UNBOUNDED);
      witness.set(id, []);
      continue;
    }
    let total = 0;
    let bestHop = null;
    const hops = [];
    for (const call of node.calls) {
      const child = lat.get(call.to);
      const dur = callDuration(call, child);
      if (dur >= 1e15) saturated = true;
      const record = { from: id, to: call.to, hopLatencyMs: dur, propagates: call.propagates };
      if (node.fanout === 'parallel') {
        if (bestHop === null || dur > bestHop.hopLatencyMs) bestHop = record;
      } else {
        total = satAdd(total, dur);
        hops.push(record, ...witness.get(call.to));
      }
    }
    if (node.fanout === 'parallel') {
      lat.set(id, bestHop ? bestHop.hopLatencyMs : 0);
      witness.set(id, bestHop ? [bestHop, ...witness.get(bestHop.to)] : []);
    } else {
      lat.set(id, total);
      witness.set(id, hops);
    }
  }

  // ---- 放大倍数：正拓扑序（父节点先算）----
  const amp = new Map([[entry, 1]]);
  const ampPath = new Map([[entry, [entry]]]);
  for (const id of order) {
    const from = amp.get(id);
    if (from === undefined) continue; // 不可达
    for (const call of nodes[id].calls) {
      const candidate = satMul(from, call.attempts);
      if (candidate >= 1e15) saturated = true;
      if (candidate > (amp.get(call.to) || 0)) {
        amp.set(call.to, candidate);
        ampPath.set(call.to, [...ampPath.get(id), call.to]);
      }
    }
  }

  // ---- 最早开始时刻：正拓扑序，取所有路径里的最小值 ----
  // 取 min 是为了让「注定白做」的结论只在最有利的路径上也成立时才报（宁漏不误报）。
  const start = new Map([[entry, 0]]);
  for (const id of order) {
    const base = start.get(id);
    if (base === undefined) continue;
    const node = nodes[id];
    let prefix = 0;
    for (const call of node.calls) {
      const offset = node.fanout === 'parallel' ? base : satAdd(base, prefix);
      const prev = start.get(call.to);
      if (prev === undefined || offset < prev) start.set(call.to, offset);
      prefix = satAdd(prefix, callDuration(call, lat.get(call.to)));
    }
  }

  // ---- 逐调用事实：规则层与报告层只读这一份 ----
  const calls = [];
  let wastedTotal = 0;
  for (const id of order) {
    const base = start.get(id);
    const node = nodes[id];
    let prefix = 0;
    for (const call of node.calls) {
      const child = lat.get(call.to);
      const offset = node.fanout === 'parallel' ? base : satAdd(base, prefix);
      const per = perAttemptMs(call, child);
      const duration = callDuration(call, child);
      const wasted = deadlineMs === null || offset === undefined
        ? 0
        : wastedAttempts(offset, call.attempts, per, call.backoffMs, call.backoffMaxMs, deadlineMs);
      wastedTotal += wasted;
      calls.push({
        from: id,
        to: call.to,
        fanout: node.fanout,
        attempts: call.attempts,
        timeoutMs: call.timeoutMs,
        perAttemptMs: per,
        propagates: call.propagates,
        backoffMs: call.backoffMs,
        backoffMaxMs: call.backoffMaxMs,
        jitter: call.jitter,
        retryOn: call.retryOn,
        idempotent: call.idempotent,
        method: call.method,
        ambiguousRetry: call.ambiguousRetry,
        startOffsetMs: offset === undefined ? null : offset,
        durationMs: duration,
        backoffTotalMs: backoffSum(call.attempts, call.backoffMs, call.backoffMaxMs),
        wastedAttempts: wasted,
      });
      prefix = satAdd(prefix, duration);
    }
  }

  // 叶子放大倍数：取所有叶子节点里的最大值（叶子才是真正收到请求的一层）
  let leafAmplification = 1;
  let leafId = entry;
  for (const [id, v] of amp.entries()) {
    if (nodes[id].calls.length === 0 && v > leafAmplification) {
      leafAmplification = v;
      leafId = id;
    }
  }
  const worstCaseLatencyMs = lat.get(entry) === UNBOUNDED ? 0 : (lat.get(entry) || 0);
  const latencyWitness = witness.get(entry) || [];
  // 全链路都传播截止时间时，墙钟时间被截断在 deadline，超时不是「必然超预算」。
  const allPropagate = latencyWitness.every((h) => h.propagates);
  const truncatedByDeadline = deadlineMs !== null && allPropagate && worstCaseLatencyMs > deadlineMs;

  return {
    deadlineMs,
    unprovable: false,
    missingTimeout: [],
    worstCaseLatencyMs,
    headroomMs: deadlineMs === null ? null : deadlineMs - worstCaseLatencyMs,
    latencyWitness,
    allPropagate,
    truncatedByDeadline,
    maxAmplification: leafAmplification,
    amplificationPath: ampPath.get(leafId) || [entry],
    leafId,
    wastedAttempts: wastedTotal,
    calls,
    leaves: enumerateLeafChains(topology),
    saturated,
  };
}

/**
 * 枚举根到叶的调用链（简单的节点序列），带上这条链自己的放大倍数与链上耗时。
 *
 * 注意 chainLatencyMs 只是「这条链上的跳加起来」——串行节点旁边的兄弟调用不在里面，
 * 所以它 ≤ 整棵树的 worstCaseLatencyMs。报告里必须写清楚，否则读者会把链耗时当总延迟。
 */
export function enumerateLeafChains(topology, limit = 200) {
  const { nodes, entry } = topology;
  const out = [];
  let truncated = false;

  // 链的延迟 = 把这条链单独拿出来时的请求延迟。
  // 父调用的超时会截断子链路，所以它**不等于**各跳耗时相加（那样会重复计数），
  // 而是在第一跳上用 callDuration 算一次就定了。
  const memo = new Map();
  function chainLatencyOf(id) {
    if (memo.has(id)) return memo.get(id);
    const node = nodes[id];
    if (node.calls.length === 0) {
      memo.set(id, UNBOUNDED);
      return UNBOUNDED;
    }
    let acc = 0;
    for (const call of node.calls) {
      const dur = callDuration(call, chainLatencyOf(call.to));
      acc = node.fanout === 'parallel' ? Math.max(acc, dur) : satAdd(acc, dur);
    }
    memo.set(id, acc);
    return acc;
  }

  const walk = (id, path, rootLatency, amp) => {
    if (out.length >= limit) {
      truncated = true;
      return;
    }
    const node = nodes[id];
    if (node.calls.length === 0) {
      out.push({ path: [...path], chainLatencyMs: rootLatency, amplification: amp });
      return;
    }
    for (const call of node.calls) {
      const dur = callDuration(call, chainLatencyOf(call.to));
      walk(
        call.to,
        [...path, call.to],
        // 第一跳决定整条链的延迟；往下走时不再累加
        path.length === 1 ? dur : rootLatency,
        satMul(amp, call.attempts),
      );
    }
  };

  walk(entry, [entry], 0, 1);
  return { chains: out, truncated };
}
