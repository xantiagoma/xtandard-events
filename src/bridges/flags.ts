/**
 * Flags bridge (ADR 0010): experiment analysis on your own events.
 *
 * - {@link flagsExposureTracker} turns `@xtandard/flags` evaluations (the OpenFeature
 *   provider's `onEvaluation` sink) into `Experiment Viewed { flag, variant }` tracks — deduped
 *   per (flag, variant, user) so a flag read on every request doesn't flood the store.
 * - {@link experimentFunnel} is the readout: a two-step funnel (exposure → conversion) broken
 *   down by `properties.variant`, one line per variant.
 * - {@link experimentReport} adds the statistics: rates with Wilson intervals, lift against a
 *   control, two-proportion z-test p-values, `significant` at α, and sample-size guidance.
 *
 * Both take structural types ({@link FlagEvaluationLike}, {@link ExposureTrackerTarget},
 * {@link FunnelRunner}); this module imports nothing from `@xtandard/flags`.
 *
 * @example
 * ```ts
 * import { createOpenFeatureProvider } from "@xtandard/flags/openfeature";
 * import { experimentFunnel, flagsExposureTracker } from "@xtandard/events/bridges/flags";
 *
 * const provider = createOpenFeatureProvider({
 *   storage,
 *   onEvaluation: flagsExposureTracker(events),
 * });
 *
 * const result = await experimentFunnel(events, {
 *   flag: "new-checkout",
 *   conversionEvent: "Order Completed",
 *   from: "2026-12-01",
 *   to: "2026-12-15",
 * });
 * // result.variants → [{ variant: "on", exposed: 120, converted: 30, conversion: 0.25 }, …]
 * ```
 *
 * @module bridges/flags
 */

import type { JsonObject } from "../schema.ts";
import {
  OTHER_VALUE,
  type FunnelLine,
  type FunnelQuery,
  type FunnelResult,
  type FunnelStep,
  type TimeInput,
  type Unit,
  type Where,
} from "../store/contract.ts";
import { minSampleSize, twoProportionTest, wilsonInterval, type Interval } from "./stats.ts";

/** The default exposure event name (Segment's Spec: A/B Testing). */
export const EXPOSURE_EVENT = "Experiment Viewed";

/** One flag evaluation (structural subset of `@xtandard/flags`' `EvaluationEvent`). */
export interface FlagEvaluationLike {
  flagKey: string;
  value?: unknown;
  variant?: string;
  reason?: string;
  errorCode?: string;
  /** The evaluation context: `targetingKey` + attributes. */
  context?: { targetingKey?: string; [key: string]: unknown };
  projectKey?: string;
  environmentKey?: string;
  source?: string;
  /** ISO-8601 time of the evaluation. */
  at?: string;
}

/** Who an exposure belongs to. Return `null` to skip the evaluation. */
export interface ExposureIdentity {
  userId?: string | null;
  anonymousId?: string | null;
  /** The account (stored as the event's `groupId`, through `context.groupId`). */
  groupId?: string | null;
}

/** The track call the tracker makes (a subset of the engine's `track()` input). */
export interface ExposureTrackCall {
  project?: string;
  event: string;
  userId?: string | null;
  anonymousId?: string | null;
  timestamp?: string;
  properties: JsonObject;
  context?: JsonObject;
}

/** Anything with an events-compatible `track` (the engine, or a fake in tests). */
export interface ExposureTrackerTarget {
  track(call: ExposureTrackCall): Promise<void>;
}

/** Options for {@link flagsExposureTracker}. */
export interface ExposureTrackerOptions {
  /** The events project. Default: the engine's default project. */
  project?: string;
  /** The tracked event name. Default {@link EXPOSURE_EVENT}. */
  event?: string;
  /**
   * Map an evaluation to a user. Default: `context.targetingKey` as `userId`, and
   * `context.groupId` (when a string) as the account; evaluations without a targeting key are
   * skipped.
   */
  identify?: (evaluation: FlagEvaluationLike) => ExposureIdentity | null;
  /**
   * Which evaluations count as exposures. Default: those that resolved (no `errorCode`) to a
   * variant (or a string / number / boolean value, used as the variant).
   */
  filter?: (evaluation: FlagEvaluationLike) => boolean;
  /**
   * Track one exposure per (flag, variant, user) per window, ms. Default one hour; `0` tracks
   * every evaluation. Kept in memory (at most `dedupeMaxEntries`, oldest evicted first).
   */
  dedupeMs?: number;
  /** Bound of the dedupe memory. Default 10 000. */
  dedupeMaxEntries?: number;
  /** Extra properties per exposure (merged under `flag` / `variant`). */
  properties?: (evaluation: FlagEvaluationLike) => JsonObject;
  /** Clock for the dedupe window, epoch ms. Default `Date.now`. */
  now?: () => number;
}

/** What {@link flagsExposureTracker} returns: a flags `onEvaluation` listener. */
export type ExposureTracker = (evaluation: FlagEvaluationLike) => Promise<void>;

/** The variant an evaluation resolved to, if any. */
function variantOf(evaluation: FlagEvaluationLike): string | undefined {
  if (evaluation.variant) return evaluation.variant;
  const v = evaluation.value;
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean"
    ? String(v)
    : undefined;
}

const defaultIdentify = (evaluation: FlagEvaluationLike): ExposureIdentity | null => {
  const ctx = evaluation.context ?? {};
  if (!ctx.targetingKey) return null;
  const groupId = typeof ctx.groupId === "string" ? ctx.groupId : null;
  return { userId: ctx.targetingKey, groupId };
};

/**
 * A flags `onEvaluation` listener that records exposures: `Experiment Viewed` with
 * `{ flag, variant, reason, environment, source }` for the evaluated user, at the evaluation's
 * time. Pass it as `createOpenFeatureProvider({ onEvaluation })`. Flags never awaits a listener
 * and routes its rejections to `onEvaluationError`, so a failing track never slows or fails an
 * evaluation.
 */
export function flagsExposureTracker(
  events: ExposureTrackerTarget,
  options: ExposureTrackerOptions = {},
): ExposureTracker {
  const name = options.event ?? EXPOSURE_EVENT;
  const identify = options.identify ?? defaultIdentify;
  const filter =
    options.filter ?? ((e: FlagEvaluationLike) => !e.errorCode && variantOf(e) !== undefined);
  const dedupeMs = options.dedupeMs ?? 3_600_000;
  const maxEntries = options.dedupeMaxEntries ?? 10_000;
  const now = options.now ?? Date.now;
  // Insertion-ordered: re-setting a key moves it to the end, so the first key is the oldest.
  const seen = new Map<string, number>();

  return async (evaluation) => {
    if (!filter(evaluation)) return;
    const variant = variantOf(evaluation);
    if (variant === undefined) return;
    const who = identify(evaluation);
    const distinct = who?.userId ?? who?.anonymousId;
    if (!who || !distinct) return;

    if (dedupeMs > 0) {
      const key = JSON.stringify([evaluation.flagKey, variant, distinct]);
      const t = now();
      const last = seen.get(key);
      if (last !== undefined && t - last < dedupeMs) return;
      seen.delete(key);
      seen.set(key, t);
      while (seen.size > maxEntries) seen.delete(seen.keys().next().value as string);
    }

    const properties: JsonObject = {
      ...options.properties?.(evaluation),
      flag: evaluation.flagKey,
      variant,
    };
    if (evaluation.reason) properties.reason = evaluation.reason;
    if (evaluation.environmentKey) properties.environment = evaluation.environmentKey;
    if (evaluation.source) properties.source = evaluation.source;

    const call: ExposureTrackCall = { event: name, properties };
    if (options.project) call.project = options.project;
    if (who.userId) call.userId = who.userId;
    if (who.anonymousId) call.anonymousId = who.anonymousId;
    if (who.groupId) call.context = { groupId: who.groupId };
    if (evaluation.at) call.timestamp = evaluation.at;
    await events.track(call);
  };
}

/** Anything with an events-compatible `query.funnel` (the engine). */
export interface FunnelRunner {
  query: { funnel(query: FunnelQuery): Promise<FunnelResult> };
}

/** Options for {@link experimentFunnel}. */
export interface ExperimentFunnelOptions {
  /** The flag key (`properties.flag` of the exposure). */
  flag: string;
  /** The event that counts as a conversion. */
  conversionEvent: string;
  /** Exposure range (bounds the first step), inclusive. */
  from: TimeInput;
  /** Exposure range, exclusive. */
  to: TimeInput;
  /** Default `"default"`. */
  project?: string;
  /** Conversion window from the exposure, ms. Default 14 days. */
  windowMs?: number;
  /** Count persons (default) or accounts. */
  unit?: Unit;
  /** The exposure event name. Default {@link EXPOSURE_EVENT}. */
  exposureEvent?: string;
  /** Extra filters on the conversion step (e.g. `properties.amount >= 10`). */
  conversionWhere?: Where;
  /** Most variants reported before `"$other"`. Default 10. */
  maxVariants?: number;
}

/** One variant's readout. */
export interface ExperimentVariant {
  variant: string;
  /** Units exposed to the variant in range. */
  exposed: number;
  /** Units that converted within the window after exposure. */
  converted: number;
  /** `converted / exposed` (0 when nobody was exposed). */
  conversion: number;
  /** Mean seconds from exposure to conversion, `null` without conversions. */
  avgSecondsToConvert: number | null;
}

/** Result of {@link experimentFunnel}: the funnel plus a per-variant summary. */
export interface ExperimentFunnelResult extends FunnelResult {
  flag: string;
  /** One row per variant, in the funnel's breakdown order (most exposed first). */
  variants: ExperimentVariant[];
}

const summarize = (line: FunnelLine): ExperimentVariant => {
  const [exposure, conversion] = line.steps;
  return {
    variant: line.breakdown ?? "(none)",
    exposed: exposure?.count ?? 0,
    converted: conversion?.count ?? 0,
    conversion: conversion?.conversion ?? 0,
    avgSecondsToConvert: conversion?.avgSecondsFromPrevious ?? null,
  };
};

/**
 * The experiment readout: `exposure (flag = …) → conversionEvent`, broken down by the variant on
 * the exposure. A unit exposed to several variants counts once, under the variant of its
 * earliest exposure that converted furthest (the funnel's chain rule, ADR 0005). For p-values,
 * intervals and lift against a control, use {@link experimentReport}.
 */
export async function experimentFunnel(
  events: FunnelRunner,
  options: ExperimentFunnelOptions,
): Promise<ExperimentFunnelResult> {
  const query: FunnelQuery = {
    project: options.project ?? "default",
    from: options.from,
    to: options.to,
    steps: [
      {
        event: options.exposureEvent ?? EXPOSURE_EVENT,
        label: `${options.flag} exposure`,
        where: [
          {
            field: "properties.flag",
            filter: { kind: "text", operator: "eq", value: options.flag },
          },
        ],
      },
      {
        event: options.conversionEvent,
        ...(options.conversionWhere ? { where: options.conversionWhere } : {}),
      },
    ],
    breakdown: { field: "properties.variant", limit: options.maxVariants ?? 10 },
  };
  if (options.windowMs !== undefined) query.windowMs = options.windowMs;
  if (options.unit) query.unit = options.unit;
  const result = await events.query.funnel(query);
  return {
    ...result,
    flag: options.flag,
    variants: (result.breakdown ?? []).map(summarize),
  };
}

// ─── Experiment report (significance) ──────────────────────────────────────────────────────

/** Variant names tried, in order, when no `control` is given. */
export const CONTROL_CANDIDATES: readonly string[] = ["control", "off", "false", "baseline"];

/** Options for {@link experimentReport}. */
export interface ExperimentReportOptions {
  /** The flag key (`properties.flag` of the exposure). */
  flag: string;
  /** The conversion: an event name, or a funnel step (`{ event, where? }`). */
  conversion: string | FunnelStep;
  /** Exposure range, inclusive. */
  from: TimeInput;
  /** Exposure range, exclusive. */
  to: TimeInput;
  /** Conversion window from the exposure, ms. Default 14 days. */
  windowMs?: number;
  /**
   * The baseline variant every other one is compared with. Default: the first of
   * {@link CONTROL_CANDIDATES} that was exposed, else the most exposed variant.
   */
  control?: string;
  /** Default `"default"`. */
  project?: string;
  /** Count persons (default) or accounts. */
  unit?: Unit;
  /** The exposure event name. Default {@link EXPOSURE_EVENT}. */
  exposureEvent?: string;
  /** Most variants reported before `"$other"`. Default 10. */
  maxVariants?: number;
  /** Significance level (two-sided). Default 0.05 (95 % intervals). */
  alpha?: number;
  /**
   * The smallest relative lift worth detecting, for the sample-size guidance. Default 0.1
   * (+10 % over the control's rate).
   */
  minDetectableEffect?: number;
  /** Power for the sample-size guidance. Default 0.8. */
  power?: number;
}

/** A variant compared with the control. */
export interface ExperimentComparison {
  /** `rate − control.rate`, in rate points (0.03 = +3 points). */
  absoluteLift: number;
  /** `absoluteLift / control.rate`; `null` when the control's rate is 0. */
  relativeLift: number | null;
  /**
   * Confidence interval of `absoluteLift` at `1 − alpha`: Newcombe's score interval (never
   * zero-width, inside [-1, 1]).
   */
  interval: Interval | null;
  /**
   * `"z"`: the two-proportion z-test ran. `"insufficient"`: an expected cell count is below 5
   * (`MIN_EXPECTED_CELL`) — too few units for the normal approximation, so no p-value.
   */
  test: "z" | "insufficient";
  /** The two-proportion z statistic; `null` when the test is insufficient. */
  z: number | null;
  /** Two-sided p-value of the two-proportion z-test; `null` when the test is insufficient. */
  pValue: number | null;
  /** `pValue < alpha`; always `false` when the test is insufficient. */
  significant: boolean;
}

/** One variant of an {@link ExperimentReport}. */
export interface ExperimentReportVariant {
  variant: string;
  /** Units exposed in range. */
  exposed: number;
  /** Units that converted within the window after their exposure. */
  converted: number;
  /** `converted / exposed` (0 when nobody was exposed). */
  rate: number;
  /** Wilson score interval of `rate` at `1 − alpha`; `null` without exposures. */
  interval: Interval | null;
  /** Mean seconds from exposure to conversion; `null` without conversions. */
  avgSecondsToConvert: number | null;
  /** Whether this is the control. */
  control: boolean;
  /** Against the control; `null` for the control itself and for `"$other"`. */
  comparison: ExperimentComparison | null;
}

/** How many units the experiment needs (see {@link minSampleSize}). */
export interface ExperimentSampleGuidance {
  /** The control's rate the estimate starts from. */
  baselineRate: number;
  /** The relative lift the estimate is for. */
  minDetectableEffect: number;
  alpha: number;
  power: number;
  /** Units needed per variant; `null` when it can't be estimated (a 0 % or 100 % control). */
  perVariant: number | null;
  /** Every variant (`"$other"` aside) has at least `perVariant` exposures. */
  sufficient: boolean;
}

/** Result of {@link experimentReport}. */
export interface ExperimentReport {
  flag: string;
  /** The control variant; `null` when nobody was exposed. */
  control: string | null;
  alpha: number;
  /** In the funnel's order (most exposed first). */
  variants: ExperimentReportVariant[];
  /** Sample-size guidance from the control's rate; `null` without a control. */
  sampleSize: ExperimentSampleGuidance | null;
  /** Units exposed in total. */
  exposed: number;
}

/** Pick the control: explicit, else a conventional name, else the most exposed. */
function pickControl(variants: ExperimentVariant[], control: string | undefined): string | null {
  if (control !== undefined) return control;
  const names = new Set(variants.filter((v) => v.exposed > 0).map((v) => v.variant));
  for (const candidate of CONTROL_CANDIDATES) if (names.has(candidate)) return candidate;
  return variants.find((v) => v.exposed > 0 && v.variant !== OTHER_VALUE)?.variant ?? null;
}

/**
 * The experiment readout with significance: per variant the exposed and converted units, the
 * conversion rate with its Wilson interval, and against the control the absolute and relative
 * lift, the confidence interval of the difference (Newcombe's score interval), the two-sided
 * two-proportion z-test p-value and `significant` at `alpha` (default 0.05) — no p-value, and never
 * significant, while an expected cell count is below 5 (`test: "insufficient"`) — plus how many units
 * per variant the experiment needs to detect a `minDetectableEffect` lift.
 *
 * The counts are {@link experimentFunnel}'s (a unit exposed to several variants counts once).
 * Each variant is compared with the control on its own: with many variants, expect a false
 * positive per 1 / alpha comparisons (divide `alpha` by the number of comparisons for a
 * Bonferroni correction). Peeking daily and stopping at the first significant day inflates false
 * positives too: fix the sample size first (`sampleSize.perVariant`).
 *
 * @example
 * ```ts
 * const report = await experimentReport(events, {
 *   flag: "new-checkout",
 *   conversion: "Order Completed",
 *   from: "2026-12-01",
 *   to: "2026-12-15",
 * });
 * report.variants[1]?.comparison; // { absoluteLift: 0.03, relativeLift: 0.3, pValue: 0.035, significant: true, … }
 * ```
 */
export async function experimentReport(
  events: FunnelRunner,
  options: ExperimentReportOptions,
): Promise<ExperimentReport> {
  const alpha = options.alpha ?? 0.05;
  if (!(alpha > 0 && alpha < 1)) throw new RangeError("experimentReport: alpha must be in (0, 1)");
  const step: FunnelStep =
    typeof options.conversion === "string" ? { event: options.conversion } : options.conversion;
  const funnel = await experimentFunnel(events, {
    flag: options.flag,
    conversionEvent: step.event,
    ...(step.where?.length ? { conversionWhere: step.where } : {}),
    from: options.from,
    to: options.to,
    ...(options.project !== undefined ? { project: options.project } : {}),
    ...(options.windowMs !== undefined ? { windowMs: options.windowMs } : {}),
    ...(options.unit !== undefined ? { unit: options.unit } : {}),
    ...(options.exposureEvent !== undefined ? { exposureEvent: options.exposureEvent } : {}),
    ...(options.maxVariants !== undefined ? { maxVariants: options.maxVariants } : {}),
  });
  const control = pickControl(funnel.variants, options.control);
  const base = funnel.variants.find((v) => v.variant === control);
  const confidence = 1 - alpha;

  const variants = funnel.variants.map((v): ExperimentReportVariant => {
    const isControl = v.variant === control;
    let comparison: ExperimentComparison | null = null;
    // `$other` lumps the variants past `maxVariants` together: not a variant to compare.
    if (!isControl && base && v.variant !== OTHER_VALUE) {
      const test = twoProportionTest(
        { successes: base.converted, trials: base.exposed },
        { successes: v.converted, trials: v.exposed },
        confidence,
      );
      comparison = {
        absoluteLift: test.difference,
        relativeLift: base.conversion > 0 ? test.difference / base.conversion : null,
        interval: test.interval,
        test: test.test,
        z: test.z,
        pValue: test.pValue,
        significant: test.pValue !== null && test.pValue < alpha,
      };
    }
    return {
      variant: v.variant,
      exposed: v.exposed,
      converted: v.converted,
      rate: v.conversion,
      interval: wilsonInterval(v.converted, v.exposed, confidence),
      avgSecondsToConvert: v.avgSecondsToConvert,
      control: isControl,
      comparison,
    };
  });

  let sampleSize: ExperimentSampleGuidance | null = null;
  if (base) {
    const minDetectableEffect = options.minDetectableEffect ?? 0.1;
    const power = options.power ?? 0.8;
    const perVariant = minSampleSize({
      baseline: base.conversion,
      minDetectableEffect,
      alpha,
      power,
    });
    sampleSize = {
      baselineRate: base.conversion,
      minDetectableEffect,
      alpha,
      power,
      perVariant,
      sufficient:
        perVariant !== null &&
        variants.every((v) => v.variant === OTHER_VALUE || v.exposed >= perVariant),
    };
  }

  return {
    flag: options.flag,
    control: base ? control : (options.control ?? null),
    alpha,
    variants,
    sampleSize,
    exposed: funnel.overall.steps[0]?.count ?? 0,
  };
}
