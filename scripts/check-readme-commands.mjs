#!/usr/bin/env node
/**
 * README 命令实跑体检 —— 找出「文档里写了、但实际跑不通」的命令。
 *
 * 起因：ctxguard 的 `npm run bench`（README 文档化了）因为一行语法上不存在的
 * 模板字面量，报 "Missing } in template expression"。136 个测试全绿，因为没有任何
 * 测试覆盖那个脚本 —— 它从来没被成功执行过。
 *
 * ── 五条判定纪律（每一条都来自一次误判） ──────────────────────────
 *
 * 1. **非零退出码 ≠ 失败**。本工具的契约就是「发现问题 → 退出码 1」、
 *    「证据不足 → 退出码 3」，`check examples/fixtures/unbounded-hop.json` 就该退 3。
 *    真正的失败信号是**未捕获异常**（栈回溯 / SyntaxError / 模块找不到）。
 *
 * 2. **输入不存在的命令要单独归类**，不能算失败。README 里的 `--base schema.sql`
 *    可能是让读者自己准备的示例输入。但**入口脚本**不存在不算「自备输入」，那是文档错误。
 *
 * 3. **必须在临时副本里跑**。`npm run mutate` 会复制整个项目再改，直接在仓库里跑
 *    会污染工作区。
 *
 * 4. **退出码要单独取**。`node x.mjs | tail -1; echo $?` 拿到的是 tail 的退出码。
 *
 * 5. **doctest 风格的 `$ ` 前缀要剥掉**，否则会把所有示例命令漏掉，体检报「0 条命令」的假绿灯。
 */
import { readFileSync, existsSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/** 长驻 / 交互 / 有副作用 / 会递归的命令，不盲目跑。 */
const SKIP_WORDS = new Set([
  'serve', 'dev', 'start', 'watch', 'login', 'publish', 'push', 'deploy',
  'install', 'add', 'remove', 'rm', 'uninstall', 'link',
  'check:readme', // 体检脚本自己：放进 README 会被复制到临时目录再跑一遍 → 无限递归
]);

const TIMEOUT_MS = 180_000;

const CRASH = [
  /SyntaxError/, /ReferenceError/, /TypeError/, /RangeError/,
  /Cannot find module/, /ERR_MODULE_NOT_FOUND/, /ERR_UNKNOWN_BUILTIN_MODULE/,
  /\n\s+at\s+\S+/, /Command failed/, /npm error code/,
];

function joinContinuations(lines) {
  const out = [];
  let buf = '';
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) continue;
    if (t.endsWith('\\')) { buf += `${t.slice(0, -1).trim()} `; continue; }
    buf += t;
    out.push(buf.trim());
    buf = '';
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

const stripComment = (s) => {
  const i = s.search(/\s#/);
  return i >= 0 ? s.slice(0, i).trim() : s.trim();
};
const stripPrompt = (s) => (s.startsWith('$ ') ? s.slice(2).trim() : s);
const PLACEHOLDER = /(\.\.\.|<[^>]*>|\$\{[^}]*\})/;

function fileArgsOf(cmd) {
  const args = cmd.split(/\s+/);
  const files = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--')) {
      const next = args[i + 1];
      if (next && /\.(json|jsonl|md|txt|yaml|yml|mjs|js)$/.test(next)) files.push(next);
      continue;
    }
    if (/\.(json|jsonl|md|txt|yaml|yml|mjs|js)$/.test(a)) files.push(a);
  }
  return files;
}

function extractCommands(readme) {
  const out = [];
  const seen = new Set();
  for (const b of [...readme.matchAll(/```[^\n]*\n([\s\S]*?)```/g)]) {
    for (const raw of joinContinuations(b[1].split('\n'))) {
      const t = stripComment(stripPrompt(raw));
      if (!t || !/^(npm run|npm test|npx |node )/.test(t)) continue;
      if (PLACEHOLDER.test(t)) continue;
      if (seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
  }
  return out;
}

function shouldSkip(cmd) {
  const parts = cmd.split(/\s+/);
  if (parts[0] === 'npx') return true; // 会联网装包，离线环境不可跑
  for (const p of parts) {
    if (p.startsWith('--')) continue;
    if (SKIP_WORDS.has(p)) return true;
  }
  return false;
}

/** 入口脚本是否存在：命令里第一个 .mjs/.js 参数。 */
function entryMissing(cmd, dir) {
  const first = cmd.split(/\s+/).find((a) => /\.(mjs|js)$/.test(a));
  if (!first) return false;
  return !existsSync(join(dir, first));
}

function main() {
  const targets = process.argv.slice(2);
  const dirs = targets.length > 0 ? targets.map((t) => resolve(t)) : [ROOT];
  const problems = [];
  let ran = 0;
  let skipped = 0;
  const missingInputs = [];

  for (const dir of dirs) {
    const readmePath = join(dir, 'README.md');
    if (!existsSync(readmePath)) {
      problems.push({ dir, cmd: 'README.md', reason: 'README.md 不存在' });
      continue;
    }
    const commands = extractCommands(readFileSync(readmePath, 'utf8')).filter((c) => {
      if (shouldSkip(c)) { skipped += 1; return false; }
      return true;
    });
    if (commands.length === 0) {
      problems.push({ dir, cmd: '(none)', reason: '没有从 README 里提取到任何命令（假绿灯）' });
      continue;
    }

    const tmp = mkdtempSync(join(tmpdir(), 'readme-check-'));
    cpSync(dir, tmp, { recursive: true, filter: (src) => !src.includes('/.git') });
    try {
      for (const cmd of commands) {
        if (entryMissing(cmd, tmp)) {
          problems.push({ dir, cmd, reason: '入口脚本不存在（文档错误，不是自备输入）' });
          continue;
        }
        const missing = fileArgsOf(cmd).filter((f) => !existsSync(join(tmp, f)));
        if (missing.length > 0) {
          missingInputs.push({ cmd, missing });
          continue;
        }
        const r = spawnSync(cmd, { cwd: tmp, shell: true, encoding: 'utf8', timeout: TIMEOUT_MS, env: { ...process.env, NO_COLOR: '1' } });
        ran += 1;
        const out = `${r.stdout || ''}${r.stderr || ''}`;
        if (r.error) {
          problems.push({ dir, cmd, reason: `无法执行：${r.error.message}` });
          continue;
        }
        const crashed = CRASH.some((re) => re.test(out));
        if (crashed) problems.push({ dir, cmd, reason: `未捕获异常（退出码 ${r.status}）` });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  process.stdout.write(`readme: 实跑 ${ran} 条命令，跳过 ${skipped} 条，自备输入 ${missingInputs.length} 条\n`);
  for (const m of missingInputs) process.stdout.write(`  · 自备输入（未跑）：${m.cmd}  缺 ${m.missing.join(', ')}\n`);
  if (problems.length === 0) {
    process.stdout.write('  全部命令零崩溃\n');
  } else {
    process.stdout.write(`  ${problems.length} 个问题\n`);
    for (const p of problems) process.stdout.write(`  ✗ ${p.cmd} — ${p.reason}\n`);
    process.exitCode = 1;
  }
}

main();
