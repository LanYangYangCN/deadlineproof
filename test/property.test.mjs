import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBound } from '../src/bound.mjs';
import { simulate } from '../src/simulate.mjs';
import { prep } from './helpers.mjs';

/** 确定性伪随机（不引第三方，也不依赖 Math.random 的可复现性）。 */
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/**
 * 随机生成一棵调用树（每个节点只有一个父节点）。
 *
 * 注意：树只是**其中一种**拓扑，不是唯一正确的形状。共享下游的 DAG 上，
 * 「模拟的累计尝试数」与「公式的总放大」同样必须相等 —— 不等就是公式算错了，
 * 不是「语义不同所以不算 bug」。本项目曾用后面这个错误推理把真实缺陷挡在
 * 属性测试之外，详见 randomDag 与下面的 DAG 属性测试。
 */
function randomTree(seed) {
  const rand = lcg(seed);
  const count = 3 + Math.floor(rand() * 5);
  const nodes = {};
  for (let i = 0; i < count; i += 1) nodes[`n${i}`] = { calls: [], fanout: rand() < 0.3 ? 'parallel' : 'sequential' };
  for (let i = 1; i < count; i += 1) {
    const parent = `n${Math.floor(rand() * i)}`;
    const timeoutMs = 10 + Math.floor(rand() * 400);
    const attempts = 1 + Math.floor(rand() * 4);
    const backoffMs = rand() < 0.5 ? 0 : Math.floor(rand() * 100);
    const call = { to: `n${i}`, timeoutMs, retry: { attempts, backoffMs, backoffMaxMs: backoffMs === 0 ? 0 : backoffMs * 4, jitter: rand() < 0.5 } };
    if (backoffMs === 0) delete call.retry.backoffMaxMs;
    nodes[parent].calls.push(call);
  }
  // 去掉没有子节点的 fanout 干扰
  for (const n of Object.values(nodes)) if (n.calls.length <= 1) n.fanout = 'sequential';
  return { entry: 'n0', deadlineMs: 200 + Math.floor(rand() * 3000), nodes };
}

/**
 * 随机生成一棵调用 DAG —— **允许共享下游**（多个节点调用同一个子节点）。
 *
 * 这类拓扑在真实系统里很常见：orders 和 billing 都要调 ledger。
 * 它是「公式只算最坏单路径」那个缺陷唯一显形的地方 ——
 * 树拓扑下 max == sum，缺陷被完全掩盖，于是 144 个用例全绿、结论照样错。
 *
 * 边只从下标小的指向下标大的，所以必然无环。
 */
function randomDag(seed) {
  const rand = lcg(seed);
  const count = 4 + Math.floor(rand() * 4);
  const nodes = {};
  for (let i = 0; i < count; i += 1) nodes[`n${i}`] = { calls: [], fanout: rand() < 0.3 ? 'parallel' : 'sequential' };
  for (let i = 1; i < count; i += 1) {
    // 父节点从下标更小的节点里挑（可多选）→ 后面的节点可能有多条入边
    const parents = new Set();
    const parentCount = 1 + Math.floor(rand() * 3);
    for (let k = 0; k < parentCount; k += 1) parents.add(Math.floor(rand() * i));
    for (const p of parents) {
      const timeoutMs = 10 + Math.floor(rand() * 400);
      const attempts = 1 + Math.floor(rand() * 3);
      const backoffMs = rand() < 0.5 ? 0 : Math.floor(rand() * 100);
      const call = { to: `n${i}`, timeoutMs, retry: { attempts, backoffMs, backoffMaxMs: backoffMs === 0 ? 0 : backoffMs * 4, jitter: rand() < 0.5 } };
      if (backoffMs === 0) delete call.retry.backoffMaxMs;
      nodes[`n${p}`].calls.push(call);
    }
  }
  for (const n of Object.values(nodes)) if (n.calls.length <= 1) n.fanout = 'sequential';
  return { entry: 'n0', deadlineMs: 200 + Math.floor(rand() * 3000), nodes };
}

test('property: 30 棵随机树上，事件模拟与公式闭式完全一致', () => {
  for (let seed = 1; seed <= 30; seed += 1) {
    const raw = randomTree(seed);
    const { topology, order } = prep(raw);
    const bound = computeBound(topology, order, {});
    const sim = simulate(topology, {});
    assert.equal(sim.ok, true, `seed=${seed} 模拟失败：${sim.reason}`);
    assert.equal(sim.observedLatencyMs, bound.worstCaseLatencyMs, `seed=${seed} 延迟不一致`);
    assert.equal(sim.leafAttempts, bound.maxAmplification, `seed=${seed} 放大倍数不一致`);
    assert.ok(sim.wastedAttempts >= bound.wastedAttempts, `seed=${seed} 白做尝试低于下界`);
  }
});

test('property: 延迟对每个超时都单调不减', () => {
  for (let seed = 1; seed <= 10; seed += 1) {
    const raw = randomTree(seed);
    const base = computeBound(prep(raw).topology, prep(raw).order, {});
    for (const id of Object.keys(raw.nodes)) {
      for (let i = 0; i < raw.nodes[id].calls.length; i += 1) {
        const mutated = JSON.parse(JSON.stringify(raw));
        mutated.nodes[id].calls[i].timeoutMs += 50;
        const after = computeBound(prep(mutated).topology, prep(mutated).order, {});
        assert.ok(
          after.worstCaseLatencyMs >= base.worstCaseLatencyMs,
          `seed=${seed} 把 ${id}.calls[${i}] 的超时加大后延迟反而变小了`,
        );
      }
    }
  }
});

test('property: 放大倍数对每个 attempts 都单调不减', () => {
  for (let seed = 1; seed <= 10; seed += 1) {
    const raw = randomTree(seed);
    const base = computeBound(prep(raw).topology, prep(raw).order, {});
    for (const id of Object.keys(raw.nodes)) {
      for (let i = 0; i < raw.nodes[id].calls.length; i += 1) {
        const mutated = JSON.parse(JSON.stringify(raw));
        mutated.nodes[id].calls[i].retry.attempts += 1;
        const after = computeBound(prep(mutated).topology, prep(mutated).order, {});
        assert.ok(
          after.maxAmplification >= base.maxAmplification,
          `seed=${seed} 把 ${id}.calls[${i}] 的 attempts 加大后放大倍数反而变小了`,
        );
      }
    }
  }
});

test('property: 把 deadline 调到极小不会让结论变成「通过」', () => {
  for (let seed = 1; seed <= 10; seed += 1) {
    const raw = randomTree(seed);
    const r = computeBound(prep(raw).topology, prep(raw).order, { deadlineMs: 1 });
    assert.ok(r.worstCaseLatencyMs >= 0);
    assert.ok(r.headroomMs === 1 - r.worstCaseLatencyMs);
  }
});

test('property: 30 个随机 DAG（允许共享下游）上，事件模拟与公式闭式完全一致', () => {
  for (let seed = 1; seed <= 30; seed += 1) {
    const raw = randomDag(seed);
    const { topology, order } = prep(raw);
    const bound = computeBound(topology, order, {});
    const sim = simulate(topology, {});
    assert.equal(sim.ok, true, `seed=${seed} 模拟失败：${sim.reason}`);
    assert.equal(sim.observedLatencyMs, bound.worstCaseLatencyMs, `seed=${seed} 延迟不一致`);
    assert.equal(sim.leafAttempts, bound.maxAmplification, `seed=${seed} 放大倍数不一致`);
    assert.ok(sim.wastedAttempts >= bound.wastedAttempts, `seed=${seed} 白做尝试低于下界`);
  }
});

test('property: 随机 DAG 确实含共享下游（否则上一条属性测试是空转的假绿灯）', () => {
  let shared = 0;
  for (let seed = 1; seed <= 30; seed += 1) {
    const raw = randomDag(seed);
    const indeg = new Map();
    for (const node of Object.values(raw.nodes)) {
      for (const c of node.calls) indeg.set(c.to, (indeg.get(c.to) || 0) + 1);
    }
    if ([...indeg.values()].some((d) => d > 1)) shared += 1;
  }
  assert.ok(shared >= 20, `随机 DAG 里只有 ${shared}/30 个含共享下游，属性测试覆盖不足`);
});
