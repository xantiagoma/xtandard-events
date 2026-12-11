/**
 * The analytics.js host page script for `segment-browser.spec.ts`: the real `@segment/analytics-next`
 * (pinned 1.84.4) loading its settings from this server (`cdnURL` = the page origin) and sending to
 * the `apiHost` those settings name. `?batching=1` switches to the batching dispatcher (`/v1/b`,
 * flushed with `keepalive` on page hide).
 */
import { AnalyticsBrowser } from "@segment/analytics-next";

const params = new URLSearchParams(location.search);
const writeKey = document.documentElement.dataset.writeKey!;
const batching = params.get("batching") === "1";

const analytics = AnalyticsBrowser.load(
  { writeKey, cdnURL: location.origin },
  batching
    ? {
        integrations: {
          "Segment.io": {
            deliveryStrategy: { strategy: "batching", config: { size: 3, timeout: 60_000 } },
          },
        },
      }
    : {},
);

(window as unknown as { analytics: AnalyticsBrowser }).analytics = analytics;
