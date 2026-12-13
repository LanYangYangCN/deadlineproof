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
 * 必须是树：DAG 里共享节点会让「模拟的累计尝试数」与「公式的最大路径乘积」
 * 语义不同，那样的不一致不是 bug，会污染这条属性测试。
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
