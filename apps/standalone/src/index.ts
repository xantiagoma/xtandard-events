/**
 * Standalone `@xtandard/events` server: what the Docker image runs.
 *
 * Delegates to the CLI's `serve` command (ingest `/v1/*`, the API, the panel, `/healthcheck`;
 * configured via environment variables) and only picks the container's default event store:
 * SQLite on the `/data` volume, unless `EVENTS_STORE` is set or `DATABASE_URL` / `POSTGRES_URL`
 * point at Postgres. Projects and write keys live in the event store's KV table by default.
 */

// In-repo app: imports the library from source (Bun runs TS directly), so the image needs no
// compiled lib, only the UI bundle (dist/ui).
if (!process.env.EVENTS_STORE && !process.env.DATABASE_URL && !process.env.POSTGRES_URL) {
  process.env.EVENTS_STORE = `sqlite:${process.env.DATA_DIR ?? "/data"}/events.db`;
}

const { run } = await import("../../../src/cli.ts");

run(["serve"]).then(
  (code) => process.exit(code),
  (err) => {
    console.error("[xtandard/events] failed to start:", err);
    process.exit(1);
  },
);
