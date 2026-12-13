/**
 * 公开 API 冒烟测试。
 *
 * 为什么需要这个文件：v0.1.0 曾经在 index.mjs 里写 `export { hopLatency }`，
 * 而 bound.mjs 根本没有这个函数 —— 结果是「任何人 import 这个包就立即 SyntaxError」，
 * 但 123 个单元测试全绿，因为它们全都直接 import 子模块，没有一个走公开入口。
 * 入口不测 = 门面塌了也没人知道。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as api from '../src/index.mjs';

const EXPECTED = [
  'normalize', 'topologicalOrder',
  'computeBound', 'callDuration', 'perAttemptMs', 'UNBOUNDED',
  'evaluate', 'RULES', 'AMPLIFICATION_THRESHOLD',
  'judge', 'VERDICTS', 'VERDICT_LABELS', 'EXIT',
  'simulate',
  'runCheck', 'runBound', 'runSimulate', 'ConfigError', 'VERSION',
  'backoffSum', 'wastedAttempts', 'firstAttemptAfter', 'attemptOffset',
];

test('index: 模块能被 import 且导出名与约定完全一致', () => {
  assert.deepEqual(Object.keys(api).sort(), [...EXPECTED].sort());
});

test('index: 每个导出的名字都真的有值（不是 undefined 的占位）', () => {
  for (const k of EXPECTED) assert.notEqual(api[k], undefined, `导出 ${k} 是 undefined`);
});

test('index: 函数类导出都可调用，常量类导出类型正确', () => {
  const fns = ['normalize', 'topologicalOrder', 'computeBound', 'callDuration', 'perAttemptMs',
    'evaluate', 'judge', 'simulate', 'runCheck', 'runBound', 'runSimulate',
    'backoffSum', 'wastedAttempts', 'firstAttemptAfter', 'attemptOffset'];
  for (const k of fns) assert.equal(typeof api[k], 'function', `${k} 应该是函数`);
  assert.equal(typeof api.ConfigError, 'function');
  assert.equal(typeof api.RULES, 'object');
  assert.equal(typeof api.VERDICTS, 'object');
  assert.equal(typeof api.VERSION, 'string');
  assert.equal(api.UNBOUNDED, Infinity);
});

test('index: 走公开入口跑一次完整流程，结果与子模块一致', () => {
  const raw = {
    version: 1,
    entry: 'a',
    deadlineMs: 500,
    nodes: {
      a: { calls: [{ to: 'b', timeoutMs: 100, retry: { attempts: 2, backoffMs: 10, jitter: true } }] },
      b: { calls: [] },
    },
  };
  const r = api.runCheck(raw, {});
  assert.equal(r.verdict, 'within-budget');
  assert.equal(r.exitCode, 0);
  assert.equal(r.budget.worstCaseLatencyMs, 210);
  assert.equal(r.budget.headroomMs, 290);
  assert.deepEqual(r.findings, []);
  // 同一份输入经子模块算出的上界必须与入口一致
  const norm = api.normalize(raw);
  assert.equal(norm.ok, true);
  const order = api.topologicalOrder(norm.topology);
  assert.equal(order.ok, true);
  assert.equal(api.computeBound(norm.topology, order.order).worstCaseLatencyMs, 210);
});

test('index: ConfigError 是 Error 的子类，能带上下文抛出', () => {
  const e = new api.ConfigError([{ path: 'nodes.a', message: '缺 timeoutMs' }]);
  assert.ok(e instanceof Error);
  assert.equal(e.name, 'ConfigError');
  assert.equal(e.errors.length, 1);
  assert.match(e.message, /nodes\.a: 缺 timeoutMs/);
  // 超过 3 条时消息要折叠，不能把 50 条错误全糊在一行
  const many = new api.ConfigError(
    Array.from({ length: 5 }, (_, i) => ({ path: `n${i}`, message: 'x' })),
  );
  assert.match(many.message, /另有 2 处/);
});

test('index: VERSION 与 package.json 一致', async () => {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(api.VERSION, pkg.version);
});
