/**
 * In-memory stand-ins for the sibling packages — only the parts the bridges use. With the real
 * packages: `createAudit(…)` (@xtandard/audit), `createWebhooksCore(…)` (@xtandard/webhooks),
 * `createOpenFeatureProvider({ onEvaluation })` (@xtandard/flags) and `createEntitlements(…)`
 * (@xtandard/entitlements).
 */
import type { AuditRecordInputLike } from "@xtandard/events/bridges/audit";
import type { FlagEvaluationLike } from "@xtandard/events/bridges/flags";
import type { WebhooksPublishInputLike } from "@xtandard/events/bridges/webhooks";

/** `@xtandard/audit`: `record(input)`. */
export function fakeAudit() {
  const records: AuditRecordInputLike[] = [];
  return { records, record: (input: AuditRecordInputLike) => void records.push(input) };
}

/** `@xtandard/webhooks`: `upsertEventType(type)` and `publish(application, input)`. */
export function fakeWebhooks() {
  const types = new Set<string>();
  const messages: { application: string; input: WebhooksPublishInputLike }[] = [];
  return {
    types,
    messages,
    async upsertEventType(type: { name: string }) {
      types.add(type.name);
    },
    async publish(application: string, input: WebhooksPublishInputLike) {
      if (!types.has(input.eventType)) throw new Error(`unknown event type ${input.eventType}`);
      messages.push({ application, input });
    },
  };
}

/**
 * `@xtandard/flags`: a provider that evaluates one 50/50 flag by hashing the targeting key and
 * calls `onEvaluation` after each evaluation (fire-and-forget, as flags does).
 */
export function fakeFlags(options: { onEvaluation: (e: FlagEvaluationLike) => unknown }) {
  const pending: unknown[] = [];
  return {
    /** Wait for the listeners still running (a demo wants the exposures stored before reading). */
    settled: () => Promise.allSettled(pending),
    evaluate(flagKey: string, targetingKey: string, at: string): "on" | "off" {
      let h = 0;
      for (const c of `${flagKey}:${targetingKey}`) h = (h * 31 + c.charCodeAt(0)) >>> 0;
      const variant = h % 2 === 0 ? "on" : "off";
      pending.push(
        options.onEvaluation({
          flagKey,
          variant,
          value: variant === "on",
          reason: "SPLIT",
          context: { targetingKey },
          environmentKey: "production",
          source: "provider",
          at,
        }),
      );
      return variant;
    },
  };
}

/**
 * `@xtandard/entitlements`: `consume(customer, feature, amount, { idempotencyKey })` on in-memory
 * counters; a repeated idempotency key consumes nothing (`duplicate: true`).
 */
export function fakeEntitlements() {
  const usage = new Map<string, number>();
  const claimed = new Set<string>();
  return {
    usage,
    async consume(
      customer: string,
      feature: string,
      amount = 1,
      options: { idempotencyKey?: string } = {},
    ) {
      const claim = options.idempotencyKey && `${customer}/${options.idempotencyKey}`;
      if (claim && claimed.has(claim)) return { allowed: true, duplicate: true };
      if (claim) claimed.add(claim);
      const key = `${customer}:${feature}`;
      usage.set(key, (usage.get(key) ?? 0) + amount);
      return { allowed: true };
    },
  };
}
