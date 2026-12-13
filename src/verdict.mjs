// 结论层：把 finding 收敛成一个可被 CI 消费的结论 + 退出码。
// 退出码 3 单列「证据不足」，绝不和「证明有问题」混在一起。

export const VERDICTS = {
  WITHIN_BUDGET: 'within-budget',
  OVER_BUDGET: 'over-budget',
  AT_RISK: 'at-risk',
  UNPROVABLE: 'unprovable',
};

export const EXIT = { OK: 0, PROBLEM: 1, USAGE: 2, INSUFFICIENT: 3 };

export const VERDICT_LABELS = {
  [VERDICTS.WITHIN_BUDGET]: '预算内（可证明）',
  [VERDICTS.OVER_BUDGET]: '超预算',
  [VERDICTS.AT_RISK]: '有风险但未证明必然',
  [VERDICTS.UNPROVABLE]: '无法证明（弃权）',
};

/**
 * @param {object} input
 * @param {Array} input.findings
 * @param {number|null} input.deadlineMs
 * @param {boolean} input.strict 是否把 warn 也当失败
 * @param {string|null} input.blocked 无法分析的原因（拓扑本身不合法等）
 */
export function judge({ findings, deadlineMs, strict = false, blocked = null }) {
  if (blocked) {
    return { verdict: VERDICTS.UNPROVABLE, exitCode: EXIT.INSUFFICIENT, reason: blocked };
  }
  const blockedFindings = findings.filter((f) => f.severity === 'blocked');
  if (blockedFindings.length > 0) {
    return {
      verdict: VERDICTS.UNPROVABLE,
      exitCode: EXIT.INSUFFICIENT,
      reason: blockedFindings.map((f) => f.detail).join('；'),
    };
  }
  const errors = findings.filter((f) => f.severity === 'error');
  if (errors.length > 0) {
    return {
      verdict: VERDICTS.OVER_BUDGET,
      exitCode: EXIT.PROBLEM,
      reason: errors.map((f) => `${f.id} ${f.title}`).join('；'),
    };
  }
  if (deadlineMs === null) {
    return {
      verdict: VERDICTS.UNPROVABLE,
      exitCode: EXIT.INSUFFICIENT,
      reason: '拓扑没声明 deadlineMs，无法证明预算（可用 --deadline 指定）',
    };
  }
  const warns = findings.filter((f) => f.severity === 'warn');
  if (warns.length > 0) {
    return {
      verdict: strict ? VERDICTS.OVER_BUDGET : VERDICTS.AT_RISK,
      exitCode: strict ? EXIT.PROBLEM : EXIT.OK,
      reason: `${warns.length} 条风险规则命中${strict ? '（--strict 视为失败）' : ''}`,
    };
  }
  return { verdict: VERDICTS.WITHIN_BUDGET, exitCode: EXIT.OK, reason: '最坏调度下仍在截止时间之内' };
}
