import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'bin', 'deadlineproof.mjs');
const run = (...args) => spawnSync(process.execPath, [bin, ...args], { cwd: root, encoding: 'utf8' });
const fixture = (name) => join('examples', 'fixtures', name);

test('cli: --version 输出版本号且退出 0', () => {
  const r = run('--version');
  assert.equal(r.status, 0);
  assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test('cli: --help 退出 0 并给出用法', () => {
  const r = run('--help');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /用法/);
});

test('cli: 不带参数打印用法且退出 0', () => {
  const r = run();
  assert.equal(r.status, 0);
  assert.match(r.stdout, /deadlineproof/);
});

test('cli: 未知子命令退出 2', () => {
  const r = run('frobnicate');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /未知子命令/);
});

test('cli: 未知参数退出 2', () => {
  const r = run('check', fixture('parallel-fanout.json'), '--nope');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /未知参数/);
});

test('cli: 缺少文件参数退出 2', () => {
  assert.equal(run('check').status, 2);
});

test('cli: 文件不存在退出 2 且说明原因', () => {
  const r = run('check', 'examples/fixtures/nope.json');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /读不到文件/);
});

test('cli: 非法 JSON 退出 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deadlineproof-'));
  const file = join(dir, 'broken.json');
  writeFileSync(file, '{ not json');
  try {
    const r = run('check', file);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /不是合法 JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: check 超预算时退出 1，文本含结论与规则码', () => {
  const r = run('check', fixture('three-tier-naive.json'));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /结论/);
  assert.match(r.stdout, /DL002/);
});

test('cli: check --json 是合法 JSON 且带退出码字段', () => {
  const r = run('check', fixture('three-tier-naive.json'), '--json');
  assert.equal(r.status, 1);
  const data = JSON.parse(r.stdout);
  assert.equal(data.verdict, 'over-budget');
  assert.equal(data.exitCode, 1);
  assert.ok(Array.isArray(data.findings));
});

test('cli: 缺超时的夹具退出 3（不是 1）', () => {
  const r = run('check', fixture('unbounded-hop.json'));
  assert.equal(r.status, 3);
  assert.match(r.stdout, /unprovable/);
});

test('cli: rules 列出全部规则码', () => {
  const r = run('rules');
  assert.equal(r.status, 0);
  const ids = r.stdout.trim().split('\n').map((l) => l.split(/\s+/)[0]);
  assert.equal(ids.length, 9);
  assert.deepEqual(ids, [...ids].sort());
});

test('cli: rules --json 是数组且每项有 summary', () => {
  const data = JSON.parse(run('rules', '--json').stdout);
  assert.equal(data.length, 9);
  for (const r of data) assert.ok(r.summary.length > 0);
});

test('cli: bound --json 给出调用链', () => {
  const r = run('bound', fixture('three-tier-propagating.json'), '--json');
  assert.equal(r.status, 0);
  const data = JSON.parse(r.stdout);
  assert.ok(data.chains.chains.length >= 1);
  assert.equal(data.budget.maxAmplification, 9);
});

test('cli: simulate --json 给出 attainsBound=true', () => {
  const r = run('simulate', fixture('three-tier-propagating.json'), '--json');
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).attainsBound, true);
});

test('cli: simulate 对缺超时的夹具退出 3', () => {
  assert.equal(run('simulate', fixture('unbounded-hop.json')).status, 3);
});

test('cli: --deadline 需要正整数', () => {
  assert.equal(run('check', fixture('parallel-fanout.json'), '--deadline', '0').status, 2);
  assert.equal(run('check', fixture('parallel-fanout.json'), '--deadline', 'abc').status, 2);
});

test('cli: --deadline 覆盖后能改变结论', () => {
  const loose = run('check', fixture('parallel-fanout.json'), '--json');
  assert.equal(loose.status, 0);
  const tight = run('check', fixture('parallel-fanout.json'), '--deadline', '500', '--json');
  assert.equal(tight.status, 1);
});

test('cli: --strict 让只有风险提示的配置退出 1', () => {
  assert.equal(run('check', fixture('synchronized-herd.json')).status, 0);
  assert.equal(run('check', fixture('synchronized-herd.json'), '--strict').status, 1);
});

test('cli: 配置错误退出 2 且不打印半截报告', () => {
  const r = run('check', fixture('bad-cycle.json'));
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /配置错误/);
});

test('cli: 列内容超宽时也要留空格，不能把两列粘在一起', () => {
  // 真踩过的 bug：补齐函数用 Math.max(0, n - width)，内容超过列宽时补 0 个空格，
  // 于是「余量」和「链路」两列粘成 `-9999999998gw → leaf`（demo 里也粘过 `...jsonat-risk`）。
  const dir = mkdtempSync(join(tmpdir(), 'dp-pad-'));
  try {
    const file = join(dir, 'wide.json');
    writeFileSync(file, JSON.stringify({
      version: 1, entry: 'gw', deadlineMs: 1,
      nodes: { gw: { calls: [{ to: 'leaf', timeoutMs: 9999999999 }] }, leaf: { calls: [] } },
    }));
    const r = run('bound', file);
    assert.equal(r.status, 0);
    // 余量 -9999999998 占 11 列 > 10 列表头，后面必须还有空白再接链路
    assert.match(r.stdout, /-9999999998\s+gw → leaf/, '超宽余量与链路粘在一起了');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: 管道被提前关闭（| head）不能崩出栈回溯', () => {
  // 下游只读几行就关管道时 stdout 会 EPIPE。不接住就是一个未捕获的 error 事件，
  // CI 里看到的是「工具崩了」，实际只是 head 不看了。
  //
  // 必须造出超过管道缓冲（64KB）的输出：输出很小时进程在 head 关闭之前就写完了，
  // 拿不到 EPIPE，测试会假绿。这里 800 个并行调用 → 约 400KB 报告。
  const dir = mkdtempSync(join(tmpdir(), 'dp-epipe-'));
  try {
    const nodes = { gw: { calls: [] } };
    for (let i = 0; i < 800; i += 1) {
      nodes.gw.calls.push({ to: `n${i}`, timeoutMs: 10, retry: { attempts: 5, backoffMs: 10, jitter: false } });
      nodes[`n${i}`] = { calls: [] };
    }
    const file = join(dir, 'big.json');
    writeFileSync(file, JSON.stringify({ version: 1, entry: 'gw', deadlineMs: 100000, nodes }));

    const r = spawnSync('/bin/sh', ['-c', `"${process.execPath}" "${bin}" check "${file}" | head -2`], {
      cwd: root, encoding: 'utf8',
    });
    assert.equal(r.stderr.includes('EPIPE'), false, `EPIPE 泄漏到 stderr：${r.stderr.slice(0, 200)}`);
    assert.equal(r.stderr.includes('Unhandled'), false, '管道关闭导致未捕获异常');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: 目录外的输入只显示文件名，不泄漏 ../../.. 这种逃逸路径', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dp-out-'));
  try {
    const file = join(dir, 'outside.json');
    writeFileSync(file, JSON.stringify({ version: 1, entry: 'a', deadlineMs: 100, nodes: { a: { calls: [] } } }));
    const r = run('check', file);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /输入\s+outside\.json/, '目录外文件应只显示文件名');
    assert.equal(r.stdout.includes('..'), false, `输出里出现了逃逸路径：${r.stdout.split('\n')[1]}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
