import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, runBound, ConfigError, VERSION } from '../src/check.mjs';
import { VERDICTS, EXIT } from '../src/verdict.mjs';
import { chain } from './helpers.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name) => JSON.parse(readFileSync(join(root, 'examples', 'fixtures', name), 'utf8'));

test('check: VERSION 与 package.json 一致', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.version, VERSION);
});

test('check: 七个合法夹具的结论与退出码都落在预期上', () => {
  const expect = {
    'three-tier-naive.json': ['over-budget', EXIT.PROBLEM],
    'three-tier-propagating.json': ['at-risk', EXIT.OK],
    'aws-sdk-standard.json': ['over-budget', EXIT.PROBLEM],
    'non-idempotent-post.json': ['over-budget', EXIT.PROBLEM],
    'synchronized-herd.json': ['at-risk', EXIT.OK],
    'parallel-fanout.json': ['within-budget', EXIT.OK],
    'wasted-retries.json': ['over-budget', EXIT.PROBLEM],
    'unbounded-hop.json': ['unprovable', EXIT.INSUFFICIENT],
  };
  for (const [file, [verdict, code]] of Object.entries(expect)) {
    const r = runCheck(fixture(file), {});
    assert.equal(r.verdict, verdict, `${file} 结论错`);
    assert.equal(r.exitCode, code, `${file} 退出码错`);
  }
});

test('check: --strict 把「有风险」升级成失败，但不改变 unprovable', () => {
  const loose = runCheck(fixture('synchronized-herd.json'), {});
  assert.equal(loose.exitCode, EXIT.OK);
  const strict = runCheck(fixture('synchronized-herd.json'), { strict: true });
  assert.equal(strict.verdict, VERDICTS.OVER_BUDGET);
  assert.equal(strict.exitCode, EXIT.PROBLEM);

  const unprovable = runCheck(fixture('unbounded-hop.json'), { strict: true });
  assert.equal(unprovable.exitCode, EXIT.INSUFFICIENT, '证据不足不能被 --strict 变成「证明有问题」');
});

test('check: --deadline 覆盖拓扑里的截止时间', () => {
  const raw = fixture('parallel-fanout.json');
  assert.equal(runCheck(raw, {}).exitCode, EXIT.OK);
  const tight = runCheck(raw, { deadlineMs: 500 });
  assert.equal(tight.deadlineMs, 500);
  assert.equal(tight.verdict, VERDICTS.OVER_BUDGET);
});

test('check: 没写 deadlineMs 时弃权（退出码 3），不是通过', () => {
  const r = runCheck(chain('a', [{ to: 'b', timeoutMs: 100 }]), {});
  assert.equal(r.verdict, VERDICTS.UNPROVABLE);
  assert.equal(r.exitCode, EXIT.INSUFFICIENT);
  assert.match(r.reason, /deadlineMs/);
});

test('check: 环是配置错误，抛 ConfigError 而不是给个数字', () => {
  assert.throws(() => runCheck(fixture('bad-cycle.json'), {}), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /a → b → a/);
    return true;
  });
});

test('check: 字段拼错是配置错误（否则会静默变成无超时）', () => {
  assert.throws(() => runCheck(fixture('bad-typo.json'), {}), (err) => {
    assert.ok(err instanceof ConfigError);
    assert.match(err.message, /timeoutMS/);
    return true;
  });
});

test('check: 注记里必须写明「默认不传播」和「未声明幂等性」', () => {
  // 这两个字段都不写：默认值必须被说出来，读者不能以为「没写就是查过了」。
  const r = runCheck(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 3 }], { deadlineMs: 5000 }), {});
  assert.ok(r.notes.some((n) => n.includes('不传播')));
  assert.ok(r.notes.some((n) => n.includes('幂等')));
});

test('check: 显式声明后不再产生默认值注记', () => {
  const r = runCheck(fixture('three-tier-naive.json'), {});
  assert.equal(r.notes.some((n) => n.includes('不传播')), false);
  assert.equal(r.notes.some((n) => n.includes('幂等')), false);
});

test('check: 全传播 + 超时的配置给出截断注记', () => {
  const raw = chain('a', [
    { to: 'b', timeoutMs: 900, attempts: 3, propagatesDeadline: true },
    { to: 'c', timeoutMs: 900, propagatesDeadline: true },
  ], { deadlineMs: 1000 });
  const r = runCheck(raw, {});
  assert.ok(r.notes.some((n) => n.includes('截断')), '截断必须写进注记，否则读者会以为 1800ms 是墙钟时间');
});

test('check: 预算里的放大倍数与路径自洽', () => {
  const r = runCheck(fixture('three-tier-propagating.json'), {});
  assert.equal(r.budget.maxAmplification, 9);
  assert.deepEqual(r.budget.amplificationPath, ['gateway', 'orders', 'inventory']);
});

test('check: runBound 给每条链的耗时与放大倍数', () => {
  const r = runBound(fixture('parallel-fanout.json'), {});
  assert.equal(r.chains.chains.length, 2);
  const paths = r.chains.chains.map((c) => c.path.join('>'));
  assert.deepEqual(paths.sort(), ['gateway>auth', 'gateway>profile']);
  assert.equal(r.budget.worstCaseLatencyMs, 800);
});

test('check: 结论标签是中文且覆盖全部枚举', () => {
  const seen = new Set();
  for (const f of ['three-tier-naive.json', 'three-tier-propagating.json', 'parallel-fanout.json', 'unbounded-hop.json']) {
    const r = runCheck(fixture(f), {});
    assert.ok(r.verdictLabel.length > 0);
    seen.add(r.verdict);
  }
  assert.ok(seen.has(VERDICTS.OVER_BUDGET));
  assert.ok(seen.has(VERDICTS.AT_RISK));
  assert.ok(seen.has(VERDICTS.WITHIN_BUDGET));
  assert.ok(seen.has(VERDICTS.UNPROVABLE));
});
