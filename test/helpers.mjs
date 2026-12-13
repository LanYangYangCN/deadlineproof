// 测试用的小工具：把「链」写成一行，避免每个用例手搓 JSON。
import { normalize } from '../src/model.mjs';
import { topologicalOrder } from '../src/graph.mjs';

export function prep(raw) {
  const norm = normalize(raw);
  if (!norm.ok) throw new Error(`夹具不合法：${JSON.stringify(norm.errors)}`);
  const topo = topologicalOrder(norm.topology);
  if (!topo.ok) throw new Error(`夹具成环：${topo.cycle.join(' → ')}`);
  return { topology: norm.topology, order: topo.order, notes: norm.notes };
}

/**
 * 一条顺序链：hops = [{ to, timeoutMs, attempts, backoffMs, ... }, ...]
 * 生成 nodes: entry -> h1 -> h2 -> ... ，最后一个是叶子。
 */
export function chain(entry, hops, extra = {}) {
  const nodes = {};
  let cur = entry;
  for (let i = 0; i < hops.length; i += 1) {
    const hop = hops[i];
    const call = { to: hop.to, timeoutMs: hop.timeoutMs };
    if (hop.attempts !== undefined || hop.backoffMs !== undefined || hop.retryOn !== undefined) {
      call.retry = {};
      if (hop.attempts !== undefined) call.retry.attempts = hop.attempts;
      if (hop.backoffMs !== undefined) call.retry.backoffMs = hop.backoffMs;
      if (hop.backoffMaxMs !== undefined) call.retry.backoffMaxMs = hop.backoffMaxMs;
      if (hop.jitter !== undefined) call.retry.jitter = hop.jitter;
      if (hop.retryOn !== undefined) call.retry.retryOn = hop.retryOn;
    }
    if (hop.propagatesDeadline !== undefined) call.propagatesDeadline = hop.propagatesDeadline;
    if (hop.idempotent !== undefined) call.idempotent = hop.idempotent;
    if (hop.method !== undefined) call.method = hop.method;
    nodes[cur] = { calls: [call] };
    cur = hop.to;
  }
  nodes[cur] = { calls: [] };
  return { entry, nodes, ...extra };
}
