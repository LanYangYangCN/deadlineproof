#!/usr/bin/env node
import { main } from '../src/cli.mjs';

// 管道被提前关掉时（`deadlineproof check x.json | head -5`、`| grep -q ...`），
// stdout 写入会抛 EPIPE。不接住就是一个未捕获的 'error' 事件 —— 进程带着
// 栈回溯崩掉，在 CI 里看起来像工具本身坏了，实际只是下游不看了。
// 退出码沿用已经算出来的结论（EPIPE 不应该把 over-budget 变成 0）。
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw err;
});

process.exitCode = main(process.argv.slice(2));
