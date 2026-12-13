// CLI：只做参数解析与输出，判定逻辑全在 check.mjs。
// 不用 process.exit()：管道里会丢未 flush 的 stdout；只设 process.exitCode。
import { readFileSync } from 'node:fs';
import { relative, basename } from 'node:path';
import { runCheck, runBound, runSimulate, ConfigError, VERSION } from './check.mjs';
import { renderText, renderJson, renderBoundText, renderSimulateText } from './report.mjs';
import { RULES } from './rules.mjs';
import { EXIT } from './verdict.mjs';

const USAGE = `deadlineproof ${VERSION} — 重试/超时预算证明器

用法
  deadlineproof check <topology.json> [--json] [--deadline N] [--strict] [--threshold N]
  deadlineproof bound <topology.json> [--json] [--deadline N]
  deadlineproof simulate <topology.json> [--json] [--deadline N] [--limit N]
  deadlineproof rules [--json]
  deadlineproof --version | --help

说明
  check     在最坏调度下算最坏延迟/放大倍数，跑规则，给结论
  bound     打印每条调用链的耗时与放大倍数（不做判定）
  simulate  用事件驱动模拟独立复算一遍，验证公式给出的上界是紧的
  rules     列出全部规则码

退出码
  0 预算内 / 只有风险提示   1 证明超预算   2 用法或配置错误   3 无法证明（弃权）

topology.json 字段
  entry       必填  入口节点 id
  deadlineMs  可选  客户端截止时间（毫秒）；不写则无法证明预算，退出码 3
  nodes       必填  { 节点id: { fanout, calls } }
  calls[]     必填  { to, timeoutMs, propagatesDeadline, retry, idempotent, method }
  retry       可选  { attempts, backoffMs, backoffMaxMs, jitter, retryOn }
`;

// 子命令表：README 的命令表由对账脚本与本表逐项比对。
export const SUBCOMMANDS = ['check', 'bound', 'simulate', 'rules'];

function intArg(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return { error: `${name} 需要正整数，收到 ${JSON.stringify(value)}` };
  return { value: n };
}

function parseArgs(argv) {
  const out = { cmd: null, file: null, json: false, strict: false, deadlineMs: undefined, threshold: undefined, limit: undefined, bad: null };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--strict') out.strict = true;
    else if (a === '--deadline') {
      const r = intArg(argv[++i], '--deadline');
      if (r.error) out.bad = r.error; else out.deadlineMs = r.value;
    } else if (a === '--threshold') {
      const r = intArg(argv[++i], '--threshold');
      if (r.error) out.bad = r.error; else out.threshold = r.value;
    } else if (a === '--limit') {
      const r = intArg(argv[++i], '--limit');
      if (r.error) out.bad = r.error; else out.limit = r.value;
    } else if (a === '--version' || a === '-v') out.version = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a.startsWith('--')) out.bad = `未知参数 ${a}`;
    else rest.push(a);
  }
  if (rest.length > 0) out.cmd = rest[0];
  if (rest.length > 1) out.file = rest[1];
  if (rest.length > 2) out.bad = `多余的参数 ${rest.slice(2).join(' ')}`;
  return out;
}

function readTopology(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new ConfigError([{ path: file, message: `读不到文件（${err.code || err.message}）` }]);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ConfigError([{ path: file, message: `不是合法 JSON：${err.message}` }]);
  }
}

/**
 * 报告里显示哪个路径。
 *
 * 用 relative() 是为了不让输出里出现本机绝对路径（贴进 issue 时不泄漏目录结构），
 * 但当文件在当前目录之外时 relative() 会产出 `../../../../var/folders/...` ——
 * 比原路径更难读，而且照样把目录结构透出来了。这种情况只显示文件名。
 */
function displayPath(file) {
  const rel = relative(process.cwd(), file);
  if (!rel || rel.startsWith('..')) return basename(file);
  return rel;
}

export function main(argv) {
  const args = parseArgs(argv);

  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    return EXIT.OK;
  }
  if (args.help || (!args.cmd && !args.bad)) {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }
  if (args.bad) {
    process.stderr.write(`${args.bad}\n\n${USAGE}`);
    return EXIT.USAGE;
  }
  if (!SUBCOMMANDS.includes(args.cmd)) {
    process.stderr.write(`未知子命令 ${args.cmd}\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  if (args.cmd === 'rules') {
    const rules = Object.values(RULES).sort((a, b) => a.id.localeCompare(b.id));
    if (args.json) process.stdout.write(renderJson(rules));
    else for (const r of rules) process.stdout.write(`${r.id}  ${r.severity.padEnd(8)} ${r.title}\n`);
    return EXIT.OK;
  }

  if (!args.file) {
    process.stderr.write(`缺少 topology.json\n\n${USAGE}`);
    return EXIT.USAGE;
  }

  const opts = {
    input: displayPath(args.file),
    deadlineMs: args.deadlineMs,
    strict: args.strict,
    amplificationThreshold: args.threshold,
    attemptLimit: args.limit,
  };

  try {
    const raw = readTopology(args.file);
    if (args.cmd === 'check') {
      const report = runCheck(raw, opts);
      process.stdout.write(args.json ? renderJson(report) : renderText(report));
      return report.exitCode;
    }
    if (args.cmd === 'bound') {
      const result = runBound(raw, opts);
      process.stdout.write(args.json ? renderJson(result) : renderBoundText(result));
      return EXIT.OK;
    }
    const result = runSimulate(raw, opts);
    process.stdout.write(args.json ? renderJson(result) : renderSimulateText(result));
    if (!result.simulation.ok) return EXIT.INSUFFICIENT;
    return result.attainsBound ? EXIT.OK : EXIT.INSUFFICIENT;
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`配置错误：${err.message}\n`);
      return EXIT.USAGE;
    }
    process.stderr.write(`内部错误：${err && err.message ? err.message : String(err)}\n`);
    return EXIT.USAGE;
  }
}
