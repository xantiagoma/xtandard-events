import { describe, expect, test } from "vitest";
import { createEvents } from "../src/engine.ts";
import { createLogHook } from "../src/hooks/log.ts";
import { createMemoryStorage } from "../src/storage/memory.ts";
import { createMemoryEventStore } from "../src/store/memory.ts";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

describe("log hook", () => {
  test("ingest is summarized and never logs the client IP or user agent", async () => {
    const lines: unknown[] = [];
    const events = createEvents({
      store: createMemoryEventStore(),
      storage: createMemoryStorage(),
      hooks: createLogHook({ includeBefore: true, json: true, log: (line) => lines.push(line) }),
    });
    await events.ingest(
      [
        {
          type: "track",
          userId: "u1",
          event: "Clicked",
          context: { ip: "198.51.100.9", userAgent: UA },
        },
      ],
      {
        ip: "203.0.113.77",
        userAgent: UA,
        context: { ip: "192.0.2.1", library: { name: "test" } },
      },
    );
    const text = lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2); // before + after
    expect(text).toContain("Clicked");
    expect(text).toContain("library");
    for (const secret of ["203.0.113.77", "192.0.2.1", "198.51.100.9", "Chrome/120.0"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("write keys are masked in before and after summaries", async () => {
    const lines: string[] = [];
    const events = createEvents({
      store: createMemoryEventStore(),
      storage: createMemoryStorage(),
      projects: [{ id: "default", writeKeys: ["wk_secretsecretsecret"] }],
      hooks: createLogHook({ includeBefore: true, json: true, log: (l) => lines.push(String(l)) }),
    });
    await events.ingest([{ type: "track", userId: "u1", event: "Clicked" }], {
      writeKey: "wk_secretsecretsecret",
    });
    const text = lines.join("\n");
    expect(text).toContain("wk_secr…");
    expect(text).toContain("write-key");
    expect(text).not.toContain("wk_secretsecretsecret");
  });
});
