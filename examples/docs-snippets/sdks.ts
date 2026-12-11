// GETTING_STARTED "5. Point the Segment SDKs at it", README "Quick start" (Node SDK).
import { Analytics } from "@segment/analytics-node";

const analytics = new Analytics({
  writeKey: process.env.EVENTS_WRITE_KEY!,
  host: "http://localhost:3000",
  path: "/events/v1/batch",
});
analytics.identify({ userId: "u1", traits: { email: "ana@example.com" } });
analytics.track({ userId: "u1", event: "Order Completed", properties: { total: 42 } });
await analytics.closeAndFlush();
