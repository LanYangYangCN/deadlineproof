import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { simulate } from '../src/simulate.mjs';
import { computeBound } from '../src/bound.mjs';
import { runSimulate } from '../src/check.mjs';
import { chain, prep } from './helpers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// 缺超时的夹具没法模拟，单独断言它被拒；这里只跑能算的。
const fixtures = readdirSync(join(root, 'examples', 'fixtures'))
  .filter((f) => f.endsWith('.json') && !f.startsWith('bad-') && f !== 'unbounded-hop.json');

const simOf = (raw, opts = {}) => {
  const { topology } = prep(raw);
  return simulate(topology, opts);
};

test('simulate: 每个夹具的模拟结果都等于公式值（上界是紧的）', () => {
  for (const f of fixtures) {
    const raw = JSON.parse(readFileSync(join(root, 'examples', 'fixtures', f), 'utf8'));
    const { topology, order } = prep(raw);
    const bound = computeBound(topology, order, {});
    const sim = simulate(topology, {});
    assert.equal(sim.ok, true, `${f} 模拟失败：${sim.reason}`);
    assert.equal(sim.observedLatencyMs, bound.worstCaseLatencyMs, `${f} 延迟对不上`);
    assert.equal(sim.leafAttempts, bound.maxAmplification, `${f} 放大倍数对不上`);
    assert.ok(sim.wastedAttempts >= bound.wastedAttempts, `${f} 白做尝试低于公式下界`);
  }
});

test('simulate: 三层链的叶子请求数等于 attempts 乘积', () => {
  const raw = chain('a', [
    { to: 'b', timeoutMs: 100, attempts: 3 },
    { to: 'c', timeoutMs: 100, attempts: 3 },
  ], { deadlineMs: 100000 });
  const sim = simOf(raw);
  assert.equal(sim.leafAttempts, 9);
  assert.equal(sim.attemptsByNode.b, 3);
  assert.equal(sim.attemptsByNode.c, 9);
});

test('simulate: 并行节点取最慢分支的完成时刻', () => {
  const raw = {
    entry: 'a',
    deadlineMs: 100000,
    nodes: {
      a: { fanout: 'parallel', calls: [{ to: 'b', timeoutMs: 100 }, { to: 'c', timeoutMs: 300 }] },
      b: { calls: [] },
      c: { calls: [] },
    },
  };
  assert.equal(simOf(raw).observedLatencyMs, 300);
});

test('simulate: 入口是叶子时延迟为 0', () => {
  assert.equal(simOf({ entry: 'a', nodes: { a: { calls: [] } } }).observedLatencyMs, 0);
});

test('simulate: 缺超时拒绝模拟，不返回假数字', () => {
  const sim = simOf({ entry: 'a', nodes: { a: { calls: [{ to: 'b' }] }, b: { calls: [] } } });
  assert.equal(sim.ok, false);
  assert.equal(sim.observedLatencyMs, null);
  assert.match(sim.reason, /没有 timeoutMs/);
});

test('simulate: 尝试数超过上限时中止并说明原因', () => {
  const raw = chain('a', [
    { to: 'b', timeoutMs: 1, attempts: 500 },
    { to: 'c', timeoutMs: 1, attempts: 500 },
  ], { deadlineMs: 100000 });
  const sim = simOf(raw, { attemptLimit: 1000 });
  assert.equal(sim.ok, false);
  assert.match(sim.reason, /模拟上限 1000/);
});

test('simulate: runSimulate 对可模拟配置给出 attainsBound=true', () => {
  const raw = chain('a', [{ to: 'b', timeoutMs: 100, attempts: 3, backoffMs: 50 }], { deadlineMs: 100000 });
  const r = runSimulate(raw, {});
  assert.equal(r.attainsBound, true);
  assert.equal(r.simulation.observedLatencyMs, 450);
});

test('simulate: runSimulate 对缺超时给出 attainsBound=null（不是 false）', () => {
  const r = runSimulate({ entry: 'a', nodes: { a: { calls: [{ to: 'b' }] }, b: { calls: [] } } }, {});
  assert.equal(r.attainsBound, null);
  assert.equal(r.simulation.ok, false);
});

test('simulate: 白做尝试是公式下界之上的真实值（重复调用会更多）', () => {
  // 三层链 + 紧截止：外层重试会把内层调用整体推迟，真实白做数 ≥ 公式按最早起点算的下界
  const raw = chain('a', [
    { to: 'b', timeoutMs: 800, attempts: 3, backoffMs: 50, backoffMaxMs: 400 },
    { to: 'c', timeoutMs: 600, attempts: 2, backoffMs: 100, backoffMaxMs: 400 },
  ], { deadlineMs: 2000 });
  const { topology, order } = prep(raw);
  const bound = computeBound(topology, order, {});
  const sim = simulate(topology, {});
  assert.ok(sim.wastedAttempts >= bound.wastedAttempts);
  assert.equal(sim.wastedAttempts, 1, '最坏调度下第 3 次外层调用触发的内层重试落在截止之后');
});
