#!/usr/bin/env node
/**
 * 并发压测：4 路并发 × 3 轮跑测试，外加 CLI 输出逐字节一致性。
 *
 * 为什么需要：低负载单线程跑 25 次全绿、4 并发第 1 轮就挂的情况在本项目族里
 * 出现过多次（临时目录竞争、共享缓存、时间依赖）。并发下的偶发失败必须在
 * 交付前复现出来，不能等用户报。
 */
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LANES = 4;
const ROUNDS = 3;

function runOnce() {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['--test'], { cwd: ROOT });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      const m = out.match(/^# fail (\d+)/m);
      const t = out.match(/^# tests (\d+)/m);
      resolvePromise({ code, fails: m ? Number(m[1]) : null, tests: t ? Number(t[1]) : null });
    });
  });
}

function cli(args) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['bin/deadlineproof.mjs', ...args], { cwd: ROOT });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolvePromise({ code, out }));
  });
}

async function main() {
  let failures = 0;
  for (let round = 1; round <= ROUNDS; round += 1) {
    const results = await Promise.all(Array.from({ length: LANES }, () => runOnce()));
    const bad = results.filter((r) => r.code !== 0 || r.fails !== 0);
    process.stdout.write(`第 ${round} 轮：${LANES} 并发 ${results.length} 次运行，失败 ${bad.length}\n`);
    for (const b of bad) process.stdout.write(`  ✗ code=${b.code} fails=${b.fails} tests=${b.tests}\n`);
    failures += bad.length;
  }

  const a = await cli(['check', 'examples/fixtures/three-tier-naive.json', '--json']);
  const b = await cli(['check', 'examples/fixtures/three-tier-naive.json', '--json']);
  const identical = a.out === b.out && a.code === b.code;
  process.stdout.write(`CLI 两次输出${identical ? '逐字节一致' : '不一致'}\n`);
  if (!identical) failures += 1;

  process.stdout.write(failures === 0 ? 'stress: 全部通过\n' : `stress: ${failures} 次失败\n`);
  if (failures > 0) process.exitCode = 1;
}

main();
