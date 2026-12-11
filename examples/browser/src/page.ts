/**
 * The official analytics.js (`@segment/analytics-next`), unchanged, loading its settings from your
 * server: `cdnURL` is the panel's mount, and the settings it serves name that same mount as the
 * `apiHost` events go to. Write keys are public, like Segment's.
 */
import { AnalyticsBrowser } from "@segment/analytics-next";
import { WRITE_KEY } from "../../shared/data.ts";

const analytics = AnalyticsBrowser.load({
  writeKey: WRITE_KEY,
  cdnURL: `${location.origin}/events`,
});

void analytics.page("Pricing");

document.getElementById("signup")!.addEventListener("click", async () => {
  await analytics.identify("browser-user", { email: "user@example.com" });
  await analytics.track("Signed Up", { plan: "free" });
  document.getElementById("status")!.textContent = "Tracked — see it at /events (admin / admin).";
});
