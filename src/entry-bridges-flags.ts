/**
 * Flags bridge (ADR 0010): `flagsExposureTracker(events)` turns `@xtandard/flags` evaluations
 * into `Experiment Viewed { flag, variant }` tracks; `experimentFunnel(events, { flag,
 * conversionEvent, from, to })` reads an experiment out as a funnel broken down by variant —
 * structural types, no runtime dependency.
 *
 * @module bridges/flags
 */
export { EXPOSURE_EVENT, experimentFunnel, flagsExposureTracker } from "./bridges/flags.ts";
export type {
  ExperimentFunnelOptions,
  ExperimentFunnelResult,
  ExperimentVariant,
  ExposureIdentity,
  ExposureTrackCall,
  ExposureTracker,
  ExposureTrackerOptions,
  ExposureTrackerTarget,
  FlagEvaluationLike,
  FunnelRunner,
} from "./bridges/flags.ts";
