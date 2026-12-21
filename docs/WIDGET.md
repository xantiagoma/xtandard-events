# Widget

Show each of **your** customers their own usage, inside your product, without panel accounts for
them (ADR 0008). The widget is the admin SPA in reduced chrome, opened with a **viewer token**
scoped to one project — and optionally one account (a Segment group).

![Widget](./assets/screenshots/ui-widget-light.png)

## Two lines for a host

1. **Mint a token** in your backend, for the signed-in customer:

   ```ts
   import { createViewerToken } from "@xtandard/events";

   app.get("/analytics-token", async (req) => {
     const token = await createViewerToken(process.env.EVENTS_VIEWER_SECRET!, {
       project: "default",
       group: req.user.accountId, // only this account's events
       expiresIn: "1h",
     });
     return Response.json({ token });
   });
   ```

   The panel verifies it when it is configured with `viewer: { secret }` (the same secret). Admins
   can also mint one from **Projects → Widget** (`viewer-token:create`) to try it out.

2. **Render it**:

   ```tsx
   import { EventsWidget } from "@xtandard/events/react/embed";
   import "@xtandard/events/react/styles.css";

   <EventsWidget apiBaseUrl="https://analytics.example.com/events" token={token} theme="inherit" />;
   ```

   No React? Link to the panel with `?token=evt_…` (or put it in an iframe): the SPA reads the
   token from the URL, keeps it in memory and drops it from the address bar.

## What a viewer sees

| Shown                                                 | Hidden                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------ |
| Insights, Funnels, Retention and Live for the project | the project switcher, Projects, write keys, settings         |
| with `group`: only that account's events, everywhere  | People and Accounts (unless the token allows `persons:read`) |
| the scope (`project / account`) in the header         | delete, export, every write                                  |

The scoping is the server's, not the UI's: a viewer token's queries get `groupId = group` added
server-side, and every other project answers `403`.

**What lands in an account is up to your ingest.** An event's account comes from `group` calls
and `context.groupId`, and a browser write key is public: by default anyone holding it can send
events into another tenant's account, or join its member list, and that tenant's widget shows them.
Send `group` / `context.groupId` server-side only and set the project's `clientGroups: "ignore"`
(see [IDENTITY.md](./IDENTITY.md#who-may-name-an-account)). Default `allow` is `["events:read"]`; add
`persons:read` to let customers browse their own members.

## Server setup

Configure the handler with the secret your backend mints with:

```ts
createFetchHandler({
  events,
  basePath: "/events",
  viewer: {
    secret: process.env.EVENTS_VIEWER_SECRET!, // or [newSecret, oldSecret] while rotating
    allow: ["events:read", "persons:read"], // optional cap on what tokens may grant
  },
  cors: { origin: "https://app.example.com" }, // the widget's host, when cross-origin
});
```

The widget sends a bearer token, so the panel's [CSRF check](./HTTP_API.md#csrf) passes it; with
cookie auth on a cross-origin embed, trust the host with `cors` (or `csrf.allowedOrigins`).

Without `viewer`, `POST …/viewer-tokens` answers `501` and `Bearer evt_…` is not recognised. The
standalone server and the CLI enable it with `VIEWER_SECRET`.

`createViewerToken(secret, { project, group?, allow?, expiresIn? })` signs a stateless token (kit
scoped tokens, prefix `evt_`, HMAC): `project` is required; `allow` defaults to `["events:read"]`
and may only contain `events:read` and `persons:read`; `expiresIn` is a duration (`"15m"`, `"1h"`,
default 1 h) or milliseconds. `verifyViewerToken(secret, token)` returns the claims or throws
`ViewerTokenError` (`401 VIEWER_TOKEN` over HTTP).

**What the server enforces** for a request carrying a viewer token (your `auth` and
`authorization` are not consulted):

- only the token's project, only its `allow` actions — everything else is `403`;
- with `group`: trends, funnels and retention get `groupId = group` added to their `where`
  (retention's default cohort becomes "any event in the account"), the event list and live stream
  are filtered to that account, the persons list is limited to its members (another member's page
  is `404`; a member's page lists only this account in `groups`), and the accounts list shows only
  that account;
- `/config` answers `viewer: { project, group?, expiresAt }`, `allowed` = the token's actions and
  `projects` = that project only.

The event-name picker lists the project's names (they are the tracking plan, not data); for a
group viewer the counts are withheld (`0`), since they would be project-wide. The property-key
picker of a group viewer samples only that account's events, so other accounts' property names
stay hidden.

## Props

`<EventsWidget>` takes the [embed props](./UI.md#the-embed) plus `token` (required). Routing
defaults to `"memory"`, so the widget never touches the host's URL. The stylesheet is scoped under
`.xtandard-events`.

## Your own charts instead

To draw usage with your own components, pass the same token to the hooks —
[REACT.md](./REACT.md#in-a-widget).

## Revoking

Tokens expire (1 h by default; keep them short and mint per page load). To revoke every token
before expiry, rotate the secret. Since a single token can't be revoked, `POST …/viewer-tokens`
refuses an `expiresIn` above `viewer.maxExpiresIn` (default `"30d"`) with a `400`; raise or lower
it in `createFetchHandler({ viewer: { secret, maxExpiresIn: "7d" } })`. Tokens you mint yourself
with `createViewerToken` are not capped — the lifetime is yours to choose.
