/**
 * A minimal ClickHouse HTTP-interface client over `fetch` (no dependencies; Node, Bun, Deno and
 * edge runtimes). Statements travel in the request body (or in `query=` when the body carries
 * `JSONEachRow` insert data); values are `param_<name>` query parameters.
 *
 * @module
 */

import type { ChRow } from "./sql.ts";

/** Connection options. */
export interface ClickhouseHttpOptions {
  /** HTTP interface URL, e.g. `http://localhost:8123` or `https://xyz.clickhouse.cloud:8443`. */
  url: string;
  /** Database. Default `"default"`. */
  database?: string;
  /** Default `"default"`. */
  username?: string;
  password?: string;
  /** Injectable `fetch`. Default `globalThis.fetch`. */
  fetch?: typeof fetch;
  /** Extra ClickHouse settings sent with every request. */
  settings?: Record<string, string>;
  /**
   * Read-after-write across replicas. `"eventual"` (default) sends nothing extra: right for a
   * single server, where every read sees every finished insert. `"sequential"` sends
   * `select_sequential_consistency=1`, so a read sees every insert that finished before it on any
   * replica — use it on ClickHouse Cloud (SharedMergeTree, where it is cheap: inserts are already
   * quorum writes) and behind any load balancer, or the store's read-then-insert steps (dedupe,
   * identity) can read a lagging replica. On a self-managed `Replicated*` cluster it only covers
   * quorum inserts: add `settings: { insert_quorum: "auto", insert_quorum_parallel: "0" }`
   * (sequential consistency needs non-parallel quorum inserts, which refuse a concurrent insert into
   * the same table while one is pending), or pin each process to one replica.
   */
  consistency?: "eventual" | "sequential";
}

/** A failed ClickHouse request (HTTP status and the server's message). */
export class ClickhouseError extends Error {
  override readonly name = "ClickhouseError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`ClickHouse request failed (${status}): ${message}`);
  }
}

/** The client the store uses. */
export interface ClickhouseHttp {
  /** Run a `SELECT` (appends `FORMAT JSON`) and return its rows. */
  select(sql: string, params?: Record<string, string>): Promise<ChRow[]>;
  /** Run a statement without a result (DDL, `DELETE`). */
  command(sql: string, params?: Record<string, string>): Promise<void>;
  /** `INSERT INTO table (columns) FORMAT JSONEachRow` with `rows`. */
  insert(table: string, columns: readonly string[], rows: readonly object[]): Promise<void>;
}

/** Settings every request carries (all exist since ClickHouse 22.x). */
const BASE_SETTINGS: Record<string, string> = {
  // Int64 / UInt64 as JSON numbers (epoch ms and counts are safe integers).
  output_format_json_quote_64bit_integers: "0",
  // A missing identity is NULL (so `coalesce(i.person_id, e.distinct_id)` works).
  join_use_nulls: "1",
  // Replicated / Shared tables drop identical insert blocks by default; rollup deltas repeat.
  insert_deduplicate: "0",
  // Lightweight DELETE / mutations finish before the request returns.
  mutations_sync: "2",
};

/** Create the HTTP client. */
export function createClickhouseHttp(options: ClickhouseHttpOptions): ClickhouseHttp {
  const doFetch = options.fetch ?? globalThis.fetch;
  const headers: Record<string, string> = {
    "X-ClickHouse-User": options.username ?? "default",
    "Content-Type": "text/plain; charset=utf-8",
  };
  if (options.password !== undefined) headers["X-ClickHouse-Key"] = options.password;
  const consistency = options.consistency ?? "eventual";
  if (consistency !== "eventual" && consistency !== "sequential") {
    throw new TypeError(`consistency must be "eventual" or "sequential"`);
  }
  const settings = {
    ...BASE_SETTINGS,
    ...(consistency === "sequential" ? { select_sequential_consistency: "1" } : {}),
    ...options.settings,
  };

  async function request(
    sql: string,
    params: Record<string, string> = {},
    body?: string,
  ): Promise<string> {
    const url = new URL(options.url);
    url.searchParams.set("database", options.database ?? "default");
    for (const [k, v] of Object.entries(settings)) url.searchParams.set(k, v);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(`param_${k}`, v);
    if (body !== undefined) url.searchParams.set("query", sql);
    const response = await doFetch(url, { method: "POST", headers, body: body ?? sql });
    const text = await response.text();
    if (!response.ok) throw new ClickhouseError(response.status, text.slice(0, 1000).trim());
    return text;
  }

  return {
    async select(sql, params) {
      const text = await request(`${sql}\nFORMAT JSON`, params);
      return (JSON.parse(text) as { data?: ChRow[] }).data ?? [];
    },
    async command(sql, params) {
      await request(sql, params);
    },
    async insert(table, columns, rows) {
      if (rows.length === 0) return;
      const body = rows.map((r) => JSON.stringify(r)).join("\n");
      await request(`INSERT INTO ${table} (${columns.join(", ")}) FORMAT JSONEachRow`, {}, body);
    },
  };
}
