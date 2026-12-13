// 示例输出：跑一遍全部夹具，断言结论正确（不是「能跑通」）。
//
// 断言到枚举值与具体数字：`assert.equal(r.verdict, 'over-budget')` 才有意义，
// `assert.ok(r.verdict)` 这种写法在结论算错时照样绿 —— 本项目族的头号教训。
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck } from '../src/check.mjs';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

// 手算过的期望值：改实现导致结论漂移，demo 必须当场失败。
const EXPECT = {
  'three-tier-naive.json': { verdict: 'over-budget', exitCode: 1, latency: 2550, amp: 6, rules: ['DL002', 'DL003'] },
  'three-tier-propagating.json': { verdict: 'at-risk', exitCode: 0, latency: 1050, amp: 9, rules: ['DL004'] },
  'aws-sdk-standard.json': { verdict: 'over-budget', exitCode: 1, latency: 3300, amp: 3, rules: ['DL002'] },
  'non-idempotent-post.json': { verdict: 'over-budget', exitCode: 1, latency: 1800, amp: 3, rules: ['DL005'] },
  'synchronized-herd.json': { verdict: 'at-risk', exitCode: 0, latency: 1500, amp: 4, rules: ['DL006'] },
  'parallel-fanout.json': { verdict: 'within-budget', exitCode: 0, latency: 800, amp: 2, rules: [] },
  'wasted-retries.json': { verdict: 'over-budget', exitCode: 1, latency: 1050, amp: 3, rules: ['DL009'] },
  'unbounded-hop.json': { verdict: 'unprovable', exitCode: 3, latency: null, amp: 1, rules: ['DL001'] },
};

// 补齐到 n 列；即使内容已经超过 n 也至少留 1 个空格，否则两列会粘在一起
// （three-tier-propagating.json 27 列 > 26 时曾经输出 `...jsonat-risk`）。
const pad = (s, n) => s + ' '.repeat(Math.max(1, n - [...s].reduce((a, c) => a + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0)));

let bad = 0;
process.stdout.write(`${pad('夹具', 26)}${pad('结论', 16)}${pad('延迟', 10)}${pad('放大', 6)}规则\n`);
for (const [file, want] of Object.entries(EXPECT)) {
  const raw = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const r = runCheck(raw, {});
  const ids = [...new Set(r.findings.map((f) => f.id))].sort();
  const problems = [];
  if (r.verdict !== want.verdict) problems.push(`结论 ${r.verdict} ≠ ${want.verdict}`);
  if (r.exitCode !== want.exitCode) problems.push(`退出码 ${r.exitCode} ≠ ${want.exitCode}`);
  if (r.budget.worstCaseLatencyMs !== want.latency) problems.push(`延迟 ${r.budget.worstCaseLatencyMs} ≠ ${want.latency}`);
  if (r.budget.maxAmplification !== want.amp) problems.push(`放大 ${r.budget.maxAmplification} ≠ ${want.amp}`);
  for (const id of want.rules) if (!ids.includes(id)) problems.push(`缺 ${id}`);
  process.stdout.write(`${pad(file, 26)}${pad(r.verdict, 16)}${pad(String(r.budget.worstCaseLatencyMs), 10)}${pad(`${r.budget.maxAmplification}×`, 6)}${ids.join(',') || '-'}\n`);
  for (const p of problems) {
    process.stdout.write(`  ✗ ${p}\n`);
    bad += 1;
  }
}

const unknown = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('bad-') && !Object.hasOwn(EXPECT, f));
if (unknown.length > 0) {
  process.stdout.write(`  ✗ 有夹具没有期望值：${unknown.join(', ')}\n`);
  bad += 1;
}

process.stdout.write(bad === 0 ? '\ndemo: 8 个夹具的结论全部符合手算预期\n' : `\ndemo: ${bad} 处不符合预期\n`);
if (bad > 0) process.exitCode = 1;
