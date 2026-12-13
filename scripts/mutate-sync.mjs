#!/usr/bin/env node
/**
 * 变异测试：往源码里注入 18 个真实可能的 bug，看测试套件能不能抓住。
 *
 * 为什么必须做：测试全绿有两种可能 —— 代码对，或者测试根本没覆盖。
 * 把代码改坏而测试仍然全绿，说明那片区域是「假绿灯」。
 * 这里注入的每一个变异都对应一次真实的实现错误（第 9 条就是本项目开发时真踩到的）。
 *
 * 做法：整份项目复制到临时目录再改，绝不动工作区。
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const MUTATIONS = [
  {
    label: '父超时不截断子链路（min 退化成直接用超时）',
    file: 'src/bound.mjs',
    find: 'return Math.min(call.timeoutMs, childLatency);',
    replace: 'return call.timeoutMs;',
  },
  {
    label: '算调用耗时时漏掉退避',
    file: 'src/bound.mjs',
    find: 'return satAdd(satMul(call.attempts, per), backoffSum(call.attempts, call.backoffMs, call.backoffMaxMs));',
    replace: 'return satMul(call.attempts, per);',
  },
  {
    label: '共享下游的放大倍数改回「取最坏单路径」（本项目真踩过的 bug）',
    file: 'src/bound.mjs',
    find: 'total.set(call.to, satAdd(total.get(call.to) || 0, add));',
    replace: 'total.set(call.to, Math.max(total.get(call.to) || 0, add));',
  },
  {
    label: '叶子选取改用最坏单路径而不是总放大（共享下游时漏报）',
    file: 'src/bound.mjs',
    find: '  for (const [id, v] of total.entries()) {\n    if (nodes[id].calls.length !== 0) continue;',
    replace: '  for (const [id, v] of amp.entries()) {\n    if (nodes[id].calls.length !== 0) continue;',
  },
  {
    label: '路径条数恒为 1（报告说「1 条路径累计」，把共享下游说没了）',
    file: 'src/bound.mjs',
    find: 'pathCount.set(call.to, Math.min(PATH_COUNT_CAP, (pathCount.get(call.to) || 0) + fromPaths));',
    replace: 'pathCount.set(call.to, 1);',
  },
  {
    label: '退避按 3 倍增长（应为 2 倍）',
    file: 'src/backoff.mjs',
    find: '    term *= 2;',
    replace: '    term *= 3;',
  },
  {
    label: '白做尝试的边界从 >= 改成 >（差一次）',
    file: 'src/backoff.mjs',
    find: '>= deadlineMs;',
    replace: '> deadlineMs;',
  },
  {
    label: '非幂等判定反了（false 改成 true）',
    file: 'src/rules.mjs',
    find: 'call.idempotent === false',
    replace: 'call.idempotent === true',
  },
  {
    label: '把 408/429 也当成不该重试的 4xx',
    file: 'src/rules.mjs',
    find: '&& !RETRYABLE_4XX.includes(v)',
    replace: '',
  },
  {
    label: '不管有没有传播截止时间都报超预算（误报）',
    file: 'src/rules.mjs',
    find: '&& !bound.allPropagate)',
    replace: ')',
  },
  {
    label: '证据不足也返回通过（弃权被吞掉）',
    file: 'src/verdict.mjs',
    find: '      exitCode: EXIT.INSUFFICIENT,\n      reason: blockedFindings',
    replace: '      exitCode: EXIT.OK,\n      reason: blockedFindings',
  },
  {
    label: '叶子节点「立刻完成」而不是等调用方超时（本项目真踩过的 bug）',
    file: 'src/simulate.mjs',
    find: '      onFinish(Infinity);',
    replace: '      onFinish(at);',
  },
  {
    label: '模拟里调用不受自己的超时约束',
    file: 'src/simulate.mjs',
    find: 'const endAt = Math.min(at + call.timeoutMs, childEnd);',
    replace: 'const endAt = childEnd;',
  },
  {
    label: '默认传播截止时间（会让 HTTP 栈静默漏报）',
    file: 'src/model.mjs',
    find: 'const propagates = propagatesDeclared ? c.propagatesDeadline : false;',
    replace: 'const propagates = propagatesDeclared ? c.propagatesDeadline : true;',
  },
  {
    label: '环检测失效（拓扑排序永远报成功）',
    file: 'src/graph.mjs',
    find: '  if (order.length === ids.length) return { ok: true, order, cycle: null };',
    replace: '  return { ok: true, order: [...ids], cycle: null };',
  },
  {
    label: '列补齐下限退回 0（超宽内容会把两列粘在一起）',
    file: 'src/report.mjs',
    find: "  return s + ' '.repeat(Math.max(1, n - width));",
    replace: "  return s + ' '.repeat(Math.max(0, n - width));",
  },
  {
    label: '不接 EPIPE（管道给 head 时带栈回溯崩掉）',
    file: 'bin/deadlineproof.mjs',
    find: "  if (err && err.code === 'EPIPE') process.exit(process.exitCode ?? 0);",
    replace: '  if (false) process.exit(0);',
  },
  {
    label: '目录外输入退回 ../../.. 逃逸路径（泄漏本机目录结构）',
    file: 'src/cli.mjs',
    find: "  if (!rel || rel.startsWith('..')) return basename(file);",
    replace: '  if (false) return basename(file);',
  },
];

function runTests(dir) {
  const r = spawnSync(process.execPath, ['--test'], { cwd: dir, encoding: 'utf8', timeout: 240_000 });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const m = out.match(/^# fail (\d+)/m);
  return { status: r.status, fails: m ? Number(m[1]) : null };
}

function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'deadlineproof-mutate-'));
  const results = [];
  try {
    for (const mut of MUTATIONS) {
      const dir = join(tmp, `m${results.length}`);
      cpSync(ROOT, dir, { recursive: true, filter: (src) => !src.includes('/.git') });
      const path = join(dir, mut.file);
      if (!existsSync(path)) {
        results.push({ ...mut, caught: false, reason: '源文件不存在' });
        continue;
      }
      const before = readFileSync(path, 'utf8');
      if (!before.includes(mut.find)) {
        results.push({ ...mut, caught: false, reason: '变异点已失效（源码变了，请更新变异表）' });
        continue;
      }
      writeFileSync(path, before.replace(mut.find, mut.replace));
      const r = runTests(dir);
      const caught = r.status !== 0 && (r.fails === null || r.fails > 0);
      results.push({ ...mut, caught, reason: caught ? `测试失败 ${r.fails} 个` : '测试仍然全绿（假绿灯）' });
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const missed = results.filter((r) => !r.caught);
  process.stdout.write(`mutate: ${results.length} 个变异，抓住 ${results.length - missed.length} 个\n`);
  for (const r of results) {
    process.stdout.write(`  ${r.caught ? '✓' : '✗'} ${r.label} — ${r.reason}\n`);
  }
  if (missed.length > 0) process.exitCode = 1;
}

main();
