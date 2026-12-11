/**
 * Non-interactive demo: no Next.js server — App Router route handlers are plain
 * `(Request, context) => Response` functions, so this script imports them, routes requests to
 * them like Next would, runs the shared HTTP scenario, tracks from the app's own route, then
 * renders the server component with react-dom/server. Exits 0 when every step holds.
 *
 *   bun run demo     # or, from the repo root: bun run examples:next --demo
 *
 * For the real thing: `bun run dev` (next dev) and open http://localhost:3000.
 */
import { renderToString } from "react-dom/server";
import * as checkoutRoute from "../app/api/checkout/route.ts";
import * as panelRoute from "../app/events/[[...path]]/route.ts";
import Home from "../app/page.tsx";
import { equal, ok, runDemo, step } from "../../shared/demo-kit.ts";
import { runAdapterScenario } from "../../shared/scenario.ts";
import { events } from "../lib/events.ts";

/** What Next passes as the second argument of a route handler. */
const context = (params: Record<string, string | string[]> = {}) => ({
  params: Promise.resolve(params),
});

/** A miniature App Router: path + method → the exported handler. */
async function router(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  const method = request.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";
  if (pathname === "/events" || pathname.startsWith("/events/")) {
    const path = pathname.split("/").slice(2).filter(Boolean);
    return panelRoute[method](request, context({ path }));
  }
  if (pathname === "/api/checkout" && method === "POST") return checkoutRoute.POST(request);
  return new Response("Not Found", { status: 404 });
}

runDemo("Next.js (App Router) × @xtandard/events", async () => {
  await runAdapterScenario(router);

  step("Your own route handler tracks in-process");
  const res = await router(
    new Request("http://localhost/api/checkout", {
      method: "POST",
      body: JSON.stringify({ userId: "zoe", plan: "pro", revenue: 99 }),
    }),
  );
  equal(res.status, 200, "POST /api/checkout");

  step("A server component reads the engine directly");
  const html = renderToString(await Home()).replaceAll("<!-- -->", "");
  const revenue = /data-testid="revenue">(\d+)</.exec(html)?.[1];
  ok(revenue !== undefined, "the page renders revenue");
  equal(Number(revenue), 99, "today's checkout (the sample data is from 2026-03)");
  await events.close();
});
