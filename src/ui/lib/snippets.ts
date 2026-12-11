/**
 * Copy-paste install snippets for a write key: analytics.js (browser, `cdnURL` + `apiHost` pointed
 * at the panel), analytics-node (`host`), and a raw `curl` to the Segment HTTP API (ADR 0006).
 *
 * @module
 */

/** Where the ingest routes live: the panel's absolute URL (origin + mount path). */
export function ingestBase(apiBase?: string): string {
  if (typeof window === "undefined") return apiBase ?? "";
  // The SPA resolves relative API paths against the injected <base href>; the embed against apiBaseUrl.
  const base =
    apiBase && /^https?:\/\//.test(apiBase)
      ? apiBase
      : new URL(apiBase || ".", document.baseURI).href;
  return base.replace(/\/$/, "");
}

/** `https://host/path` → `host/path` (analytics.js wants `apiHost` without the scheme). */
export function withoutScheme(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

/** analytics.js (`@segment/analytics-next`) pointed at this panel. */
export function analyticsJsSnippet(writeKey: string, base: string): string {
  return `import { AnalyticsBrowser } from "@segment/analytics-next";

export const analytics = AnalyticsBrowser.load(
  { writeKey: "${writeKey}", cdnURL: "${base}" },
  {
    integrations: {
      "Segment.io": { apiHost: "${withoutScheme(base)}/v1", protocol: "${base.startsWith("http://") ? "http" : "https"}" },
    },
  },
);

analytics.identify("user_123", { email: "ada@example.com" });
analytics.track("Signed Up", { plan: "pro" });`;
}

/** analytics-node (`@segment/analytics-node`) pointed at this panel. */
export function analyticsNodeSnippet(writeKey: string, base: string): string {
  return `import { Analytics } from "@segment/analytics-node";

const analytics = new Analytics({ writeKey: "${writeKey}", host: "${base}" });

analytics.track({ userId: "user_123", event: "Order Completed", properties: { total: 42 } });`;
}

/** A raw request to the Segment-compatible HTTP API. */
export function curlSnippet(writeKey: string, base: string): string {
  return `curl ${base}/v1/track \\
  -u "${writeKey}:" \\
  -H "content-type: application/json" \\
  -d '{ "userId": "user_123", "event": "Signed Up", "properties": { "plan": "pro" } }'`;
}
