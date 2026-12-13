// 规则层：只读 bound.mjs 算出的事实，产出 finding。
// 规则表是 README 表格的唯一事实源，对账脚本按 id 双向比对。
//
// 分级口径（沿用本族铁律「误报比漏报更致命」）：
//   blocked  无法证明（缺超时），必须弃权，不能当成「通过」
//   error    在最坏调度下必然发生，可断言到具体数字
//   warn     真实风险但不是必然事件，默认不拦 CI，--strict 才拦
import { RETRYABLE_4XX } from './model.mjs';

export const RULES = {
  DL001: { id: 'DL001', title: '链路缺超时', severity: 'blocked', summary: '某次调用没写 timeoutMs，最坏情况延迟无上界，预算不可证' },
  DL002: { id: 'DL002', title: '最坏延迟超过截止时间', severity: 'error', summary: '不传播截止时间的链路上，全部下游打满超时的调度会超过 deadlineMs' },
  DL003: { id: 'DL003', title: '子调用越过截止仍在跑', severity: 'error', summary: '不传播截止时间的调用，最坏耗时会越过客户端截止时间，客户端走了下游还在干活' },
  DL004: { id: 'DL004', title: '重试放大', severity: 'warn', summary: '一次用户请求在叶子上放大成 N 次，达到阈值（默认 8）' },
  DL005: { id: 'DL005', title: '非幂等重试', severity: 'error', summary: '对非幂等调用重试；若重试条件是超时/连接失败，结果不确定时会重复副作用' },
  DL006: { id: 'DL006', title: '退避没有抖动', severity: 'warn', summary: '所有客户端按同一张时间表重试，故障时同时打到下游' },
  DL007: { id: 'DL007', title: '退避比干活还久', severity: 'warn', summary: '重试等待总时长超过尝试总时长，策略大部分时间在睡觉' },
  DL008: { id: 'DL008', title: '重试了不该重试的状态码', severity: 'warn', summary: 'retryOn 含 4xx（408/429 除外），重试一万次也不会成功' },
  DL009: { id: 'DL009', title: '注定白做的尝试', severity: 'warn', summary: '在截止时间之后才开始的尝试，无论成功与否都不影响用户看到的响应' },
};

export const AMPLIFICATION_THRESHOLD = 8;

function finding(id, detail, extra = {}) {
  const rule = RULES[id];
  return {
    id,
    severity: extra.severity || rule.severity,
    title: rule.title,
    detail,
    ...(extra.path ? { path: extra.path } : {}),
  };
}

/**
 * @param {object} bound computeBound() 结果
 * @param {{amplificationThreshold?: number}} [opts]
 */
export function evaluate(bound, opts = {}) {
  const threshold = opts.amplificationThreshold || AMPLIFICATION_THRESHOLD;
  const findings = [];
  const { calls, deadlineMs } = bound;

  if (bound.unprovable) {
    for (const miss of bound.missingTimeout) {
      findings.push(finding('DL001', `${miss.from} → ${miss.to} 没有 timeoutMs：这条链路的最坏延迟没有上界`, {
        path: [miss.from, miss.to],
      }));
    }
    return findings;
  }

  for (const call of calls) {
    const where = `${call.from} → ${call.to}`;

    // DL003：不传播截止时间 + 最坏耗时越过客户端截止 → 客户端走了，下游还在跑
    if (!call.propagates && deadlineMs !== null && call.startOffsetMs !== null) {
      const end = call.startOffsetMs + call.durationMs;
      if (end > deadlineMs) {
        findings.push(finding(
          'DL003',
          `${where} 不传播截止时间：起点 ${call.startOffsetMs}ms + 最坏耗时 ${call.durationMs}ms = ${end}ms，`
          + `比截止 ${deadlineMs}ms 多跑 ${end - deadlineMs}ms`,
          { path: [call.from, call.to] },
        ));
      }
    }

    if (call.attempts > 1 && call.idempotent === false) {
      const ambiguous = call.ambiguousRetry;
      const why = call.method ? `方法 ${call.method} 非幂等` : '声明为非幂等';
      findings.push(finding(
        'DL005',
        `${where} 对${why}的调用重试 ${call.attempts} 次`
        + (ambiguous ? '，且重试条件含超时/连接失败（结果不确定，可能重复副作用）' : '（重试条件不含超时，风险较低）'),
        { severity: ambiguous ? 'error' : 'warn', path: [call.from, call.to] },
      ));
    }

    if (call.attempts > 1 && call.backoffMs > 0 && !call.jitter) {
      findings.push(finding(
        'DL006',
        `${where} 重试 ${call.attempts} 次、退避 ${call.backoffMs}ms 起且无抖动：所有客户端会在同一时刻重试`,
        { path: [call.from, call.to] },
      ));
    }

    if (call.attempts > 1 && call.backoffTotalMs > call.attempts * call.perAttemptMs) {
      findings.push(finding(
        'DL007',
        `${where} 退避总计 ${call.backoffTotalMs}ms > 尝试总计 ${call.attempts * call.perAttemptMs}ms`,
        { path: [call.from, call.to] },
      ));
    }

    const bad4xx = call.retryOn.filter((v) => typeof v === 'number' && v >= 400 && v < 500 && !RETRYABLE_4XX.includes(v));
    if (bad4xx.length > 0) {
      findings.push(finding(
        'DL008',
        `${where} 的 retryOn 含 ${bad4xx.join('/')}：这类 4xx 是确定性失败，重试只会放大流量`,
        { path: [call.from, call.to] },
      ));
    }

    if (call.wastedAttempts > 0) {
      findings.push(finding(
        'DL009',
        `${where} 有 ${call.wastedAttempts}/${call.attempts} 次尝试在 ${deadlineMs}ms 之后才起跑`,
        { path: [call.from, call.to] },
      ));
    }
  }

  // DL002 只在「链路上有跳不传播截止时间」时成立：
  // 全传播的链路墙钟时间会被截断在 deadline，超出的部分只是白干的活（DL009 管），
  // 把它报成「必然超预算」就是误报。
  if (deadlineMs !== null && bound.worstCaseLatencyMs > deadlineMs && !bound.allPropagate) {
    findings.push(finding(
      'DL002',
      `最坏情况延迟 ${bound.worstCaseLatencyMs}ms 超过截止 ${deadlineMs}ms（超 ${bound.worstCaseLatencyMs - deadlineMs}ms）`,
      { path: [bound.latencyWitness[0].from, ...bound.latencyWitness.map((h) => h.to)] },
    ));
  }

  if (bound.maxAmplification >= threshold) {
    // 共享下游时总数由多条路径累加而成。只报一个数字、只挂一条路径，
    // 会让人误以为「括号里这条路径打出了全部请求」—— 那是误导，不是简化。
    const via = bound.amplificationPathCount > 1
      ? `（${bound.amplificationPathCount} 条调用路径累计，最坏单路径 ${bound.maxPathAmplification}×；阈值 ${threshold}）`
      : `（阈值 ${threshold}）`;
    findings.push(finding(
      'DL004',
      `单个用户请求在 ${bound.leafId} 上放大成 ${bound.maxAmplification} 次${via}`,
      { path: bound.amplificationPath },
    ));
  }

  return sortFindings(findings);
}

/** error → blocked → warn → info，同级别按规则码。输出顺序必须稳定，否则文档对账会飘。 */
const SEVERITY_RANK = { error: 0, blocked: 1, warn: 2, info: 3 };
export function sortFindings(findings) {
  return [...findings].sort((a, b) => (SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]) || a.id.localeCompare(b.id));
}
