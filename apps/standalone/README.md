# @xtandard/events standalone

A self-hosted, Segment-compatible event endpoint with the analytics panel, as a Docker image. It
runs the CLI's `serve` command: ingest (`/v1/batch`, `/v1/track`…, analytics.js `/v1/{t,i,p,…}`
and `/v1/b`), the query + admin API (`/api/*`, OpenAPI at `/api/openapi.json`), the panel (`/`)
and `/healthcheck`.

```sh
# From the repository root:
docker build -f apps/standalone/Dockerfile -t xtandard-events .

# SQLite on a volume (default), one static write key for project "default":
docker run -p 3000:3000 -v events-data:/data \
  -e WRITE_KEY=wk_change_me -e IP_SALT=change-me \
  xtandard-events

# Postgres instead of SQLite:
docker run -p 3000:3000 -e POSTGRES_URL=postgres://user:pass@db:5432/events xtandard-events
```

Then point any Segment SDK at it, e.g. analytics.js:

```ts
AnalyticsBrowser.load({ writeKey: "wk_change_me", cdnURL: "https://events.example.com" });
```

## Configuration

Everything the CLI's `serve` reads (see [docs/CLI.md](../../docs/CLI.md) and
[docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md)). The most used:

| Variable                                                        | Default                  | Meaning                                                          |
| --------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------- |
| `EVENTS_STORE`                                                  | `sqlite:/data/events.db` | `memory`, `sqlite:<file>` or `postgres:<url>`                    |
| `POSTGRES_URL` / `DATABASE_URL`                                 |                          | Use Postgres (when `EVENTS_STORE` is unset)                      |
| `DATA_DIR`                                                      | `/data`                  | Where the default SQLite file lives                              |
| `WRITE_KEY`, `PROJECT`                                          | —, `default`             | A static write key and the project it writes to                  |
| `IP_SALT`                                                       | random per process       | Secret of the daily IP hash: set it, or hashes reset on restart  |
| `VIEWER_SECRET`                                                 |                          | Enables viewer tokens (`evt_…`) for the widget                   |
| `AUTH_MODE`, `AUTH_USERNAME`, `AUTH_PASSWORD_HASH`, `AUTH_ROLE` | `none`                   | Panel basic auth (ingest stays open to write keys)               |
| `TRUST_PROXY`                                                   | off                      | Read client IP / host from `X-Forwarded-*` (behind a proxy only) |
| `PUBLIC_URL`                                                    |                          | The public URL analytics.js settings advertise as `apiHost`      |
| `BASE_PATH`, `TITLE`, `LOGO_URL`, `READONLY`, `PORT`            | `""`, …, `3000`          | Mount path and panel chrome                                      |

Projects and write keys are stored in the event store's own KV table (`STORAGE_DRIVER` picks
another kit driver). The tables are created on start (idempotent).
