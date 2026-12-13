// 退避算术：纯叶子模块（零内部 import），被 bound.mjs 与 rules.mjs 共用。
//
// 两件事必须在这里做对，否则上层全部结论都是错的：
// 1. **有上限的指数退避必须用闭式**。attempts 允许写成 1e9（nginx 的
//    `proxy_next_upstream_tries 0` 就是「不限次数」），逐项累加会挂死。
// 2. **数值饱和**。1e9 次尝试 × 若干跳的乘积能超过 Number.MAX_SAFE_INTEGER，
//    JSON.stringify(Infinity) 会写出 `null`，下游 CI 读到的就是「没有数字」。
//    超过 SATURATION 一律截断并置 saturated 标记，宁可写「≥1e15」也不写 null。

export const SATURATION = 1e15;

/** 饱和加法。 */
export function satAdd(a, b) {
  const v = a + b;
  return v > SATURATION ? SATURATION : v;
}

/** 饱和乘法（任一因子非有限或结果超界都截断）。 */
export function satMul(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return SATURATION;
  const v = a * b;
  if (!Number.isFinite(v)) return SATURATION;
  return v > SATURATION ? SATURATION : v;
}

/**
 * 第 1..attempts-1 次失败后的退避总时长（毫秒）。
 * 第 i 次退避 = min(base * 2^(i-1), cap)；cap 缺省（Infinity）表示不封顶。
 *
 * @param {number} attempts 总尝试次数（含首次），>= 1
 * @param {number} baseMs   首次退避
 * @param {number} capMs    退避上限，Infinity 表示不封顶
 */
export function backoffSum(attempts, baseMs, capMs) {
  const n = Number(attempts);
  if (!Number.isFinite(n) || n <= 1) return 0;
  const base = Number(baseMs);
  if (!Number.isFinite(base) || base <= 0) return 0;
  // 逐字实现 min(base·2^(i-1), cap)：cap 比 base 还小时每一项都是 cap，
  // 不能把 cap 抬到 base（那是另一种语义，会让退避凭空变大）。
  const capEff = Number.isFinite(capMs) && capMs > 0 ? capMs : Infinity;

  let sum = 0;
  let term = base;
  let i = 1; // 正在累加第 i 次退避
  while (i <= n - 1 && term < capEff) {
    sum += term;
    if (sum > SATURATION) return SATURATION;
    term *= 2;
    i += 1;
    // base >= 1 时 term 每轮翻倍，60 轮就超过 SATURATION；再多也没有信息量。
    if (i > 200) return SATURATION;
  }
  const remaining = (n - 1) - (i - 1);
  if (remaining <= 0) return sum > SATURATION ? SATURATION : sum;
  if (capEff === Infinity) return SATURATION; // 未封顶的指数退避：必然爆炸
  const tail = remaining * capEff;
  sum += tail > SATURATION ? SATURATION : tail;
  return sum > SATURATION ? SATURATION : sum;
}

/** 第 k 次尝试（1 基）相对本次调用起点的偏移：前面 k-1 次超时 + 它们之间的退避。 */
export function attemptOffset(k, perAttemptMs, baseMs, capMs) {
  if (k <= 1) return 0;
  return satAdd(satMul(k - 1, perAttemptMs), backoffSum(k, baseMs, capMs));
}

/**
 * 在「最坏调度」下，第一个起点已经越过截止时间的尝试序号（1 基）。
 * 谓词 offset(k) >= deadline 关于 k 单调递增，所以二分。
 * @returns {number|null} 没有越界的尝试时返回 null
 */
export function firstAttemptAfter(offsetMs, attempts, perAttemptMs, baseMs, capMs, deadlineMs) {
  const n = Number(attempts);
  if (!Number.isFinite(n) || n < 1) return null;
  if (!Number.isFinite(deadlineMs)) return null;
  const hit = (k) => satAdd(offsetMs, attemptOffset(k, perAttemptMs, baseMs, capMs)) >= deadlineMs;
  if (!hit(n)) return null;
  if (hit(1)) return 1;
  let lo = 1;
  let hi = n;
  while (lo + 1 < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (hit(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** 已知起点偏移下，多少次尝试是「注定白做」的（起点 >= 截止时间）。 */
export function wastedAttempts(offsetMs, attempts, perAttemptMs, baseMs, capMs, deadlineMs) {
  const k = firstAttemptAfter(offsetMs, attempts, perAttemptMs, baseMs, capMs, deadlineMs);
  if (k === null) return 0;
  return Number(attempts) - k + 1;
}
