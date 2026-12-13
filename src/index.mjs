// 公开 API。数量被 README 的「公开导出：N」对账，增删导出记得同步文档。
export { normalize } from './model.mjs';
export { topologicalOrder } from './graph.mjs';
export { computeBound, callDuration, perAttemptMs, UNBOUNDED } from './bound.mjs';
export { evaluate, RULES, AMPLIFICATION_THRESHOLD } from './rules.mjs';
export { judge, VERDICTS, VERDICT_LABELS, EXIT } from './verdict.mjs';
export { simulate } from './simulate.mjs';
export { runCheck, runBound, runSimulate, ConfigError, VERSION } from './check.mjs';
export { backoffSum, wastedAttempts, firstAttemptAfter, attemptOffset } from './backoff.mjs';
