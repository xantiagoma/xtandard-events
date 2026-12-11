import { createStorage } from "unstorage";
import { describe, expect, test } from "vitest";
import { createUnstorageStorage } from "../src/storage/unstorage.ts";
import { runStorageContractTests } from "./storage-contract.ts";

runStorageContractTests(
  "unstorage (memory driver)",
  () => createUnstorageStorage({ storage: createStorage() }),
  { t: { describe, test, expect }, capabilities: { compareAndSwap: false, watch: false } },
);
