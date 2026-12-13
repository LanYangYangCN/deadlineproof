// 输出层：文本与 JSON 两种形态。文本给人看，JSON 给 CI 看，字段名保持稳定。

import { PATH_COUNT_CAP } from './bound.mjs';

const pad = (s, n) => {
  // 中文字符占两列，按显示宽度补齐（否则「结论」和「输入」永远对不齐）。
  // 下限是 1 而不是 0：内容比列宽时也要留一个空格，否则两列会粘成 `gatewaydeadline`。
  const width = [...s].reduce((acc, ch) => acc + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  return s + ' '.repeat(Math.max(1, n - width));
};

const arrow = (path) => path.join(' → ');

export function renderJson(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

export function renderText(report) {
  const lines = [];
  lines.push(`deadlineproof ${report.version}`);
  if (report.input) lines.push(`${pad('输入', 8)}${report.input}`);
  lines.push(`${pad('入口', 8)}${report.entry}${report.deadlineMs === null ? '（未声明截止时间）' : `    截止 ${report.deadlineMs}ms`}`);
  lines.push('');
  lines.push(`${pad('结论', 8)}${report.verdict} — ${report.verdictLabel}（退出码 ${report.exitCode}）`);
  lines.push(`${pad('原因', 8)}${report.reason}`);
  lines.push('');

  const b = report.budget;
  lines.push('预算');
  if (b.worstCaseLatencyMs === null) {
    lines.push(`  ${pad('最坏情况延迟', 16)}无法计算（链路缺超时）`);
  } else {
    lines.push(`  ${pad('最坏情况延迟', 16)}${b.worstCaseLatencyMs}ms${b.saturated ? '（已饱和，实际更大）' : ''}`);
  }
  if (report.deadlineMs !== null && b.headroomMs !== null) {
    lines.push(`  ${pad('截止时间', 16)}${report.deadlineMs}ms`);
    const h = b.headroomMs;
    lines.push(`  ${pad('SLO 余量', 16)}${h >= 0 ? `+${h}` : h}ms`);
  }
  // 共享下游时，总数是多条路径累加出来的。必须把「总数」和「最坏单路径」分开写，
  // 否则读者会以为括号里那条路径打出了全部请求 —— 那是误导，不是简化。
  const pathText = b.amplificationPathCount >= PATH_COUNT_CAP
    ? `≥ ${PATH_COUNT_CAP} 条路径累计`
    : `${b.amplificationPathCount} 条路径累计`;
  const ampText = b.amplificationPathCount > 1
    ? `${b.maxAmplification}×（${pathText}；最坏单路径 ${b.maxPathAmplification}×：${arrow(b.amplificationPath)}）`
    : `${b.maxAmplification}×（${arrow(b.amplificationPath)}）`;
  lines.push(`  ${pad('最大放大', 16)}${ampText}`);
  if (report.deadlineMs !== null) lines.push(`  ${pad('白做尝试', 16)}${b.wastedAttempts} 次`);

  if (report.latencyWitness.length > 0) {
    lines.push('  最坏路径        ' + report.latencyWitness.map((h) => `${h.from} → ${h.to}(${h.hopLatencyMs}ms)`).join('  '));
  }
  lines.push('');

  if (report.findings.length === 0) {
    lines.push('发现      无');
  } else {
    lines.push(`发现（${report.findings.length}）`);
    for (const f of report.findings) {
      lines.push(`  ${pad(f.severity, 8)}${pad(f.id, 6)}${f.title}`);
      lines.push(`  ${' '.repeat(14)}${f.detail}`);
      if (f.path && f.path.length > 1) lines.push(`  ${' '.repeat(14)}路径 ${arrow(f.path)}`);
    }
  }

  if (report.notes.length > 0) {
    lines.push('');
    lines.push(`注记（${report.notes.length}）`);
    for (const n of report.notes) lines.push(`  - ${n}`);
  }
  lines.push('');
  return `${lines.join('\n')}`;
}

export function renderBoundText(result) {
  const lines = [];
  lines.push(`deadlineproof ${result.version} — 预算明细`);
  if (result.input) lines.push(`${pad('输入', 8)}${result.input}`);
  lines.push(`${pad('入口', 8)}${result.entry}${result.deadlineMs === null ? '（未声明截止时间）' : `    截止 ${result.deadlineMs}ms`}`);
  lines.push('');
  lines.push('调用链（链耗时 = 把这条链单独拿出来时的请求延迟；父超时会截断子链路，所以不等于各跳相加）');
  lines.push(`  ${pad('放大', 6)}${pad('链耗时', 10)}${pad('余量', 10)}链路`);
  for (const c of result.chains.chains) {
    const headroom = result.deadlineMs === null ? '—' : `${result.deadlineMs - c.chainLatencyMs}`;
    lines.push(`  ${pad(`${c.amplification}×`, 6)}${pad(`${c.chainLatencyMs}ms`, 10)}${pad(headroom, 10)}${arrow(c.path)}`);
  }
  if (result.chains.truncated) lines.push('  …（路径过多，已截断）');
  lines.push('');
  lines.push(`合计最坏延迟 ${result.budget.worstCaseLatencyMs === null ? '无法计算（链路缺超时）' : `${result.budget.worstCaseLatencyMs}ms`}${result.budget.saturated ? '（已饱和）' : ''}`);
  return `${lines.join('\n')}\n`;
}

export function renderSimulateText(result) {
  const lines = [];
  lines.push(`deadlineproof ${result.version} — 事件模拟（最坏调度）`);
  if (result.input) lines.push(`${pad('输入', 8)}${result.input}`);
  lines.push('');
  if (!result.simulation.ok) {
    lines.push(`未能模拟：${result.simulation.reason}`);
    return `${lines.join('\n')}\n`;
  }
  const s = result.simulation;
  const b = result.budget;
  lines.push(`${pad('观测延迟', 12)}${s.observedLatencyMs}ms    公式 ${b.worstCaseLatencyMs}ms    ${s.observedLatencyMs === b.worstCaseLatencyMs ? '一致' : '不一致'}`);
  lines.push(`${pad('叶子请求', 12)}${s.leafAttempts} 次    公式 ${b.maxAmplification} 次    ${s.leafAttempts === b.maxAmplification ? '一致' : '不一致'}`);
  lines.push(`${pad('白做尝试', 12)}${s.wastedAttempts} 次    公式下界 ${b.wastedAttempts} 次    ${s.wastedAttempts >= b.wastedAttempts ? '不低于下界' : '低于下界（公式错了）'}`);
  lines.push(`${pad('事件数', 12)}${s.events}`);
  lines.push('');
  lines.push(result.attainsBound ? '结论：最坏调度确实达到公式给出的上界（上界是紧的）' : '结论：模拟结果与公式不一致，公式或模拟有一边错了（退出码 3）');
  return `${lines.join('\n')}\n`;
}
