/** V5 engineering 的 DBU 预算：ArcApprox、PilotBudget 共用，不改变规则间距。 */
export const ENGINEERING_ERROR_DBU = 1000;
export const ENGINEERING_GUARD_DBU = 6 * ENGINEERING_ERROR_DBU + 32;

/** 对齐 C++ llround：半整数远离零；不能使用负半整数向正无穷取整的 Math.round。 */
export function engineeringRound(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > 0x7fffffff) throw new Error("geom.clip_coordinate");
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

/** 对齐 V5 ArcApprox::count：半预算弦高、整圈至少16段并对齐8的倍数。 */
export function engineeringArcCount(radius: number, sweep: number, error = ENGINEERING_ERROR_DBU): number {
  const tau = 2 * Math.PI;
  if (!(radius > 0) || !Number.isFinite(radius) || !Number.isFinite(sweep) ||
      !(Math.abs(sweep) > 0) || Math.abs(sweep) > tau + 1e-9 || error < 1) throw new Error("geom.sample_range");
  const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - error / 2 / radius)));
  if (!(step > 0)) throw new Error("geom.sample_unresolved");
  const aligned = Math.ceil(Math.max(16, Math.ceil(tau / step)) / 8) * 8;
  const count = Math.ceil((Math.abs(sweep) >= tau - 1e-12 ? aligned : aligned * Math.abs(sweep) / tau) - 1e-12);
  if (count < 1 || count > 2000000) throw new Error("geom.sample_budget");
  return count;
}
