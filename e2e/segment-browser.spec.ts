import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// The real `@segment/analytics-next` (1.84.4) in a browser against the e2e server
// (`/e2e/segment`, e2e/segment-host.ts): settings fetched from `cdnURL`, page / identify / track
// through the per-call routes, then the batching dispatcher (`/v1/b`) including the keepalive
// flush on page hide. Events land in project `default` under unique ids per run.

interface StoredEvent {
  event: string;
  type: string;
  userId: string | null;
  anonymousId: string | null;
  properties: Record<string, unknown>;
  context: Record<string, unknown>;
}

const run = Date.now().toString(36);

// Headless Chromium says "HeadlessChrome": the default botMode drops it (200, not stored).
test.use({
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
});

async function storedFor(request: APIRequestContext, distinctId: string): Promise<StoredEvent[]> {
  const r = await request.get(
    `/api/projects/default/events?limit=100&distinctId=${encodeURIComponent(distinctId)}`,
  );
  expect(r.ok()).toBe(true);
  return ((await r.json()) as { items: StoredEvent[] }).items;
}

/** Run `fn(analytics)` in the page once the SDK is ready. */
async function withAnalytics(page: Page, fn: string): Promise<void> {
  await page.waitForFunction(() => "analytics" in window);
  await page.evaluate(`window.analytics.ready().then(() => (${fn})(window.analytics))`);
}

test("settings, page, identify and track reach the server", async ({ page, request }) => {
  const settings = page.waitForResponse((r) => /\/v1\/projects\/wk_[^/]+\/settings$/.test(r.url()));
  await page.goto("/e2e/segment");
  const s = await settings;
  expect(s.status()).toBe(200);
  const body = (await s.json()) as { integrations: Record<string, { apiHost: string }> };
  expect(body.integrations["Segment.io"]!.apiHost).toMatch(/^localhost:\d+\/v1$/);

  const userId = `sdk_user_${run}`;
  const calls = Promise.all(
    ["/v1/p", "/v1/i", "/v1/t"].map((path) =>
      page.waitForResponse((r) => new URL(r.url()).pathname === path && r.status() === 200),
    ),
  );
  await withAnalytics(
    page,
    `async (a) => {
      await a.page("Docs", { path: "/docs" });
      await a.identify(${JSON.stringify(userId)}, { email: "sdk@example.test", name: "SDK User" });
      await a.track("SDK Clicked", { button: "buy" });
    }`,
  );
  await calls;

  await expect
    .poll(async () => (await storedFor(request, userId)).map((e) => e.event).sort())
    .toEqual(["$identify", "SDK Clicked"]);
  const events = await storedFor(request, userId);
  const clicked = events.find((e) => e.event === "SDK Clicked")!;
  expect(clicked.properties).toEqual({ button: "buy" });
  expect(clicked.context.library).toMatchObject({ name: "analytics.js" });
  // The anonymous page view (before identify) shares the anonymousId the identify call merged.
  const anonymous = await storedFor(request, clicked.anonymousId!);
  const pageView = anonymous.find((e) => e.event === "$page")!;
  expect(pageView).toMatchObject({ userId: null, properties: { path: "/docs" } });
  const identify = events.find((e) => e.event === "$identify")!;
  expect(identify.anonymousId).toBe(clicked.anonymousId);
});

test("batching: /v1/b batches, flushed with keepalive on page hide", async ({ page, request }) => {
  const userId = `sdk_batch_${run}`;
  await page.goto("/e2e/segment?batching=1");
  const batch = page.waitForRequest(
    (r) => new URL(r.url()).pathname === "/v1/b" && r.method() === "POST",
  );
  await withAnalytics(
    page,
    `async (a) => {
      a.identify(${JSON.stringify(userId)});
      a.track("Batched One");
      a.track("Batched Two");
    }`,
  );
  const posted = await batch;
  const payload = JSON.parse(posted.postData() ?? "{}") as { writeKey?: string; batch?: unknown[] };
  expect(payload.writeKey).toMatch(/^wk_/);
  expect(payload.batch).toHaveLength(3);
  await expect
    .poll(async () => (await storedFor(request, userId)).map((e) => e.event).sort())
    .toEqual(["$identify", "Batched One", "Batched Two"]);

  // Below the batch size: only the page-hide flush (keepalive) sends it.
  await withAnalytics(page, `async (a) => { a.track("On Unload"); }`);
  await page.waitForTimeout(300);
  expect((await storedFor(request, userId)).map((e) => e.event)).not.toContain("On Unload");
  await page.goto("/healthcheck");
  await expect
    .poll(async () => (await storedFor(request, userId)).map((e) => e.event))
    .toContain("On Unload");
});
