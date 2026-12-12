/**
 * Two-proportion statistics for experiment readouts (ADR 0010): the normal distribution, the
 * Wilson score interval, the two-proportion z-test (with a small-sample guard), Newcombe's score
 * interval of a difference and the classic per-variant sample size. Pure TypeScript, no dependency; accuracy is ~1e-7 absolute on
 * probabilities (more than any readout needs) — the test vectors are pinned against Python's
 * `math.erfc` / `statistics.NormalDist`.
 *
 * @module
 */

/** Standard normal CDF Φ(z). */
export function normalCdf(z: number): number {
  if (Number.isNaN(z)) return Number.NaN;
  return 0.5 * erfc(-z / Math.SQRT2);
}

/**
 * erfc(x), Chebyshev fit (Numerical Recipes `erfcc`): fractional error below 1.2e-7 everywhere, so
 * tail probabilities (tiny p-values) keep their relative precision.
 */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))),
    );
  return x >= 0 ? r : 2 - r;
}

/**
 * The standard normal quantile Φ⁻¹(p) for `0 < p < 1` (Acklam's rational approximation, relative
 * error below 1.2e-9). `normalQuantile(0.975)` ≈ 1.959964.
 */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) {
    if (p === 0) return -Infinity;
    if (p === 1) return Infinity;
    return Number.NaN;
  }
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
    -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
    -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1)
    );
  }
  if (p > 1 - low) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return (
    ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1)
  );
}

/** A two-sided confidence interval. */
export interface Interval {
  low: number;
  high: number;
}

/**
 * The Wilson score interval of a proportion `successes / trials` at `confidence` (default 0.95).
 * Unlike the normal (Wald) interval it stays inside [0, 1] and behaves at 0 % and 100 %.
 * `null` without trials.
 */
export function wilsonInterval(
  successes: number,
  trials: number,
  confidence = 0.95,
): Interval | null {
  if (trials <= 0) return null;
  const z = normalQuantile(1 - (1 - confidence) / 2);
  const p = successes / trials;
  const z2 = z * z;
  const denominator = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denominator;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

/**
 * The smallest expected count per cell (`trials × pooled rate` converters and
 * `trials × (1 − pooled rate)` non-converters, in each group) at which the z-test's normal
 * approximation is trusted. Below it {@link twoProportionTest} makes no p-value claim.
 */
export const MIN_EXPECTED_CELL = 5;

/** Result of {@link twoProportionTest}. */
export interface TwoProportionTest {
  /** `rateB − rateA`. */
  difference: number;
  /**
   * Which test produced `z` / `pValue`: `"z"` (the pooled two-proportion z-test), or
   * `"insufficient"` when a group has no trials or an expected cell count is below
   * {@link MIN_EXPECTED_CELL} — the normal approximation is invalid there, so `z` and `pValue` are
   * `null` and nothing should be called significant.
   */
  test: "z" | "insufficient";
  /** The z statistic (pooled standard error); `null` when the test is insufficient. */
  z: number | null;
  /** Two-sided p-value; `null` when the test is insufficient. */
  pValue: number | null;
  /**
   * Confidence interval of the difference: Newcombe's hybrid score interval (method 10), built
   * from the two groups' Wilson intervals. It stays inside [-1, 1] and is never zero-width, also
   * at 0 % and 100 % (where the Wald interval collapses to a point). `null` without trials in
   * either group.
   */
  interval: Interval | null;
}

/**
 * The two-proportion z-test of `B` against `A` (pooled standard error, two-sided), with
 * Newcombe's score interval of the difference. Small samples get no p-value: when any expected
 * cell count is below {@link MIN_EXPECTED_CELL}, `test` is `"insufficient"` and `pValue` `null`
 * (the z-test would call 0/2 vs 2/2 significant at p = 0.046; Fisher's exact test gives 0.33).
 */
export function twoProportionTest(
  a: { successes: number; trials: number },
  b: { successes: number; trials: number },
  confidence = 0.95,
): TwoProportionTest {
  if (a.trials <= 0 || b.trials <= 0) {
    const difference =
      (b.trials > 0 ? b.successes / b.trials : 0) - (a.trials > 0 ? a.successes / a.trials : 0);
    return { difference, test: "insufficient", z: null, pValue: null, interval: null };
  }
  const pa = a.successes / a.trials;
  const pb = b.successes / b.trials;
  const difference = pb - pa;
  const pooled = (a.successes + b.successes) / (a.trials + b.trials);
  const smallest = Math.min(a.trials, b.trials) * Math.min(pooled, 1 - pooled);
  // Newcombe (1998), method 10: the difference's interval from each rate's Wilson interval.
  const wa = wilsonInterval(a.successes, a.trials, confidence)!;
  const wb = wilsonInterval(b.successes, b.trials, confidence)!;
  const interval = {
    low: Math.max(-1, difference - Math.hypot(pb - wb.low, wa.high - pa)),
    high: Math.min(1, difference + Math.hypot(wb.high - pb, pa - wa.low)),
  };
  if (smallest < MIN_EXPECTED_CELL) {
    return { difference, test: "insufficient", z: null, pValue: null, interval };
  }
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.trials + 1 / b.trials));
  const z = difference / se;
  const pValue = Math.min(1, 2 * normalCdf(-Math.abs(z)));
  return { difference, test: "z", z, pValue, interval };
}

/** Options for {@link minSampleSize}. */
export interface SampleSizeOptions {
  /** The control's conversion rate, `0 < baseline < 1`. */
  baseline: number;
  /**
   * The smallest effect worth detecting, **relative** to the baseline (`0.1` = +10 %: 0.20 → 0.22).
   * Pass `absolute: true` to read it in rate points instead (`0.02` = 0.20 → 0.22).
   */
  minDetectableEffect: number;
  /** Read `minDetectableEffect` as an absolute difference. Default `false`. */
  absolute?: boolean;
  /** Significance level (two-sided). Default 0.05. */
  alpha?: number;
  /** Power, 1 − β. Default 0.8. */
  power?: number;
}

/**
 * Units needed **per variant** for a two-sided two-proportion z-test at `alpha` to detect
 * `minDetectableEffect` with `power` (equal group sizes):
 *
 *     n = (z₁₋α/₂·√(2·p̄(1−p̄)) + z₁₋β·√(p₁(1−p₁) + p₂(1−p₂)))² / (p₂ − p₁)²,  p̄ = (p₁ + p₂) / 2
 *
 * rounded up. `null` when the inputs make no sense (a baseline outside (0, 1), an effect of 0, a
 * target rate outside (0, 1)).
 */
export function minSampleSize(options: SampleSizeOptions): number | null {
  const { baseline, minDetectableEffect: mde } = options;
  const alpha = options.alpha ?? 0.05;
  const power = options.power ?? 0.8;
  if (!(baseline > 0 && baseline < 1) || !Number.isFinite(mde) || mde === 0) return null;
  if (!(alpha > 0 && alpha < 1) || !(power > 0 && power < 1)) return null;
  const p1 = baseline;
  const p2 = options.absolute ? p1 + mde : p1 * (1 + mde);
  if (!(p2 > 0 && p2 < 1)) return null;
  const za = normalQuantile(1 - alpha / 2);
  const zb = normalQuantile(power);
  const mean = (p1 + p2) / 2;
  const numerator =
    za * Math.sqrt(2 * mean * (1 - mean)) + zb * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2));
  // Round off floating noise before ceil (an exact integer must not become n + 1).
  return Math.ceil(Number(((numerator * numerator) / ((p2 - p1) * (p2 - p1))).toFixed(6)));
}
