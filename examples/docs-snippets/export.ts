// EXPORT: NDJSON and GDPR access.
import { toNdjson, type StoredEvent } from "@xtandard/events";
import { events } from "./store.ts";

declare const warehouse: { push(event: StoredEvent): void };
declare const personId: string;

// Stream a month to a file (Bun) …
const stream = toNdjson(
  events.export({ project: "default", from: "2026-11-01", to: "2026-12-01" }),
);
await Bun.write("nov.ndjson", new Response(stream));

// … or iterate.
for await (const event of events.export({ project: "default" })) {
  if (event.type === "track") warehouse.push(event);
}

const data = await events.persons.export("default", personId, { actor: { id: "admin_1" } });
data.person.distinctIds;
for await (const event of data.events) console.log(event.event); // streamed
