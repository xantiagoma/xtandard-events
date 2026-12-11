/**
 * A host app with a per-account analytics page: the events panel at /events, the page at /
 * (an HTML import: Bun bundles `app.tsx` and the widget), and the host's own token route — it
 * checks who is signed in and mints a viewer token scoped to that user's account.
 */
import { existsSync } from "node:fs";
import { createViewerToken } from "@xtandard/events";
import { eventsPanel } from "@xtandard/events/bun";
import { createExampleEvents, panelOptions, VIEWER_SECRET } from "../../shared/app.ts";
import { PROJECT } from "../../shared/data.ts";

/** The page bundles the built embed (`bun run build` at the repo root; see tsconfig.json). */
export const EMBED_BUILT = existsSync(new URL("../../../dist/react-embed.js", import.meta.url));

const page = EMBED_BUILT
  ? (await import("./index.html")).default
  : () =>
      new Response("Build the embed first: `bun run build` at the repo root, then restart.", {
        status: 503,
      });

/** Stand-in for your session: the signed-in user belongs to the Acme account. */
const currentAccount = (_request: Request) => "acme";

export function createApp(events = createExampleEvents()) {
  const panel = eventsPanel(panelOptions(events));
  return {
    events,
    routes: {
      "/": page,
      "/events": panel.fetch,
      "/events/*": panel.fetch,
      "/api/analytics-token": async (request: Request) => {
        const token = await createViewerToken(VIEWER_SECRET, {
          project: PROJECT,
          group: currentAccount(request), // the widget only ever sees this account
          expiresIn: "1h",
        });
        return Response.json({ token });
      },
    },
  };
}
