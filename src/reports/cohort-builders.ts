/**
 * Cohort filter builders (ADR 0016), exported from the root as the `cohort` namespace:
 *
 * ```ts
 * import { cohort } from "@xtandard/events";
 *
 * const activePro = cohort.and(
 *   cohort.did("Purchased", { atLeast: 2, within: 30 }),
 *   cohort.traits([
 *     { field: "traits.plan", filter: { kind: "text", operator: "eq", value: "pro" } },
 *   ]),
 * );
 * ```
 *
 * @module
 */

export { and, did, didNot, or, traits } from "./cohorts.ts";
