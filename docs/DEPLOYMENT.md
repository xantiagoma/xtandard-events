# Deployment

The shapes, the standalone server and its environment, and the checklist to read before
production.

## Shapes

1. **Embedded** (the default): the engine runs inside your app on your database (Postgres or
   SQLite through Drizzle, [STORE.md](./STORE.md)). Mount the handler with any adapter
   ([ADAPTERS.md](./ADAPTERS.md)) and point your Segment SDKs at it
   ([INGEST.md](./INGEST.md#http)). Track from your backend in-process with `events.track()`.
2. **Standalone**: the Docker image (or `xtandard-events serve`) runs ingest, the API and the panel
   against its own SQLite volume or your Postgres — a self-hosted Segment endpoint plus analytics
   for any stack.
3. **Split**: a public ingest-only endpoint (`createIngestHandler`) and the panel on an internal
   host, both on the same store.
4. **CLI**: one-shot imports, exports, projects and keys on the same stores ([CLI.md](./CLI.md)).

## Standalone / Docker

```sh
docker build -f apps/standalone/Dockerfile -t xtandard-events .

# SQLite on a volume:
docker run -p 3000:3000 -v events-data:/data \
  -e WRITE_KEY=wk_change_me -e IP_SALT='<random secret>' \
  -e AUTH_MODE=basic -e AUTH_USERNAME=ops -e AUTH_PASSWORD_HASH='<scrypt hash>' \
  xtandard-events

# Postgres:
docker run -p 3000:3000 -e POSTGRES_URL=postgres://user:pass@db:5432/app … xtandard-events
```

- The image (`oven/bun:1.4.4`) runs the library from source and serves the built panel. Its event
  store defaults to **SQLite at `/data/events.db`** (mount a volume); `EVENTS_STORE`,
  `DATABASE_URL` or `POSTGRES_URL` change it. Tables are created on start.
- Projects and write keys live in the event store's KV table; `WRITE_KEY` adds a static key for
  project `PROJECT` (default `default`). Create more from the panel or `xtandard-events keys create`.
- `/healthcheck` answers `200`; the image's `HEALTHCHECK` uses it (honouring `BASE_PATH`).
- Every variable: [CLI.md](./CLI.md#serve) and
  [apps/standalone/README.md](../apps/standalone/README.md). Generate a password hash with
  `hashPassword` from `@xtandard/events/auth/basic`.

The `Docker` workflow builds the image, smoke-tests it and pushes it to GHCR on `main` and tags.

## Before production

> [!CAUTION]
> **The default is wide open.** With no `auth` and no `authorization` (the defaults, and the
> standalone server without `AUTH_MODE`), every caller of `/api/*` and the panel is an anonymous
> **admin**: it can read every event and person, run exports (`export:run`, `persons:export`),
> erase persons and delete whole projects. That is only acceptable on a private network or behind
> your own gateway. Before exposing the handler, set `auth` + `authorization`
> ([AUTHORIZATION.md](./AUTHORIZATION.md)) — or, in the image, `AUTH_MODE=basic` — and give
> operators the narrowest role.

- **Authenticate the panel.** Without `auth` every caller is an admin. Use basic auth for operators
  or `delegatedAuth` with your session ([AUTHORIZATION.md](./AUTHORIZATION.md)). Ingest stays open
  to write keys by design: write keys are public (they ship in your web bundle) and only allow
  writing to one project.
- **Set `IP_SALT`** (`ip: { salt }`). Without it the daily IP hash uses a per-process random salt:
  uniques by IP break across restarts and replicas.
- **Proxies**: behind a load balancer, CDN or Vercel, set `trustProxy` / `TRUST_PROXY` so client IPs
  and the advertised analytics.js `apiHost` come from the forwarding headers — and never when the
  server is directly reachable. Or fix the advertised URL with `publicUrl` / `PUBLIC_URL`.
- **Body parsers**: mount the handler before (or outside) your framework's JSON parser; ingest reads
  the raw body (beacons are `text/plain`, bodies may be gzip).
- **Viewer tokens**: a long random `VIEWER_SECRET`; rotate by passing `[new, old]` as the secret
  while old tokens expire ([WIDGET.md](./WIDGET.md#server-setup)).
- **Several replicas may ingest into one project** on Postgres, TimescaleDB, MySQL / MariaDB,
  SQLite (processes sharing the file) and MongoDB: each batch's identity steps and insert, and
  every erase, hold the project's write lock across processes (`capabilities.identityLocks`, ADR
  0015; [IDENTITY.md](./IDENTITY.md#concurrency)). After upgrading a MySQL / MariaDB store, run
  `migrate()` once (it adds the `<prefix>locks` table).
- **DuckDB and ClickHouse: one ingest writer per project.** DuckDB allows one read-write process
  per file anyway. ClickHouse has no locks: several writers of one project can race (an erase vs
  an in-flight insert, a merge vs a link); route a project's ingest — `/v1/*` and in-process calls
  — to one instance or a queue with a single consumer, or run
  `xtandard-events maintenance reconcile --project <id>` (`events.maintenance.reconcilePersons`)
  on a schedule to repair what races leave. On ClickHouse and MongoDB a crash between an insert and
  its rollup update leaves the trends fast path stale: `maintenance rebuild-rollups` recounts.
  Read-only replicas for the panel are fine everywhere.
- **Readonly replicas**: `readonly: true` on a panel blocks admin writes (`423`) but keeps ingest;
  the engine's own `readonly` blocks ingest too.
- **Retention of data**: events are immutable and kept until a person is erased
  (`DELETE …/persons/:id`) or the project is deleted. Plan the database size accordingly; the NDJSON
  export (`xtandard-events export`) is the backup / archive path.
- **Bots**: the default `botMode: "drop"` discards crawlers, monitors and headless browsers at
  ingest (they still get `200`). Use `keep` to store them flagged (`bot: true`): reports never count
  them, and the event list shows them with `includeBots`.
