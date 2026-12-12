/**
 * Flags bridge (ADR 0010): `flagsExposureTracker(events)` turns `@xtandard/flags` evaluations
 * into `Experiment Viewed { flag, variant }` tracks; `experimentFunnel(events, { flag,
 * conversionEvent, from, to })` reads an experiment out as a funnel broken down by variant, and
 * `experimentReport(events, { flag, conversion, from, to })` adds the statistics (lift, Wilson
 * intervals, two-proportion z-test, sample size) — structural types, no runtime dependency.
 *
 * @module bridges/flags
 */
export {
  CONTROL_CANDIDATES,
  EXPOSURE_EVENT,
  experimentFunnel,
  experimentReport,
  flagsExposureTracker,
} from "./bridges/flags.ts";
export type {
  ExperimentComparison,
  ExperimentFunnelOptions,
  ExperimentFunnelResult,
  ExperimentReport,
  ExperimentReportOptions,
  ExperimentReportVariant,
  ExperimentSampleGuidance,
  ExperimentVariant,
  ExposureIdentity,
  ExposureTrackCall,
  ExposureTracker,
  ExposureTrackerOptions,
  ExposureTrackerTarget,
  FlagEvaluationLike,
  FunnelRunner,
} from "./bridges/flags.ts";
export {
  minSampleSize,
  normalCdf,
  normalQuantile,
  twoProportionTest,
  wilsonInterval,
} from "./bridges/stats.ts";
export type { Interval, SampleSizeOptions, TwoProportionTest } from "./bridges/stats.ts";
