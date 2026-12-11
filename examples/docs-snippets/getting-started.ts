// GETTING_STARTED "3. Track from your server", "6. Ask questions".
import { events } from "./store.ts";

await events.identify({ userId: "u1", traits: { email: "ana@example.com", plan: "pro" } });
await events.group({ userId: "u1", groupId: "acme", traits: { name: "Acme Inc." } });
await events.track({ userId: "u1", event: "Signed Up", properties: { plan: "pro" } });
await events.page({ anonymousId: "a1", name: "Pricing" });

export const signups = await events.query.trends({
  project: "default",
  from: "2026-12-01",
  to: "2026-12-15",
  interval: "day",
  series: [{ event: "Signed Up", math: "uniques" }],
  breakdown: { field: "properties.plan" },
});

const funnel = await events.query.funnel({
  project: "default",
  from: "2026-12-01",
  to: "2026-12-15",
  steps: [{ event: "Signed Up" }, { event: "Order Completed" }],
});
console.log(funnel.overall.steps.map((s) => `${s.label}: ${s.count}`));
