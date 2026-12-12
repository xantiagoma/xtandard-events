/**
 * Entitlements bridge (ADR 0010): `entitlementsMeter(entitlements, { meters })` is an
 * `after("ingest")` hook that consumes `@xtandard/entitlements` meters from stored events —
 * idempotent per event × meter (the `messageId` is the idempotency key) — structural types, no
 * runtime dependency.
 *
 * @module bridges/entitlements
 */
export { entitlementsMeter, meterIdempotencyKey } from "./bridges/entitlements.ts";
export type {
  EntitlementsCheckLike,
  EntitlementsConsumerLike,
  EntitlementsDenial,
  EntitlementsMeter,
  EntitlementsMeterOptions,
} from "./bridges/entitlements.ts";
