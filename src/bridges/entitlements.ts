/**
 * Entitlements bridge (ADR 0010): usage-based metering from the events you already track. An
 * `after("ingest")` hook maps stored events to `@xtandard/entitlements` meters (numeric features)
 * and consumes them per subject (the customer: usually the account) — so the event stream and the
 * meter can never disagree.
 *
 * **Idempotent.** Every `consume` carries an `idempotencyKey` per event × meter
 * ({@link meterIdempotencyKey}, length-prefixed so it is unambiguous):
 * a re-ingested event (a client retry the store already dedupes never reaches the hook; a hook
 * re-run, a replayed import) is applied once, within entitlements' `idempotencyTtl` (24 h by
 * default). Past it, a replay meters again — delivery is at-least-once beyond the TTL.
 *
 * **Server events only (default).** Write keys are public — they ship in browser snippets and
 * apps — so a batch sent with one (every HTTP ingest route) can carry any `userId` and
 * `context.groupId`: metering it would let anyone bill, or exhaust the quota of, any account. By
 * default only `"server"` batches are metered (in-process `track` / `identify` / `ingest` without a
 * write key). Trust a key only your backend holds with `serverWriteKeys`, or meter everything with
 * `source: "any"`. Pair it with the project's `clientGroups: "ignore"`.
 *
 * **Post-hoc.** The event already happened: a refused `consume` (over quota without overage)
 * records nothing and is reported to `onDenied`. To refuse the action itself, call
 * `entitlements.consume()` before doing it, and track it afterwards.
 *
 * The `entitlements` parameter is structural ({@link EntitlementsConsumerLike}); this module
 * imports nothing from `@xtandard/entitlements`.
 *
 * @example
 * ```ts
 * import { createEntitlements } from "@xtandard/entitlements";
 * import { entitlementsMeter } from "@xtandard/events/bridges/entitlements";
 *
 * const entitlements = createEntitlements({ storage, catalog });
 * const events = createEvents({
 *   store,
 *   hooks: entitlementsMeter(entitlements, {
 *     meters: {
 *       "api.calls": { event: "API Called", subject: (e) => e.groupId },
 *       "messages": {
 *         event: "Message Sent",
 *         quantity: (e) => Number(e.properties.count ?? 1),
 *         subject: (e) => e.groupId,
 *       },
 *     },
 *   }),
 * });
 * ```
 *
 * @module bridges/entitlements
 */

import type { EventsHooks } from "../hooks/contract.ts";
import { compileWhere, filterPredicate } from "../reports/fields.ts";
import type { StoredEvent } from "../schema.ts";
import type { Where } from "../store/contract.ts";

/** What `consume` returns (structural subset of `@xtandard/entitlements`' `CheckResult`). */
export interface EntitlementsCheckLike {
  allowed: boolean;
  /** Set when the idempotency key was already applied. */
  duplicate?: boolean;
  reason?: string;
  [key: string]: unknown;
}

/** Anything with an `@xtandard/entitlements`-compatible `consume`. */
export interface EntitlementsConsumerLike {
  consume(
    customer: string,
    feature: string,
    amount?: number,
    options?: { idempotencyKey?: string; metadata?: Record<string, unknown> },
  ): Promise<EntitlementsCheckLike>;
}

/** One meter: which events consume a feature, how much, and for whom. */
export interface EntitlementsMeter {
  /** The event name(s) that consume the meter (`track` names; `"$page"` etc. work too). */
  event: string | readonly string[];
  /**
   * Who is billed (the entitlements customer): usually the account, `(e) => e.groupId`. Return
   * `null` / `undefined` / `""` to skip the event.
   */
  subject: (event: StoredEvent) => string | null | undefined;
  /**
   * Units per event. Default 1. A non-finite or negative result is an error (reported, nothing
   * consumed); `0` skips the event.
   */
  quantity?: (event: StoredEvent) => number;
  /** Extra property filters (the reports' `where` grammar). */
  where?: Where;
}

/** A refused `consume` (over quota, feature disabled, …), for {@link EntitlementsMeterOptions.onDenied}. */
export interface EntitlementsDenial {
  meter: string;
  subject: string;
  quantity: number;
  event: StoredEvent;
  result: EntitlementsCheckLike;
}

/** Options for {@link entitlementsMeter}. */
export interface EntitlementsMeterOptions {
  /** Feature key (the entitlements meter) → how events consume it. */
  meters: Readonly<Record<string, EntitlementsMeter>>;
  /** Only meter events of these projects. Default: every project. */
  projects?: readonly string[];
  /** Meter kept bot events. Default `false`. */
  includeBots?: boolean;
  /**
   * Which batches are metered. `"server"` (default): only batches ingested without a write key —
   * in-process calls (`track`, `identify`, `ingest(messages, { project })`), imports, the CLI —
   * plus batches sent with one of {@link serverWriteKeys}. `"any"`: every stored event, including
   * those sent over HTTP with a public write key (any client can then consume any subject's
   * meter: only for trusted clients).
   */
  source?: "server" | "any";
  /**
   * Write keys only your servers hold (a server-side Segment SDK posting to `/v1/batch`): their
   * batches count as server batches. Default none.
   */
  serverWriteKeys?: readonly string[];
  /**
   * Called when entitlements refuses a consume: the usage was **not** recorded (the action had
   * already happened). Default: nothing.
   */
  onDenied?: (denial: EntitlementsDenial) => void | Promise<void>;
}

/**
 * The idempotency key of one event × meter:
 * `events:<project length>:<project>:<messageId length>:<messageId>:<meter>`. The lengths make it
 * unambiguous: meter names contain dots and `:`, and messageIds are chosen by the client, so a
 * plain join would let `(m.api, calls)` and `(m, api.calls)` share a key.
 */
export const meterIdempotencyKey = (event: StoredEvent, meter: string): string =>
  `events:${event.project.length}:${event.project}:${event.messageId.length}:${event.messageId}:${meter}`;

interface CompiledMeter {
  feature: string;
  meter: EntitlementsMeter;
  names: ReadonlySet<string>;
  where: (event: StoredEvent) => boolean;
}

/**
 * An `after("ingest")` hook that consumes `@xtandard/entitlements` meters from stored events, one
 * `consume(subject, meter, quantity, { idempotencyKey, metadata })` per matching event × meter
 * (`metadata`: `{ project, messageId, event }`). Events are metered in order; a failing consume
 * doesn't stop the rest, and the failures are rethrown together to the engine's `onHookError`.
 */
export function entitlementsMeter(
  entitlements: EntitlementsConsumerLike,
  options: EntitlementsMeterOptions,
): EventsHooks {
  const meters: CompiledMeter[] = Object.entries(options.meters).map(([feature, meter]) => {
    const names = typeof meter.event === "string" ? [meter.event] : [...meter.event];
    if (!feature || names.length === 0 || names.some((n) => !n)) {
      throw new TypeError(
        `entitlementsMeter: meter ${JSON.stringify(feature)} needs an event name`,
      );
    }
    return {
      feature,
      meter,
      names: new Set(names),
      where: filterPredicate(compileWhere(meter.where, `meters.${feature}.where`)),
    };
  });
  const projects = options.projects ? new Set(options.projects) : undefined;
  const source = options.source ?? "server";
  if (source !== "server" && source !== "any") {
    throw new TypeError(`entitlementsMeter: source must be "server" or "any"`);
  }
  const serverKeys = new Set(options.serverWriteKeys ?? []);

  return {
    async after(hook) {
      if (hook.type !== "ingest") return;
      if (projects && !projects.has(hook.project)) return;
      if (
        source === "server" &&
        hook.source !== "server" &&
        !(hook.writeKey !== null && serverKeys.has(hook.writeKey))
      ) {
        return;
      }
      const errors: unknown[] = [];
      for (const event of hook.events) {
        if (event.bot && !options.includeBots) continue;
        for (const { feature, meter, names, where } of meters) {
          if (!names.has(event.event)) continue;
          try {
            if (!where(event)) continue;
            const subject = meter.subject(event);
            if (!subject) continue;
            const quantity = meter.quantity ? meter.quantity(event) : 1;
            if (!Number.isFinite(quantity) || quantity < 0) {
              throw new RangeError(
                `entitlementsMeter: ${feature} quantity for ${event.messageId} is ${quantity}`,
              );
            }
            if (quantity === 0) continue;
            const result = await entitlements.consume(subject, feature, quantity, {
              idempotencyKey: meterIdempotencyKey(event, feature),
              metadata: { project: event.project, messageId: event.messageId, event: event.event },
            });
            if (!result.allowed) {
              await options.onDenied?.({ meter: feature, subject, quantity, event, result });
            }
          } catch (error) {
            errors.push(error);
          }
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, `${errors.length} entitlements meters failed`);
      }
    },
  };
}
