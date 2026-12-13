// 调用图：拓扑排序 + 环检测。纯函数，不碰文件系统。

/**
 * Kahn 拓扑排序。环（重试回指 / 互相调用）会让「最坏情况延迟」无上界，
 * 必须在算数字之前拒掉，而不是给出一个看起来合理的有限值。
 * @returns {{ok: boolean, order: string[], cycle: string[]|null}}
 */
export function topologicalOrder(topology) {
  const ids = Object.keys(topology.nodes);
  const indeg = new Map(ids.map((id) => [id, 0]));
  const out = new Map(ids.map((id) => [id, []]));

  for (const id of ids) {
    for (const call of topology.nodes[id].calls) {
      out.get(id).push(call.to);
      indeg.set(call.to, indeg.get(call.to) + 1);
    }
  }

  const queue = ids.filter((id) => indeg.get(id) === 0);
  const order = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    order.push(cur);
    for (const next of out.get(cur)) {
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }

  if (order.length === ids.length) return { ok: true, order, cycle: null };
  return { ok: false, order, cycle: findCycle(topology, ids.filter((id) => !order.includes(id))) };
}

/** 在残留节点里找一条具体的环，报错时能直接指出路径。 */
function findCycle(topology, candidates) {
  const state = new Map(); // 0 未访问 1 栈中 2 完成
  const stack = [];
  let found = null;

  const visit = (id) => {
    if (found) return;
    state.set(id, 1);
    stack.push(id);
    for (const call of topology.nodes[id].calls) {
      if (found) return;
      const s = state.get(call.to) || 0;
      if (s === 1) {
        const at = stack.indexOf(call.to);
        found = [...stack.slice(at), call.to];
        return;
      }
      if (s === 0) visit(call.to);
    }
    stack.pop();
    state.set(id, 2);
  };

  for (const id of candidates) {
    if ((state.get(id) || 0) === 0) visit(id);
    if (found) break;
  }
  return found || candidates;
}

/** 从入口出发能走到的边（用于只对可达子图做结论）。 */
export function reachableEdges(topology) {
  const seen = new Set([topology.entry]);
  const queue = [topology.entry];
  const edges = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const call of topology.nodes[cur].calls) {
      edges.push({ from: cur, call });
      if (!seen.has(call.to)) {
        seen.add(call.to);
        queue.push(call.to);
      }
    }
  }
  return edges;
}
