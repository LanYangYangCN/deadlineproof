import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBound, callDuration, perAttemptMs, UNBOUNDED } from '../src/bound.mjs';
import { chain, prep } from './helpers.mjs';

const boundOf = (raw, opts = {}) => {
  const { topology, order } = prep(raw);
  return computeBound(topology, order, opts);
};

test('bound: 单跳 = 尝试次数 × 超时 + 退避', () => {
  const b = boundOf(chain('a', [{ to: 'b', timeoutMs: 300, attempts: 3, backoffMs: 50, backoffMaxMs: 400 }], { deadlineMs: 5000 }));
  assert.equal(b.worstCaseLatencyMs, 3 * 300 + 150);
  assert.equal(b.maxAmplification, 3);
});

test('bound: 父超时比子链路短时，每次尝试只等到父超时', () => {
  // 子链路 2×600+100=1300，父超时 800 → 每次尝试 800
  const raw = chain('a', [
    { to: 'b', timeoutMs: 800, attempts: 3, backoffMs: 50, backoffMaxMs: 400 },
    { to: 'c', timeoutMs: 600, attempts: 2, backoffMs: 100, backoffMaxMs: 400 },
  ], { deadlineMs: 5000 });
  const b = boundOf(raw);
  assert.equal(b.worstCaseLatencyMs, 3 * 800 + 150);
  assert.equal(b.calls[1].durationMs, 1300);
});

test('bound: 子链路比父超时短时，每次尝试只等到子返回（不重复计时）', () => {
  // 子链路 600，父超时 800 → 每次尝试 600，而不是 800
  const raw = chain('a', [
    { to: 'b', timeoutMs: 800, attempts: 3, backoffMs: 50, backoffMaxMs: 400 },
    { to: 'c', timeoutMs: 600 },
  ], { deadlineMs: 5000 });
  const b = boundOf(raw);
  assert.equal(b.worstCaseLatencyMs, 3 * 600 + 150);
});

test('bound: 串行节点把各跳耗时相加', () => {
  const raw = {
    entry: 'a',
    deadlineMs: 5000,
    nodes: {
      a: { calls: [{ to: 'b', timeoutMs: 100 }, { to: 'c', timeoutMs: 200 }] },
      b: { calls: [] },
      c: { calls: [] },
    },
  };
  assert.equal(boundOf(raw).worstCaseLatencyMs, 300);
});

test('bound: 并行节点取最慢的一支', () => {
  const raw = {
    entry: 'a',
    deadlineMs: 5000,
    nodes: {
      a: { fanout: 'parallel', calls: [{ to: 'b', timeoutMs: 100 }, { to: 'c', timeoutMs: 300 }] },
      b: { calls: [] },
      c: { calls: [] },
    },
  };
  const b = boundOf(raw);
  assert.equal(b.worstCaseLatencyMs, 300);
  assert.equal(b.latencyWitness.length, 1);
  assert.equal(b.latencyWitness[0].to, 'c');
});

test('bound: 放大倍数是路径上 attempts 的乘积', () => {
  const raw = chain('a', [
    { to: 'b', timeoutMs: 100, attempts: 3 },
    { to: 'c', timeoutMs: 100, attempts: 2 },
  ], { deadlineMs: 5000 });
  const b = boundOf(raw);
  assert.equal(b.maxAmplification, 6);
  assert.deepEqual(b.amplificationPath, ['a', 'b', 'c']);
});

test('bound: 放大倍数取所有分支里的最大值', () => {
  const raw = {
    entry: 'a',
    deadlineMs: 5000,
    nodes: {
      a: { fanout: 'parallel', calls: [{ to: 'x', timeoutMs: 100, retry: { attempts: 2 } }, { to: 'y', timeoutMs: 100, retry: { attempts: 3 } }] },
      x: { calls: [{ to: 'lx', timeoutMs: 100 }] },
      y: { calls: [{ to: 'ly', timeoutMs: 100 }] },
      lx: { calls: [] },
      ly: { calls: [] },
    },
  };
  const b = boundOf(raw);
  assert.equal(b.maxAmplification, 3);
  assert.equal(b.leafId, 'ly');
  assert.deepEqual(b.amplificationPath, ['a', 'y', 'ly']);
});

test('bound: 串行节点的第二个调用起点是第一个调用的耗时', () => {
  const raw = {
    entry: 'a',
    deadlineMs: 5000,
    nodes: {
      a: { calls: [{ to: 'b', timeoutMs: 100 }, { to: 'c', timeoutMs: 200 }] },
      b: { calls: [] },
      c: { calls: [] },
    },
  };
  const b = boundOf(raw);
  assert.equal(b.calls[1].startOffsetMs, 100);
});

test('bound: 并行节点的所有子调用起点相同', () => {
  const raw = {
    entry: 'a',
    deadlineMs: 5000,
    nodes: {
      a: { fanout: 'parallel', calls: [{ to: 'b', timeoutMs: 100 }, { to: 'c', timeoutMs: 300 }] },
      b: { calls: [] },
      c: { calls: [] },
    },
  };
  const b = boundOf(raw);
  assert.deepEqual(b.calls.map((c) => c.startOffsetMs), [0, 0]);
});

test('bound: 白做尝试按最早起点算（宁漏不误报）', () => {
  // 起点 0，超时 300，退避 50/100：0/350/750，截止 500 → 第 3 次白做
  const b = boundOf(chain('a', [{ to: 'b', timeoutMs: 300, attempts: 3, backoffMs: 50, backoffMaxMs: 100 }], { deadlineMs: 500 }));
  assert.equal(b.wastedAttempts, 1);
});

test('bound: 叶子节点对父节点是无上界（靠父超时兜底）', () => {
  assert.equal(UNBOUNDED, Infinity);
  assert.equal(perAttemptMs({ timeoutMs: 500 }, UNBOUNDED), 500);
  assert.equal(callDuration({ timeoutMs: 500, attempts: 2, backoffMs: 0, backoffMaxMs: Infinity }, UNBOUNDED), 1000);
});

test('bound: 入口自己就是叶子时延迟为 0', () => {
  const b = boundOf({ entry: 'a', deadlineMs: 100, nodes: { a: { calls: [] } } });
  assert.equal(b.worstCaseLatencyMs, 0);
});

test('bound: 缺超时 → unprovable，且不产出任何数字', () => {
  const b = boundOf({ entry: 'a', deadlineMs: 100, nodes: { a: { calls: [{ to: 'b' }] }, b: { calls: [] } } });
  assert.equal(b.unprovable, true);
  assert.equal(b.worstCaseLatencyMs, null);
  assert.deepEqual(b.missingTimeout, [{ from: 'a', to: 'b' }]);
});

test('bound: 巨大 attempts 触发饱和标记而不是 Infinity', () => {
  const b = boundOf(chain('a', [{ to: 'b', timeoutMs: 1e9, attempts: 1e9 }], { deadlineMs: 5000 }));
  assert.equal(b.saturated, true);
  assert.ok(Number.isFinite(b.worstCaseLatencyMs));
  assert.equal(JSON.stringify(b).includes('null,"headroomMs"'), false);
});

test('bound: 全链路传播截止时间且超时 → 标记 truncatedByDeadline', () => {
  const b = boundOf(chain('a', [
    { to: 'b', timeoutMs: 900, attempts: 3, propagatesDeadline: true },
    { to: 'c', timeoutMs: 900, propagatesDeadline: true },
  ], { deadlineMs: 1000 }));
  assert.equal(b.allPropagate, true);
  assert.equal(b.truncatedByDeadline, true);
  assert.ok(b.worstCaseLatencyMs > 1000);
});

test('bound: 有跳不传播时不标 truncatedByDeadline', () => {
  const b = boundOf(chain('a', [
    { to: 'b', timeoutMs: 900, attempts: 3, propagatesDeadline: true },
    { to: 'c', timeoutMs: 900, propagatesDeadline: false },
  ], { deadlineMs: 1000 }));
  assert.equal(b.allPropagate, false);
  assert.equal(b.truncatedByDeadline, false);
});

test('bound: 叶子链枚举带放大倍数与链上耗时', () => {
  const raw = chain('a', [
    { to: 'b', timeoutMs: 100, attempts: 2 },
    { to: 'c', timeoutMs: 50, attempts: 3 },
  ], { deadlineMs: 5000 });
  const b = boundOf(raw);
  assert.equal(b.leaves.chains.length, 1);
  assert.deepEqual(b.leaves.chains[0].path, ['a', 'b', 'c']);
  assert.equal(b.leaves.chains[0].amplification, 6);
  // 父超时 100 会截断子链路（子链路 150），所以链延迟是 2×100 而不是 350
  assert.equal(b.leaves.chains[0].chainLatencyMs, 200);
});

test('bound: 分支多时叶子链按条数截断并标注', () => {
  const nodes = { entry: { fanout: 'parallel', calls: [] } };
  for (let i = 0; i < 300; i += 1) {
    nodes.entry.calls.push({ to: `n${i}`, timeoutMs: 10 });
    nodes[`n${i}`] = { calls: [] };
  }
  const { topology, order } = prep({ entry: 'entry', deadlineMs: 1000, nodes });
  const b = computeBound(topology, order, {});
  assert.equal(b.leaves.chains.length, 200);
  assert.equal(b.leaves.truncated, true);
});

test('bound: headroomMs 为负表示超预算', () => {
  const b = boundOf(chain('a', [{ to: 'b', timeoutMs: 600 }], { deadlineMs: 500 }));
  assert.equal(b.headroomMs, -100);
});

// ---- 共享下游（DAG）的回归网 ----
// 本项目栽过的坑：放大倍数曾只算「最坏单路径乘积」。树拓扑下唯一路径，
// max == sum，所以 144 个用例与全部夹具全绿；一遇到共享下游就变成漏报
// （阈值取 8 时，真实 10 次该报 DL004，公式却只报 6 次 → 结论 within-budget）。

test('bound: 共享下游的放大倍数是所有路径之和，不是最坏单路径', () => {
  // gateway 并行调 orders(2 次) 与 billing(2 次)，两者都调 ledger
  //（orders 调 2 次、billing 调 3 次）。
  // 叶子 ledger 真实收到 2×2 + 2×3 = 10 次请求；只看最坏单路径只能得到 6 次。
  const raw = {
    entry: 'gateway',
    deadlineMs: 5000,
    nodes: {
      gateway: {
        fanout: 'parallel',
        calls: [
          { to: 'orders', timeoutMs: 300, retry: { attempts: 2 } },
          { to: 'billing', timeoutMs: 300, retry: { attempts: 2 } },
        ],
      },
      orders: { calls: [{ to: 'ledger', timeoutMs: 200, retry: { attempts: 2 } }] },
      billing: { calls: [{ to: 'ledger', timeoutMs: 200, retry: { attempts: 3 } }] },
      ledger: { calls: [] },
    },
  };
  const b = boundOf(raw);
  assert.equal(b.maxAmplification, 10, '总数必须是全路径之和');
  assert.equal(b.maxPathAmplification, 6, '最坏单路径要单独给出，不能再冒充总数');
  assert.deepEqual(b.amplificationPath, ['gateway', 'billing', 'ledger']);
  assert.equal(b.amplificationPathCount, 2);
  assert.equal(b.leafId, 'ledger');
});

test('bound: 树拓扑下总放大与最坏单路径相等（所以旧缺陷被树用例完全掩盖）', () => {
  const b = boundOf(chain('a', [
    { to: 'b', timeoutMs: 100, attempts: 3 },
    { to: 'c', timeoutMs: 100, attempts: 2 },
  ], { deadlineMs: 5000 }));
  assert.equal(b.maxAmplification, 6);
  assert.equal(b.maxPathAmplification, 6);
  assert.equal(b.amplificationPathCount, 1);
});

test('bound: 所有叶子都只被打 1 次时 leafId 仍是真的叶子（不是入口）', () => {
  const b = boundOf({
    entry: 'a',
    deadlineMs: 500,
    nodes: { a: { calls: [{ to: 'b', timeoutMs: 100 }] }, b: { calls: [] } },
  });
  assert.equal(b.leafId, 'b');
  assert.equal(b.maxAmplification, 1);
});
