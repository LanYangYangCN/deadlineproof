import test from 'node:test';
import assert from 'node:assert/strict';
import {
  backoffSum, attemptOffset, firstAttemptAfter, wastedAttempts, satMul, satAdd, SATURATION,
} from '../src/backoff.mjs';

test('backoff: 0 或 1 次尝试没有退避', () => {
  assert.equal(backoffSum(0, 100, 1000), 0);
  assert.equal(backoffSum(1, 100, 1000), 0);
});

test('backoff: base 为 0 时退避恒为 0', () => {
  assert.equal(backoffSum(5, 0, 1000), 0);
});

test('backoff: 未触顶时是等比数列（50/100/200）', () => {
  // 4 次尝试 = 3 次退避：50 + 100 + 200
  assert.equal(backoffSum(4, 50, 400), 350);
});

test('backoff: 触顶后每项都等于 cap', () => {
  // 6 次尝试 = 5 次退避：50+100+200+400+400
  assert.equal(backoffSum(6, 50, 400), 1150);
});

test('backoff: cap 不封顶时是纯指数', () => {
  assert.equal(backoffSum(4, 100, Infinity), 700);
});

test('backoff: cap 小于 base 时每一项都取 cap（逐字实现 min）', () => {
  // min(100,50)=50, min(200,50)=50, min(400,50)=50
  assert.equal(backoffSum(4, 100, 50), 150);
});

test('backoff: 1e9 次尝试不会挂死，且结果精确', () => {
  // 100/200/400/800 未触顶（1500），其余 999999995 项各 1000
  const v = backoffSum(1e9, 100, 1000);
  assert.equal(v, 1500 + 999999995 * 1000);
  assert.ok(Number.isFinite(v));
});

test('backoff: 未封顶的指数退避在大次数下饱和', () => {
  assert.equal(backoffSum(1e6, 100, Infinity), SATURATION);
});

test('backoff: 大次数 + 小 cap 走闭式，结果精确', () => {
  // 1000 次尝试 = 999 次退避：100+200+400+800 之后 995 项都是 1000
  assert.equal(backoffSum(1000, 100, 1000), 1500 + 995 * 1000);
});

test('attemptOffset: 第 1 次尝试偏移为 0', () => {
  assert.equal(attemptOffset(1, 300, 50, 400), 0);
});

test('attemptOffset: 第 3 次 = 2 次超时 + 两次退避', () => {
  assert.equal(attemptOffset(3, 300, 50, 400), 600 + 150);
});

test('wastedAttempts: 截止 500ms 时第 3 次尝试白做', () => {
  // 起点 0/350/750，750 >= 500
  assert.equal(wastedAttempts(0, 3, 300, 50, 100, 500), 1);
});

test('wastedAttempts: 截止足够大时没有白做', () => {
  assert.equal(wastedAttempts(0, 3, 300, 50, 100, 100000), 0);
});

test('wastedAttempts: 起点已经越过截止时全部白做', () => {
  assert.equal(wastedAttempts(900, 3, 300, 50, 100, 500), 3);
});

test('wastedAttempts: 没有截止时间时恒为 0（不猜）', () => {
  assert.equal(wastedAttempts(0, 3, 300, 50, 100, null), 0);
});

test('wastedAttempts 随 attempts 单调不减', () => {
  let prev = 0;
  for (let n = 1; n <= 12; n += 1) {
    const cur = wastedAttempts(0, n, 100, 50, 200, 600);
    assert.ok(cur >= prev, `attempts=${n} 时白做数 ${cur} 小于 attempts=${n - 1} 的 ${prev}`);
    prev = cur;
  }
});

test('firstAttemptAfter 与逐项扫描结果一致（二分不能错）', () => {
  for (const timeout of [10, 100, 333]) {
    for (const base of [0, 5, 50]) {
      for (const cap of [50, 500, Infinity]) {
        for (const attempts of [1, 2, 5, 17]) {
          for (const deadline of [0, 100, 500, 3000]) {
            let expected = null;
            for (let k = 1; k <= attempts; k += 1) {
              if (attemptOffset(k, timeout, base, cap) >= deadline) { expected = k; break; }
            }
            assert.equal(
              firstAttemptAfter(0, attempts, timeout, base, cap, deadline),
              expected,
              `timeout=${timeout} base=${base} cap=${cap} n=${attempts} d=${deadline}`,
            );
          }
        }
      }
    }
  }
});

test('satMul / satAdd 在超界时截断而不是给 Infinity', () => {
  assert.equal(satMul(1e9, 1e9), SATURATION);
  assert.equal(satAdd(SATURATION, 1), SATURATION);
  assert.equal(JSON.stringify({ v: satMul(1e9, 1e9) }).includes('null'), false, 'JSON 里不能出现 null');
});
