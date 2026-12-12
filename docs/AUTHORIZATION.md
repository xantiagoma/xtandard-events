# Authorization

Who may use the query and admin API (`/api/*`) and the panel (ADR 0007). **Ingest is separate**: it
is authenticated by write keys only and never runs these providers ([INGEST.md](./INGEST.md#http)).

Two kit providers plug into the handler:

- **`auth`** answers _who is calling_: a `Principal` (`{ id, roles?, … }`) or nobody.
- **`authorization`** answers _may this principal perform this action on this resource_.

```ts
import { createFetchHandler } from "@xtandard/events";
import { basicAuth, hashPassword } from "@xtandard/events/auth/basic";
import { rolesAuthorization } from "@xtandard/events/authorization/roles";

createFetchHandler({
  events,
  basePath: "/events",
  auth: basicAuth({
    users: [{ username: "ops", passwordHash: await hashPassword("s3cret"), roles: ["admin"] }],
  }),
  authorization: rolesAuthorization(), // viewer / analyst / admin
});
```

With neither, every caller is `anonymous` and allowed everything: fine on a private network or
behind your own gateway, never on the internet.

## Actions and resources

| Action                | Covers                                                                       | Mutating |
| --------------------- | ---------------------------------------------------------------------------- | -------- |
| `events:read`         | reports, the event list and live stream, event names, property keys, catalog |          |
| `persons:read`        | persons and accounts (lists, detail, timelines)                              |          |
| `persons:write`       | GDPR erase (`DELETE …/persons/:id`)                                          | ✓        |
| `persons:export`      | GDPR access export (`GET …/persons/:id/export`)                              |          |
| `export:run`          | NDJSON export of a project's events                                          |          |
| `projects:read`       | list / read projects                                                         |          |
| `projects:write`      | create and update projects (name, modes)                                     | ✓        |
| `projects:delete`     | delete a project with **all** its events, persons and keys                   | ✓        |
| `keys:read`           | list write keys                                                              |          |
| `keys:write`          | create and revoke write keys                                                 | ✓        |
| `viewer-token:create` | mint viewer tokens for the widget                                            | ✓        |
| `cohorts:write`       | create, update and delete saved cohorts (ADR 0016)                           | ✓        |

Reading cohort definitions and sizes is `events:read`; a cohort's member list enumerates persons,
so it needs `persons:read` too. `cohorts:write` can't be granted to viewer tokens.

Mutating actions answer `423` on a read-only panel (`readonly: true`) and are removed from
`/config`'s `allowed` there, so the UI hides those buttons.

Every route passes a resource `{ type, project, id? }`, with `type` one of `project`, `events`,
`person`, `group`, `export`, `key`, `viewer-token`. A per-project policy needs nothing more:

```ts
authorization: delegatedAuthorization({
  authorize: ({ principal, action, resource }) =>
    principal.teams?.includes(resource.project) && !action.endsWith(":write"),
}),
```

`GET /api/projects` lists only the projects the principal may `events:read`, and `/config` computes
`allowed` on the collection (`{ type: "project" }`, no `project`).

## Built-in providers

| Import                                     | What                                                                                                     |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `@xtandard/events/auth/none`               | `noAuth()`: everyone is `anonymous` (the default).                                                       |
| `@xtandard/events/auth/basic`              | `basicAuth({ users, realm? })`: HTTP Basic with scrypt hashes (`hashPassword`). Realm `xtandard-events`. |
| `@xtandard/events/auth/delegated`          | `delegatedAuth({ authenticate(request) })`: your session, JWT, API key…                                  |
| `@xtandard/events/authorization/none`      | `noAuthorization()`: allow everything (the default).                                                     |
| `@xtandard/events/authorization/roles`     | `rolesAuthorization({ policy? })`: role → actions.                                                       |
| `@xtandard/events/authorization/delegated` | `delegatedAuthorization({ authorize(input) })`: your rules, sync or async.                               |

They are the kit's providers, typed with this package's actions and resources.

### Roles

`rolesAuthorization()` without a policy uses `DEFAULT_ROLE_POLICY`:

| Role      | Actions                                                                         |
| --------- | ------------------------------------------------------------------------------- |
| `viewer`  | `events:read`, `persons:read`, `projects:read`, `keys:read`                     |
| `analyst` | viewer + `persons:export`, `export:run`, `viewer-token:create`, `cohorts:write` |
| `admin`   | everything (`"*"`)                                                              |

Only `admin` may delete projects (`projects:delete` is in no other default role), so a policy can
let an operator edit projects (`projects:write`) without letting it wipe one. Pass your own
`policy` (role → actions or `"*"`) to change it. The CLI and the Docker image use the
default policy with `AUTH_ROLE` (default `admin`) for the basic-auth user.

### Your own auth

```ts
import { delegatedAuth } from "@xtandard/events/auth/delegated";

auth: delegatedAuth({
  authenticate: async (request) => {
    const session = await getSession(request); // your auth library
    return session ? { id: session.user.id, roles: session.user.roles } : null;
  },
}),
```

## Viewer tokens

A `Bearer evt_…` viewer token ([WIDGET.md](./WIDGET.md)) bypasses `auth` and `authorization`: the
token itself is the grant. It allows only its `allow` actions (`events:read`, optionally
`persons:read`) on its own project, and with a `group` every query is forced to that account. Any
other project or action answers `403`.

Minting (`POST …/viewer-tokens`) needs `viewer-token:create`, and a minter can only delegate actions
it holds itself: an analyst without `persons:read` cannot mint a token with it.
