# ADR 0008 — Per-tenant widget with scoped viewer tokens

**Status:** Accepted (★ adapts `@xtandard/links` ADR 0009 on the kit's `tokens`)

## Context

A SaaS wants to show each of its customers their own usage, inside its own UI, without panel
accounts for them. Two tenancy shapes are common: one project per tenant, or one project whose
accounts (Segment groups) are the tenants.

## Decision

- `createViewerToken(secret, { project, group?, allow?, expiresIn })` → `evt_…` via the kit's
  `createScopedTokens` (HMAC, Web Crypto, secret rotation). Default lifetime 1 h, default
  `allow: ["events:read"]` (hosts may add `persons:read`).
- The panel verifies it when configured with `viewer: { secret }`. A viewer principal is
  force-scoped: only its project; with `group`, every report gets `groupId = group` added server-side
  and person / account lists are limited to that account's members. The host's authorization
  provider is not consulted.
- The widget is the SPA in reduced chrome (`/config` reports `viewer`) and `<EventsWidget token>`
  from `@xtandard/events/react/embed`, plus the `/react` hooks for hosts that draw their own charts.

## Consequences

- Two lines for a host: mint a token in a route, render the widget.
- Revocation before expiry = rotating the secret (documented).
