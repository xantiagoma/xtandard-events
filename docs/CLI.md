# CLI

`xtandard-events` runs the server and operates on the same stores your app uses: imports, exports,
projects, write keys and migrations.

```sh
npx @xtandard/events --help      # or: bunx @xtandard/events …, or the installed bin xtandard-events
```

## Stores

Two stores, as in the library (ADR 0002):

- **The event store** (events, identities, persons, accounts): `--store`, or `EVENTS_STORE`.

  | Spec                            | Store                                                                                                   |
  | ------------------------------- | ------------------------------------------------------------------------------------------------------- |
  | `memory`                        | in-process, gone on exit (demos, tests)                                                                 |
  | `sqlite:<file>`                 | SQLite: `bun:sqlite` under Bun, `@libsql/client` under Node; WAL mode                                   |
  | `postgres:<url>`                | Postgres through `pg` (the URL may also be given bare: `postgres://…`)                                  |
  | `duckdb:<file>`                 | DuckDB through `@duckdb/node-api` (optional peer); `:memory:` works                                     |
  | `timescale:<url>`               | TimescaleDB through `pg` (`timescale:postgres://…`)                                                     |
  | `mysql:<url>` / `mariadb:<url>` | MySQL 8 / MariaDB through `mysql2` (`mysql://…` works bare)                                             |
  | `clickhouse:<url>`              | ClickHouse over HTTP (`clickhouse:http://user:pass@host:8123/db`); config falls back to the file driver |
  | `mongodb:<url>`                 | MongoDB through `mongodb` (`mongodb://…/db`, the path names the database)                               |

  With neither, `DATABASE_URL` or `POSTGRES_URL` selects Postgres, else `sqlite:./.events/events.db`.

- **The config storage** (projects, write keys): `--storage` or `STORAGE_DRIVER`. The default,
  `store`, keeps them in the event store's own KV table (`store.kv()`; memory for `memory`; the
  `file` driver in `STORAGE_FILE_DIR`, default `./.events/config`, for `duckdb:`, which has none). Any kit
  driver works instead — `memory`, `file`, `sqlite`, `libsql`, `postgres`, `mongodb`, `redis` — with
  the siblings' env vars (`REDIS_URL`, `STORAGE_PREFIX`, `STORAGE_PG_TABLE`, `MONGO_URL`, `MONGO_DB`,
  `STORAGE_FILE_DIR`, `STORAGE_SQLITE_PATH`, `LIBSQL_URL`, `LIBSQL_AUTH_TOKEN`).

Every command creates the event-store tables first (`migrate()`, idempotent).

## Commands

### `serve`

Ingest (`/v1/*`), the API (`/api/*`) and the panel, on `PORT`.

```sh
WRITE_KEY=wk_dev xtandard-events serve --port 3000 --store sqlite:./events.db
```

| Variable                                                             | Default             | What                                                                                          |
| -------------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------- |
| `PORT` (or `--port`)                                                 | `3000`              | Port to listen on.                                                                            |
| `BASE_PATH`                                                          | `""`                | URL prefix, e.g. `/events`.                                                                   |
| `TITLE`, `LOGO_URL`                                                  | —                   | Panel chrome.                                                                                 |
| `READONLY`                                                           | off                 | Admin writes answer `423`; ingest still works.                                                |
| `WRITE_KEY`, `PROJECT`                                               | —, `default`        | A static write key for project `PROJECT` (declared in code: read-only).                       |
| `VIEWER_SECRET`                                                      | —                   | Enables viewer tokens (`evt_…`) for the widget.                                               |
| `TRUST_PROXY`                                                        | off                 | Client IP and host from `X-Forwarded-*` (only behind a proxy).                                |
| `PUBLIC_URL`                                                         | per request         | The public URL advertised to analytics.js as `apiHost`.                                       |
| `IP_SALT`                                                            | random              | Secret of the daily IP hash; set it, or hashes change on restart.                             |
| `AUTH_MODE`                                                          | `none`              | `basic` for HTTP Basic on the panel and API.                                                  |
| `AUTH_USERNAME`, `AUTH_PASSWORD_HASH` / `AUTH_PASSWORD`, `AUTH_ROLE` | `admin`, —, `admin` | The basic-auth user (scrypt hash preferred) and its role ([roles](./AUTHORIZATION.md#roles)). |

The banner prints the stores in use (connection strings redacted). The server passes the handler
the socket address, so events carry the client IP (hashed by default) out of the box; behind a
proxy, set `TRUST_PROXY` so it comes from the forwarding headers instead of the proxy's address.

### `import`

```sh
xtandard-events import --format segment ./segment-export.ndjson --project app
xtandard-events import --format jitsu ./jitsu-events.json --project app --dry-run
```

Reads a JSON array, a `{ batch: [...] }` object, a single object or NDJSON, converts each record to
a Segment message and ingests it in chunks (≤ 1,000 messages / 400 KB) through the normal pipeline
(tracking plan, bots, IP mode, identity). Prints accepted, duplicates, bots dropped and rejected
with reasons. **Idempotent**: records keep their source id as `messageId`, so re-running skips them.

- `--format segment`: Segment messages (S3 / raw exports, logs) pass through; **warehouse rows**
  (`tracks` / `pages` / `identifies` tables: `user_id`, `anonymous_id`, `event_text`,
  `context_page_path`…) are mapped back: columns to fields, `context_*` to `context`, the rest to
  `properties` (or `traits`). `--type <call>` sets the call type of rows that have none. An
  `@xtandard/events` export (`xtandard-events export`, `GET …/export`) imports back as is: stored
  `alias` events keep `properties.previousId`, so the person merges are rebuilt.
- `--format jitsu`: Jitsu 2 events (Segment-shaped) pass through; Jitsu classic events
  (`event_type`, `eventn_ctx_event_id`, `user.anonymous_id`, `utc_time`, `url`, `page_title`, `utm`…)
  become `page` (`pageview`), `identify` (`user_identify`) or `track`.
- `--dry-run`: print the first converted messages and the count; store nothing.

The converters are exported for your own scripts: `import { fromSegment, fromJitsu, parseRecords }
from "@xtandard/events"`.

### `export`

```sh
xtandard-events export --project app --from 2026-11-01 --to 2026-12-01 --out nov.ndjson
```

Every stored event between `--from` and `--to` (ISO dates or epoch ms; both optional) as NDJSON, oldest first,
bots included — to stdout, or `--out <file>`.

```sh
xtandard-events export --project app --format parquet --out app.parquet
xtandard-events import --format parquet app.parquet --project app --store duckdb:./events.duckdb
```

`--format parquet` writes the same events as one Parquet file (`--out` required; columns in
[Export → Parquet](./EXPORT.md#parquet)): natively on the DuckDB store, through a temporary
in-memory DuckDB on any other store (install `@duckdb/node-api`). `import --format parquet` loads
such a file back into `--project` as raw events (idempotent by `messageId`; not re-ingested, so
persons are not rebuilt — use the NDJSON export and `--format segment` for that).

### `projects`, `keys`

```sh
xtandard-events projects list [--json]
xtandard-events projects create web --name "Website" --ip-mode drop --bot-mode drop
xtandard-events keys create --project web --label "Marketing site"   # prints the key
xtandard-events keys list --project web [--json]
xtandard-events keys revoke wk_…
```

Projects declared in code (`WRITE_KEY`) are listed but read-only.

### `maintenance`

```sh
xtandard-events maintenance rebuild-rollups --project web --store clickhouse:http://default:pw@ch:8123/default
xtandard-events maintenance reconcile --project web [--grace-ms 60000] [--json] --store mongodb:mongodb://db/app
```

Repairs for stores whose writes are not atomic or not locked across processes (ADR 0015; see
[STORE.md](./STORE.md#several-writers-adr-0015)). `rebuild-rollups` recounts the daily rollups
from the events and fixes the rows that differ (MongoDB, ClickHouse: a crash between an insert and
its rollup update leaves them stale). `reconcile` deletes persons left without identities (older
than `--grace-ms`, default 60 s), re-points or re-creates the person of identities whose person
is missing, and reports events that resolve to no person (ClickHouse, MongoDB). Both run under the
project's write lock, are idempotent and safe while ingesting; on the SQL stores there is nothing
to repair (exit code 1, "UnsupportedError").

### `migrate`

```sh
xtandard-events migrate --store postgres:postgres://user:pass@db:5432/app
```

Creates the tables (`xtandard_events_*`, including the KV table). Run it in your deploy step if your
app's own migrations don't include the schema (`eventsPgSchema` / `eventsSqliteSchema`).

## Exit codes

`0` on success, `1` on a usage error or failure (the message goes to stderr). `serve` keeps running
until stopped.
