/**
 * MongoDB × @xtandard/events — the MongoDB event store on the official driver: every report an
 * aggregation pipeline, project config in the same database through `store.kv()`. Needs a server:
 * set MONGO_URL; without it the demo explains how to start one and exits 0.
 *
 *   docker run -d --name mongo -p 27017:27017 mongo:7
 *   MONGO_URL=mongodb://localhost:27017 bun run demo
 */
import { MongoClient } from "mongodb";
import { createEvents } from "@xtandard/events";
import { createMongoEventStore } from "@xtandard/events/store/mongodb";
import { equal, info, runDemo, step } from "../../shared/demo-kit.ts";
import { PROJECT, WRITE_KEY } from "../../shared/data.ts";
import { checkReports, ingestDataset } from "../../shared/reports.ts";

runDemo("MongoDB × @xtandard/events", async () => {
  const url = process.env.MONGO_URL;
  if (!url) {
    info("MONGO_URL is not set — skipping (see the README to start a local server)");
    return;
  }
  const client = new MongoClient(url);
  // A fresh database per run, so the demo never touches existing data.
  const db = client.db(`xe_demo_${Date.now().toString(36)}`);
  const store = createMongoEventStore({ db });

  try {
    step("Create the indexes");
    await store.migrate(); // idempotent: createIndexes
    info("collections", Object.values(store.collections));

    // Events, persons and rollups in the store; projects and write keys in the same database.
    const events = createEvents({
      store,
      storage: store.kv(),
      projects: [{ id: PROJECT, writeKeys: [WRITE_KEY] }],
    });

    await ingestDataset(events);
    await checkReports(events);

    step("An aggregation pipeline: the same numbers, for a BI tool or an agent");
    const rows = await db
      .collection(store.collections.events)
      .aggregate([
        { $match: { project: PROJECT, event: "Signed Up", bot: false } },
        { $group: { _id: { $ifNull: ["$properties.plan", "(none)"] }, n: { $sum: 1 } } },
        { $sort: { n: -1, _id: 1 } },
        { $project: { _id: 0, plan: "$_id", n: 1 } },
      ])
      .toArray();
    equal(
      rows,
      [
        { n: 2, plan: "free" },
        { n: 1, plan: "pro" },
      ],
      "sign-ups by plan",
    );

    step("GDPR erase");
    const ana = await events.persons.byDistinctId(PROJECT, "ana");
    const erased = await events.persons.delete(PROJECT, ana!.id);
    info("erased", erased);
    equal(
      await events.persons.byDistinctId(PROJECT, "anon-ana"),
      null,
      "Ana's anonymous id is gone",
    );

    await events.close();
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});
