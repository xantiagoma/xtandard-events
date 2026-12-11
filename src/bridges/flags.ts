/**
 * Flags bridge (ADR 0010): experiment analysis on your own events.
 *
 * - {@link flagsExposureTracker} turns `@xtandard/flags` evaluations (the OpenFeature
 *   provider's `onEvaluation` sink) into `Experiment Viewed { flag, variant }` tracks — deduped
 *   per (flag, variant, user) so a flag read on every request doesn't flood the store.
 * - {@link experimentFunnel} is the readout: a two-step funnel (exposure → conversion) broken
 *   down by `properties.variant`, one line per variant.
 *
 * Both take structural types ({@link FlagEvaluationLike}, {@link ExposureTrackerTarget},
 * {@link FunnelRunner}); this module imports nothing from `@xtandard/flags`.
 *
 * @example
 * ```ts
 * import { createOpenFeatureProvider } from "@xtandard/flags";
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
import type {
  FunnelLine,
  FunnelQuery,
  FunnelResult,
  TimeInput,
  Unit,
  Where,
} from "../store/contract.ts";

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
 * earliest exposure that converted furthest (the funnel's chain rule, ADR 0005). Significance
 * testing is out of scope — the counts are exact, feed them to your stats tool of choice.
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
