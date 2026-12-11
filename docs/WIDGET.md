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
server-side, and every other project answers `403`. Default `allow` is `["events:read"]`; add
`persons:read` to let customers browse their own members.

## Props

`<EventsWidget>` takes the [embed props](./UI.md#the-embed) plus `token` (required). Routing
defaults to `"memory"`, so the widget never touches the host's URL. The stylesheet is scoped under
`.xtandard-events`.

## Your own charts instead

To draw usage with your own components, pass the same token to the hooks —
[REACT.md](./REACT.md#in-a-widget).

## Revoking

Tokens expire (1 h by default; keep them short and mint per page load). To revoke every token
before expiry, rotate the secret.
