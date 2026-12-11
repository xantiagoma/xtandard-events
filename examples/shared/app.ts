/**
 * What every server example shares: the engine (memory store unless one is passed), one project
 * with a write key, and the panel options — basic-auth operators with the default roles, and a
 * viewer-token secret for the widget. Each example only mounts the panel its own way.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createEvents, type EventStore } from "@xtandard/events";
import { basicAuth } from "@xtandard/events/auth/basic";
import { rolesAuthorization } from "@xtandard/events/authorization/roles";
import { createMemoryEventStore } from "@xtandard/events/store/memory";
import { PROJECT, WRITE_KEY } from "./data.ts";

/** The panel's mount path in every example. */
export const BASE_PATH = "/events";

/** Demo operators (plaintext passwords: development only — use `passwordHash` in production). */
export const ADMIN = { username: "admin", password: "admin" };
export const VIEWER = { username: "viewer", password: "viewer" };

/** Signs widget tokens; in production a long random secret from the environment. */
export const VIEWER_SECRET = process.env.EVENTS_VIEWER_SECRET ?? "example-viewer-secret-change-me";

/** The engine: one project, one write key the SDKs use. */
export function createExampleEvents(store: EventStore = createMemoryEventStore()) {
  return createEvents({
    store,
    projects: [{ id: PROJECT, name: "Example app", writeKeys: [WRITE_KEY] }],
    ip: { salt: "example-salt" },
  });
}

// The built admin UI (`bun run build` at the repo root); the API works without it. Bundlers
// (Next.js) rewrite `import.meta`, hence the cwd-relative candidates.
const uiDir = [
  import.meta.dirname && join(import.meta.dirname, "../../dist/ui"),
  join(process.cwd(), "../../dist/ui"),
  join(process.cwd(), "node_modules/@xtandard/events/dist/ui"),
].find((dir): dir is string => !!dir && existsSync(dir));

/** The panel options every adapter takes. */
export function panelOptions(events: ReturnType<typeof createExampleEvents>) {
  return {
    events,
    basePath: BASE_PATH,
    auth: basicAuth({
      users: [
        { username: ADMIN.username, password: ADMIN.password, roles: ["admin"] },
        { username: VIEWER.username, password: VIEWER.password, roles: ["viewer"] },
      ],
    }),
    authorization: rolesAuthorization(),
    viewer: { secret: VIEWER_SECRET },
    ...(uiDir ? { uiDir } : {}),
  };
}

/** `Authorization: Basic …` for a user, or for a write key (Segment's `writeKey:` convention). */
export const basic = (user: string, password = ""): Record<string, string> => ({
  authorization: `Basic ${btoa(`${user}:${password}`)}`,
});
