/**
 * One writer process of the multi-writer suites (`test/multiwriter-harness.ts`): its own engine
 * and connections, ingesting its share of the scenario and erasing persons by distinct id.
 * Usage: `bun test/fixtures/multiwriter-worker.ts '<WriterSpec JSON>'`.
 *
 * @module
 */

import { createEvents } from "../../src/engine.ts";
import { NotFoundError } from "../../src/errors.ts";
import { createMemoryStorage } from "../../src/storage/memory.ts";
import { openStore, planSteps, type WriterSpec } from "../multiwriter-harness.ts";

const spec = JSON.parse(process.argv[2]!) as WriterSpec;
const { store, close } = await openStore(spec.kind, spec.url, { unlocked: spec.unlocked });
const events = createEvents({
  store,
  storage: createMemoryStorage(),
  projects: [{ id: spec.project, writeKeys: [`wk-${spec.project}`] }],
});
try {
  for (const step of planSteps(spec)) {
    if (step.kind === "ingest") {
      const result = await events.ingest(step.messages, { project: spec.project });
      if (result.rejected.length) throw new Error(`rejected: ${JSON.stringify(result.rejected)}`);
      continue;
    }
    const person = await events.persons.byDistinctId(spec.project, step.distinctId);
    if (!person) continue;
    try {
      await events.persons.delete(spec.project, person.id);
    } catch (error) {
      // Another writer erased or merged it away first.
      if (!(error instanceof NotFoundError)) throw error;
    }
  }
} finally {
  await events.close();
  await close();
}
