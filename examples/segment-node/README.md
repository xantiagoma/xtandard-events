# @segment/analytics-node × @xtandard/events

The official Segment Node SDK, unchanged, sending to your own server: only `host` and `path` change
([`src/demo.ts`](./src/demo.ts)).

```ts
const analytics = new Analytics({
  writeKey: WRITE_KEY,
  host: "https://app.example.com",
  path: "/events/v1/batch", // the SDK resolves `path` against `host`: the mount goes here
});
```

## What's here

A `Bun.serve` with the panel on a free port, then a sign-up story through the SDK — `page`,
`identify` (the anonymous visitor becomes Dan), `group` (the Initech account and its traits),
`track` with `context.groupId` — flushed with `closeAndFlush()`. The demo reads it back: Dan's two
distinct ids, his timeline from the anonymous page view on, and the account.

The SDK retries failed batches; ingest dedupes on `messageId`, so a retried batch is not stored
twice.

## Run it

```bash
bun run examples:segment-node --demo   # from the repo root; exits 0
```
