// Server-side tracking from your own route: the engine is in-process, no HTTP hop.
import { events } from "../../../lib/events.ts";

export async function POST(request: Request) {
  const { userId, plan, revenue } = (await request.json()) as {
    userId: string;
    plan: string;
    revenue: number;
  };
  // … charge the customer, then:
  await events.track({ userId, event: "Order Completed", properties: { plan, revenue } });
  return Response.json({ ok: true });
}
