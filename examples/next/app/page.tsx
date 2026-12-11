import { PROJECT } from "../../shared/data.ts";
import { events } from "../lib/events.ts";

// Reads live numbers on every request.
export const dynamic = "force-dynamic";

const DAY = 86_400_000;

/** A server component querying the engine directly: revenue over the last 30 days. */
export default async function Home() {
  const to = new Date(Math.floor(Date.now() / DAY) * DAY + DAY).toISOString();
  const from = new Date(Date.parse(to) - 30 * DAY).toISOString();
  const result = await events.query.trends({
    project: PROJECT,
    from,
    to,
    interval: "day",
    series: [{ event: "Order Completed", math: "sum", property: "properties.revenue" }],
  });
  const revenue = result.lines[0]?.total ?? 0;
  return (
    <main
      style={{ fontFamily: "system-ui", maxWidth: 720, margin: "3rem auto", padding: "0 1rem" }}
    >
      <h1>Acme (Next.js)</h1>
      <p>
        Revenue, last 30 days: <strong data-testid="revenue">{revenue}</strong>
      </p>
      <p>
        <a href="/events">Analytics</a> (admin / admin)
      </p>
    </main>
  );
}
