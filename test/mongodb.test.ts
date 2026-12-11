/**
 * Live MongoDB suites (storage conformance) — run only when
 * `MONGO_URL` is set. A unique database per run keeps repeated runs isolated;
 * it is dropped in `afterAll`.
 */
import { MongoClient } from "mongodb";
import { afterAll, describe, expect, test } from "vitest";
import { createMongoStorage, type MongoEventsStorage } from "../src/storage/mongodb.ts";
import { runStorageContractTests } from "./storage-contract.ts";

const MONGO_URL = process.env.MONGO_URL;
const dbName = `xtandard_events_test_${Date.now()}`;

describe.skipIf(!MONGO_URL)("mongodb (live)", () => {
  let n = 0;
  const storages: MongoEventsStorage[] = [];
  const makeStorage = () => {
    const s = createMongoStorage({ url: MONGO_URL, dbName, collectionName: `kv_${n++}` });
    storages.push(s);
    return s;
  };

  runStorageContractTests("mongodb", makeStorage, {
    t: { describe, test, expect },
    capabilities: { compareAndSwap: true, watch: false },
    timeout: 20_000,
  });

  test("defaults to the xtandard_events db and xtandard_events_kv collection", async () => {
    const s = createMongoStorage({ url: MONGO_URL });
    storages.push(s);
    const key = `evt/test/${dbName}`;
    await s.setItem(key, { v: 1 });
    const client = new MongoClient(MONGO_URL!);
    await client.connect();
    const doc = await client
      .db("xtandard_events")
      .collection<{ _id: string }>("xtandard_events_kv")
      .findOne({ _id: key });
    expect(doc).toMatchObject({ value: { v: 1 } });
    await s.removeItem(key);
    await client.close();
  });

  afterAll(async () => {
    for (const s of storages) await s.close();
    const client = new MongoClient(MONGO_URL!);
    await client.connect();
    await client.db(dbName).dropDatabase();
    await client.close();
  });
});

describe("mongodb adapter without a server", () => {
  test("requires a client or url", async () => {
    await expect(createMongoStorage({}).getItem("k")).rejects.toThrow(
      /@xtandard\/events\/storage\/mongodb.*client.*url/,
    );
    await expect(createMongoStorage({}).close()).resolves.toBeUndefined();
  });
});
