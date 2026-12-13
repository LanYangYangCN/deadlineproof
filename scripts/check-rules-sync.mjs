#!/usr/bin/env node
/**
 * 文档 ↔ 实现对账。9 项检查，**单一问题列表**：全部打印、全部影响退出码。
 *
 * 为什么是单一列表：曾经有项目把「硬失败」和「软问题」分两个数组，只打印前者、
 * 只按前者算退出码 —— 「README 写了代码里不存在的规则码」这种错误查得出但看不见，
 * 脚本还报「全部通过」。
 *
 * 为什么用例数是实跑的：静态数 `test(` 会漏掉循环生成的用例，而且把代码改成
 * 旧数字反而能骗过对账。这里 spawn `node --test` 解析 TAP 的 `# tests N`。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const info = [];

const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const readme = read('README.md');
const pkg = JSON.parse(read('package.json'));

const fail = (check, detail) => problems.push({ check, detail });

function between(text, startMark, endMark) {
  const a = text.indexOf(startMark);
  const b = text.indexOf(endMark);
  if (a === -1 || b === -1 || b < a) return null;
  return text.slice(a + startMark.length, b);
}

// ---- 1. 规则表：README 的规则码集合 == 代码里的规则码集合 ----
{
  const { RULES } = await import('../src/rules.mjs');
  const codeIds = new Set(Object.keys(RULES));
  const block = between(readme, '<!-- rules:start -->', '<!-- rules:end -->');
  if (!block) {
    fail('规则表', 'README 里找不到 rules 锚点块');
  } else {
    const docIds = new Set([...block.matchAll(/^\|\s*(DL\d{3})\s*\|/gm)].map((m) => m[1]));
    for (const id of codeIds) if (!docIds.has(id)) fail('规则表', `代码有 ${id}，README 没有`);
    for (const id of docIds) if (!codeIds.has(id)) fail('规则表', `README 有 ${id}，代码没有`);
    info.push(`规则 ${codeIds.size} 条`);
  }
}

// ---- 2. 子命令表：README == cli.SUBCOMMANDS ----
{
  const { SUBCOMMANDS } = await import('../src/cli.mjs');
  const block = between(readme, '<!-- subcommands:start -->', '<!-- subcommands:end -->');
  if (!block) {
    fail('子命令表', 'README 里找不到 subcommands 锚点块');
  } else {
    const docCmds = new Set([...block.matchAll(/^\|\s*([a-z][a-z-]*)\s*\|/gm)].map((m) => m[1]));
    for (const c of SUBCOMMANDS) if (!docCmds.has(c)) fail('子命令表', `cli 有 ${c}，README 没有`);
    for (const c of docCmds) if (!SUBCOMMANDS.includes(c)) fail('子命令表', `README 有 ${c}，cli 没有`);
    info.push(`子命令 ${SUBCOMMANDS.length} 个`);
  }
}

// ---- 3. 用例数：实跑 node --test ----
{
  const r = spawnSync(process.execPath, ['--test'], { cwd: ROOT, encoding: 'utf8', timeout: 240_000 });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const m = out.match(/^# tests (\d+)/m);
  if (!m) {
    fail('用例数', 'node --test 没有输出 TAP 统计，无法对账');
  } else {
    const actual = Number(m[1]);
    const doc = readme.match(/用例：\*\*(\d+)\*\*/);
    if (!doc) fail('用例数', 'README 里找不到「用例：**N**」');
    else if (Number(doc[1]) !== actual) fail('用例数', `README 写 ${doc[1]}，实跑 ${actual}`);
    else info.push(`用例 ${actual} 个（实跑）`);
  }
}

// ---- 4. 公开导出数 ----
{
  const mod = await import('../src/index.mjs');
  const actual = Object.keys(mod).length;
  const doc = readme.match(/公开导出：\*\*(\d+)\*\*/);
  if (!doc) fail('导出数', 'README 里找不到「公开导出：**N**」');
  else if (Number(doc[1]) !== actual) fail('导出数', `README 写 ${doc[1]}，实测 ${actual}`);
  else info.push(`公开导出 ${actual} 个`);
}

// ---- 5. src 模块数 ----
{
  const actual = readdirSync(join(ROOT, 'src')).filter((f) => f.endsWith('.mjs')).length;
  const doc = readme.match(/src 模块：\*\*(\d+)\*\*/);
  if (!doc) fail('模块数', 'README 里找不到「src 模块：**N**」');
  else if (Number(doc[1]) !== actual) fail('模块数', `README 写 ${doc[1]}，实测 ${actual}`);
  else info.push(`src 模块 ${actual} 个`);
}

// ---- 6. 退出码集合：代码用到的 == README 声明的 ----
{
  const { EXIT } = await import('../src/verdict.mjs');
  const codeSet = new Set(Object.values(EXIT));
  const cliSrc = read('src/cli.mjs');
  for (const m of cliSrc.matchAll(/return (\d);/g)) codeSet.add(Number(m[1]));
  const doc = readme.match(/退出码：([\d\s/]+)/);
  if (!doc) {
    fail('退出码', 'README 里找不到「退出码：0 / 1 / 2 / 3」');
  } else {
    const docSet = new Set((doc[1].match(/\d/g) || []).map(Number));
    for (const c of codeSet) if (!docSet.has(c)) fail('退出码', `代码用到 ${c}，README 没声明`);
    for (const c of docSet) if (!codeSet.has(c)) fail('退出码', `README 声明 ${c}，代码没用`);
    info.push(`退出码 {${[...codeSet].sort().join(',')}}`);
  }
}

// ---- 7. 零运行时依赖 ----
{
  const deps = Object.keys(pkg.dependencies || {});
  if (deps.length > 0) fail('零依赖', `package.json 声明了运行时依赖：${deps.join(', ')}`);
  else info.push('零运行时依赖');
}

// ---- 8. 版本号：package.json == check.VERSION == README ----
{
  const { VERSION } = await import('../src/check.mjs');
  if (pkg.version !== VERSION) fail('版本号', `package.json=${pkg.version}，代码=${VERSION}`);
  else if (!readme.includes(`deadlineproof ${VERSION}`)) fail('版本号', `README 没有出现 deadlineproof ${VERSION}`);
  else info.push(`版本 ${VERSION}`);
}

// ---- 9. README 不能引用不存在的文件 ----
{
  const paths = new Set([...readme.matchAll(/`((?:src|test|examples|scripts|bin)\/[\w./-]+)`/g)].map((m) => m[1]));
  for (const p of paths) {
    if (!existsSync(join(ROOT, p))) fail('文件引用', `README 引用了不存在的文件 ${p}`);
  }
  if (paths.size) info.push(`README 文件引用 ${paths.size} 个`);
}

if (problems.length === 0) {
  process.stdout.write(`sync: ${info.length} 项全部一致\n`);
  for (const i of info) process.stdout.write(`  ✓ ${i}\n`);
} else {
  process.stdout.write(`sync: ${problems.length} 个问题\n`);
  for (const p of problems) process.stdout.write(`  ✗ [${p.check}] ${p.detail}\n`);
  process.exitCode = 1;
}
