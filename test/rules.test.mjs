import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBound } from '../src/bound.mjs';
import { evaluate, RULES, AMPLIFICATION_THRESHOLD } from '../src/rules.mjs';
import { chain, prep } from './helpers.mjs';

const findingsOf = (raw, opts = {}) => {
  const { topology, order } = prep(raw);
  const bound = computeBound(topology, order, opts);
  return evaluate(bound, opts);
};
const ids = (findings) => findings.map((f) => f.id).sort();
const byId = (findings, id) => findings.filter((f) => f.id === id);

test('rules: 规则表结构完整（id 唯一、severity 在枚举内）', () => {
  const list = Object.values(RULES);
  assert.equal(new Set(list.map((r) => r.id)).size, list.length);
  for (const r of list) {
    assert.match(r.id, /^DL\d{3}$/);
    assert.ok(['blocked', 'error', 'warn', 'info'].includes(r.severity), `${r.id} 的 severity 非法`);
    assert.ok(r.title.length > 0 && r.summary.length > 0);
  }
});

test('DL001: 缺超时时只报 DL001，不叠加 DL002', () => {
  const f = findingsOf({ entry: 'a', deadlineMs: 100, nodes: { a: { calls: [{ to: 'b' }] }, b: { calls: [] } } });
  assert.deepEqual(ids(f), ['DL001']);
  assert.equal(f[0].severity, 'blocked');
  assert.deepEqual(f[0].path, ['a', 'b']);
});

test('DL002: 不传播截止时间时最坏延迟超预算', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 600, attempts: 3, propagatesDeadline: false }], { deadlineMs: 1000 }));
  const dl002 = byId(f, 'DL002');
  assert.equal(dl002.length, 1);
  assert.match(dl002[0].detail, /1800ms 超过截止 1000ms（超 800ms）/);
  assert.equal(dl002[0].severity, 'error');
});

test('DL002: 全链路传播截止时间时不报（墙钟会被截断，报了就误报）', () => {
  const f = findingsOf(chain('a', [
    { to: 'b', timeoutMs: 600, attempts: 3, propagatesDeadline: true },
    { to: 'c', timeoutMs: 600, propagatesDeadline: true },
  ], { deadlineMs: 1000 }));
  assert.equal(byId(f, 'DL002').length, 0);
});

test('DL002: 链路上只要有一跳不传播就仍然报', () => {
  const f = findingsOf(chain('a', [
    { to: 'b', timeoutMs: 600, attempts: 3, propagatesDeadline: true },
    { to: 'c', timeoutMs: 600, propagatesDeadline: false },
  ], { deadlineMs: 1000 }));
  assert.equal(byId(f, 'DL002').length, 1);
});

test('DL003: 不传播且耗时越过截止 → 报出多跑的毫秒数', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 900, attempts: 2 }], { deadlineMs: 1000 }));
  const dl003 = byId(f, 'DL003');
  assert.equal(dl003.length, 1);
  assert.match(dl003[0].detail, /1800ms，比截止 1000ms 多跑 800ms/);
});

test('DL003: 传播截止时间的调用不报', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 900, attempts: 2, propagatesDeadline: true }], { deadlineMs: 1000 }));
  assert.equal(byId(f, 'DL003').length, 0);
});

test('DL004: 放大达到阈值才报', () => {
  const at = findingsOf(chain('a', [
    { to: 'b', timeoutMs: 10, attempts: 2 },
    { to: 'c', timeoutMs: 10, attempts: 4 },
  ], { deadlineMs: 100000 }));
  assert.equal(byId(at, 'DL004').length, 1);
  assert.match(byId(at, 'DL004')[0].detail, /放大成 8 次/);

  const under = findingsOf(chain('a', [
    { to: 'b', timeoutMs: 10, attempts: 2 },
    { to: 'c', timeoutMs: 10, attempts: 3 },
  ], { deadlineMs: 100000 }));
  assert.equal(byId(under, 'DL004').length, 0);
});

test('DL004: 阈值可覆盖', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 10, attempts: 3 }], { deadlineMs: 100000 }), { amplificationThreshold: 3 });
  assert.equal(byId(f, 'DL004').length, 1);
  assert.equal(AMPLIFICATION_THRESHOLD, 8);
});

test('DL005: 非幂等 + 超时重试 → error', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 3, method: 'POST', retryOn: ['timeout'] }], { deadlineMs: 100000 }));
  const dl005 = byId(f, 'DL005');
  assert.equal(dl005.length, 1);
  assert.equal(dl005[0].severity, 'error');
  assert.match(dl005[0].detail, /方法 POST 非幂等/);
});

test('DL005: 非幂等但重试条件不含超时 → 降级为 warn', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 3, method: 'POST', retryOn: ['5xx'] }], { deadlineMs: 100000 }));
  const dl005 = byId(f, 'DL005');
  assert.equal(dl005.length, 1);
  assert.equal(dl005[0].severity, 'warn');
});

test('DL005: 幂等调用重试不报', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 3, method: 'GET', retryOn: ['timeout'] }], { deadlineMs: 100000 }));
  assert.equal(byId(f, 'DL005').length, 0);
});

test('DL006: 有退避无抖动 → 报', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 3, backoffMs: 50, jitter: false }], { deadlineMs: 100000 }));
  assert.equal(byId(f, 'DL006').length, 1);
});

test('DL006: 有抖动不报；没有退避也不报', () => {
  const jittered = findingsOf(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 3, backoffMs: 50, jitter: true }], { deadlineMs: 100000 }));
  assert.equal(byId(jittered, 'DL006').length, 0);
  const noBackoff = findingsOf(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 3, backoffMs: 0 }], { deadlineMs: 100000 }));
  assert.equal(byId(noBackoff, 'DL006').length, 0);
});

test('DL007: 退避总时长超过尝试总时长 → 报', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 5, backoffMs: 100, backoffMaxMs: 1000 }], { deadlineMs: 100000 }));
  const dl007 = byId(f, 'DL007');
  assert.equal(dl007.length, 1);
  assert.match(dl007[0].detail, /1500ms > 尝试总计 500ms/);
});

test('DL008: 重试 400 报，408/429 不报', () => {
  const bad = findingsOf(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 2, retryOn: [400] }], { deadlineMs: 100000 }));
  assert.equal(byId(bad, 'DL008').length, 1);
  const ok = findingsOf(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 2, retryOn: [408, 429] }], { deadlineMs: 100000 }));
  assert.equal(byId(ok, 'DL008').length, 0);
});

test('DL009: 截止之后才起跑的尝试被点名', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 300, attempts: 3, backoffMs: 50, backoffMaxMs: 100 }], { deadlineMs: 500 }));
  const dl009 = byId(f, 'DL009');
  assert.equal(dl009.length, 1);
  assert.match(dl009[0].detail, /有 1\/3 次尝试在 500ms 之后才起跑/);
});

test('rules: 没有 deadlineMs 时不报预算类规则', () => {
  const f = findingsOf(chain('a', [{ to: 'b', timeoutMs: 900, attempts: 3 }]));
  assert.equal(byId(f, 'DL002').length, 0);
  assert.equal(byId(f, 'DL003').length, 0);
  assert.equal(byId(f, 'DL009').length, 0);
});

test('rules: 每条 finding 都带 id/severity/title/detail', () => {
  const f = findingsOf(chain('a', [
    { to: 'b', timeoutMs: 900, attempts: 3, backoffMs: 50, method: 'POST', retryOn: ['timeout', 400] },
  ], { deadlineMs: 500 }));
  assert.ok(f.length >= 3);
  for (const x of f) {
    assert.ok(x.id && x.severity && x.title && x.detail);
    assert.ok(Object.hasOwn(RULES, x.id), `未登记的规则码 ${x.id}`);
  }
});
