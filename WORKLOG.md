# WORKLOG — `@xtandard/events`

## 2026-12-11

- Kickoff. Read MISSION, the lead rules and the research (`docs/research/landscape.md`, copied).
- drizzle-cube re-check (v0.17.2, commits to 2026-12-11): no events / identity / ingest module
  added since the research → the gap is unchanged; BUILD stands. Reported to t1r.
- Design: PLAN.md + ADRs 0001–0012. Scaffold on permissions' tooling; `src/schema.ts` and the
  `EventStore` port (`src/store/contract.ts`).
- t1r: design OK. Kit proposal approved: bot UA / client IP / IP hashing stay in `src/ingest/` for
  0.1 with links-compatible signatures; after the 0.1 release, file the kit PR
  (`server/request-meta`) and switch events + links in follow-ups, then tell t1r.
- Workers: `events-store` (t123), `events-engine` (t124), `events-ui` (t125).
