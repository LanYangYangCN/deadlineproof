// 编排层：规范化 → 拓扑排序 → 预算 → 规则 → 结论。
// CLI 只负责参数与输出，所有判定都在这里，测试也只针对这里。

import { normalize } from './model.mjs';
import { topologicalOrder } from './graph.mjs';
import { computeBound } from './bound.mjs';
import { evaluate } from './rules.mjs';
import { judge, VERDICTS, VERDICT_LABELS } from './verdict.mjs';
import { simulate } from './simulate.mjs';

export const VERSION = '0.1.1';

export class ConfigError extends Error {
  constructor(errors) {
    const head = errors.slice(0, 3).map((e) => `${e.path}: ${e.message}`).join('；');
    super(errors.length > 3 ? `${head}；另有 ${errors.length - 3} 处` : head);
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

function prepare(raw) {
  const norm = normalize(raw);
  if (!norm.ok) throw new ConfigError(norm.errors);
  const topo = topologicalOrder(norm.topology);
  if (!topo.ok) {
    throw new ConfigError([{ path: '$.nodes', message: `调用图里有环（重试回指或互相调用）：${topo.cycle.join(' → ')}` }]);
  }
  return { topology: norm.topology, order: topo.order, notes: norm.notes };
}

/** 把命令行覆盖项并进拓扑的 deadline。 */
function resolveDeadline(topology, override) {
  if (override === undefined || override === null) return topology.deadlineMs;
  return override;
}

export function runCheck(raw, opts = {}) {
  const prepared = prepare(raw);
  const { topology, order } = prepared;
  const notes = [...prepared.notes];
  const deadlineMs = resolveDeadline(topology, opts.deadlineMs);
  const bound = computeBound(topology, order, { deadlineMs });
  const findings = evaluate(bound, { amplificationThreshold: opts.amplificationThreshold });
  const judged = judge({ findings, deadlineMs, strict: Boolean(opts.strict) });

  if (bound.truncatedByDeadline) {
    notes.push(`全部跳都传播截止时间：墙钟被截断在 ${deadlineMs}ms，公式值 ${bound.worstCaseLatencyMs}ms 里超出的部分是白干的活`);
  }
  if (bound.saturated) notes.push('数值已饱和（≥1e15），真实值更大');

  return {
    tool: 'deadlineproof',
    version: VERSION,
    input: opts.input || null,
    name: topology.name,
    entry: topology.entry,
    deadlineMs,
    verdict: judged.verdict,
    verdictLabel: VERDICT_LABELS[judged.verdict],
    exitCode: judged.exitCode,
    reason: judged.reason,
    budget: {
      worstCaseLatencyMs: bound.worstCaseLatencyMs,
      headroomMs: bound.headroomMs,
      maxAmplification: bound.maxAmplification,
      maxPathAmplification: bound.maxPathAmplification,
      amplificationPath: bound.amplificationPath,
      amplificationPathCount: bound.amplificationPathCount,
      leafId: bound.leafId,
      wastedAttempts: bound.wastedAttempts,
      saturated: bound.saturated,
    },
    latencyWitness: bound.latencyWitness,
    findings,
    notes,
  };
}

export function runBound(raw, opts = {}) {
  const { topology, order, notes } = prepare(raw);
  const deadlineMs = resolveDeadline(topology, opts.deadlineMs);
  const bound = computeBound(topology, order, { deadlineMs });
  return {
    tool: 'deadlineproof',
    version: VERSION,
    input: opts.input || null,
    entry: topology.entry,
    deadlineMs,
    budget: {
      worstCaseLatencyMs: bound.worstCaseLatencyMs,
      headroomMs: bound.headroomMs,
      maxAmplification: bound.maxAmplification,
      maxPathAmplification: bound.maxPathAmplification,
      amplificationPath: bound.amplificationPath,
      amplificationPathCount: bound.amplificationPathCount,
      leafId: bound.leafId,
      wastedAttempts: bound.wastedAttempts,
      saturated: bound.saturated,
    },
    chains: bound.leaves,
    calls: bound.calls,
    notes,
  };
}

export function runSimulate(raw, opts = {}) {
  const { topology, order, notes } = prepare(raw);
  const deadlineMs = resolveDeadline(topology, opts.deadlineMs);
  const bound = computeBound(topology, order, { deadlineMs });
  const simulation = simulate(topology, { deadlineMs, attemptLimit: opts.attemptLimit });
  const sameLatency = simulation.ok && simulation.observedLatencyMs === bound.worstCaseLatencyMs;
  const sameAmplification = simulation.ok && simulation.leafAttempts === bound.maxAmplification;
  // 白做尝试在公式侧取的是「所有路径里最早的那个起点」，是下界；
  // 模拟跑的是最坏调度上真实发生的重复调用，只会更多，不会更少。
  const wastedAtLeastBound = simulation.ok && simulation.wastedAttempts >= bound.wastedAttempts;
  return {
    tool: 'deadlineproof',
    version: VERSION,
    input: opts.input || null,
    entry: topology.entry,
    deadlineMs,
    simulation,
    budget: {
      worstCaseLatencyMs: bound.worstCaseLatencyMs,
      maxAmplification: bound.maxAmplification,
      maxPathAmplification: bound.maxPathAmplification,
      amplificationPathCount: bound.amplificationPathCount,
      wastedAttempts: bound.wastedAttempts,
    },
    attainsBound: simulation.ok ? (sameLatency && sameAmplification && wastedAtLeastBound) : null,
    notes,
  };
}

export { VERDICTS, VERDICT_LABELS };
